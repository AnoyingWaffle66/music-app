//! A device taking part in peer sync: it serves the other devices over
//! mutual TLS, finds them on the network, and swaps operations with them.
//!
//! The app makes one [`Node`] at start (or when peer sync is first set
//! up), and goes through it for everything: pairing, the library's
//! commands, and the status shown in Settings.

use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};

use axum::{
    extract::{DefaultBodyLimit, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
    Extension, Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Notify;

use crate::{
    discovery::Discovery,
    identity::{device_id_of, Identity, Trusted},
    ops::{now_ms, OpKind},
    pairing::{self, Offer, Pending},
    store::{Command, Seed, Store, VersionVector},
    Op,
};

/// The port a device listens on when it's free (else any).
pub const DEFAULT_PORT: u16 = 47821;
pub const PROTOCOL_VERSION: u32 = 1;
/// Operations per request.
const OPS_PER_MESSAGE: usize = 2000;
/// How often devices sync while nothing prompts them.
const SYNC_INTERVAL: Duration = Duration::from_secs(30);
/// A device counts as online this long after it was last reached.
const ONLINE_FOR: Duration = Duration::from_secs(90);

/// What the app tells the node about the outside.
pub struct Config {
    /// `<app data>/peer`: the logs, and which library this device is in.
    pub dir: PathBuf,
    pub identity: Identity,
    pub device_name: String,
    /// Events for the app: `peer:changed` (the library changed on another
    /// device), `peer:status` (devices or pairing changed), `peer:removed`
    /// (this device was removed from the library), `peer:moved` (the
    /// library moved to a server).
    pub events: Arc<dyn Fn(&str, Value) + Send + Sync>,
    /// Listen here instead of [`DEFAULT_PORT`] (tests use 0).
    pub port: Option<u16>,
    /// Advertise and look for devices on the network (off in tests).
    pub discovery: bool,
}

/// Which library this device is in (`<dir>/group.json`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Group {
    group_id: String,
    /// Addresses typed in by hand (`host:port`), for networks where devices
    /// can't find each other.
    #[serde(default)]
    addresses: Vec<String>,
    /// Whose log this device writes in this library: its id plus a random
    /// part, new each time it starts or joins one. A device that leaves
    /// and joins again then writes a fresh log, not one numbered from 1
    /// again that the others (who keep its old one) would take as old news.
    /// Absent in libraries joined before: the device id itself.
    #[serde(default)]
    replica: Option<String>,
}

impl Group {
    fn replica<'a>(&'a self, device_id: &'a str) -> &'a str {
        self.replica.as_deref().unwrap_or(device_id)
    }
}

/// A new log name for `device_id` (see [`Group::replica`]).
fn new_replica(device_id: &str) -> Result<String, String> {
    let mut bytes = [0u8; 4];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    Ok(format!("{device_id}{}", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()))
}

/// Another device, as far as this one knows.
#[derive(Debug, Clone, Default)]
pub(crate) struct Peer {
    pub name: String,
    pub addresses: Vec<SocketAddr>,
    /// Advertised on the network right now.
    pub discovered: bool,
    /// Showing a pairing code right now.
    pub pairing: bool,
    /// The library it says it's in (a hash of the group id), "" for none.
    pub group_hash: String,
    pub last_contact: Option<Instant>,
    pub last_sync_ms: Option<u64>,
    pub error: Option<String>,
}

pub(crate) struct Inner {
    pub(crate) config: Config,
    pub(crate) device_id: String,
    pub(crate) port: u16,
    pub(crate) name: Mutex<String>,
    group: Mutex<Option<Group>>,
    pub(crate) store: Mutex<Option<Store>>,
    pub(crate) peers: Mutex<HashMap<String, Peer>>,
    pub(crate) files: Mutex<crate::files::Files>,
    offer: Mutex<Option<Offer>>,
    discovery: Mutex<Option<Discovery>>,
    kick: Arc<Notify>,
    /// One sync round at a time.
    syncing: tokio::sync::Mutex<()>,
    pub(crate) runtime: tokio::runtime::Handle,
}

#[derive(Clone)]
pub struct Node(pub(crate) Arc<Inner>);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// What Settings shows.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub device_id: String,
    pub device_name: String,
    pub port: u16,
    /// This device's addresses on the network, to type into another device.
    pub addresses: Vec<String>,
    /// In a library with other devices (or ready for them).
    pub enabled: bool,
    pub devices: Vec<DeviceStatus>,
    /// The code this device is showing, as `ABCD-EFGH`.
    pub pairing_code: Option<String>,
    pub pairing_expires_in_secs: Option<u64>,
    pub manual_addresses: Vec<String>,
    pub moved_to_server: Option<crate::state::MovedToServer>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStatus {
    pub id: String,
    pub name: String,
    pub this_device: bool,
    pub online: bool,
    pub last_sync_at: Option<String>,
    pub error: Option<String>,
}

/// A device nearby showing a pairing code.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pairable {
    pub device_id: String,
    pub name: String,
    pub address: String,
}

/// Who's calling: from the TLS handshake.
#[derive(Clone)]
pub(crate) struct Caller {
    pub(crate) device: String,
    pub(crate) ip: IpAddr,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncRequest {
    have: VersionVector,
    /// The caller's port, so the callee can call back.
    port: u16,
    name: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncResponse {
    have: VersionVector,
    ops: Vec<Op>,
    /// More operations to come in the next request.
    more: bool,
}

#[derive(Serialize, Deserialize)]
struct PushRequest {
    ops: Vec<Op>,
}

#[derive(Serialize, Deserialize)]
struct PairStart {
    message: String,
    name: String,
}

#[derive(Serialize, Deserialize)]
struct PairStartAnswer {
    message: String,
}

#[derive(Serialize, Deserialize)]
struct PairFinish {
    proof: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairFinishAnswer {
    proof: String,
    group_id: String,
    name: String,
}

pub(crate) struct ApiError(pub StatusCode, pub String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

fn forbidden() -> ApiError {
    ApiError(StatusCode::FORBIDDEN, "Not a device of this library".into())
}

impl Node {
    /// Starts listening (and looking for devices, if configured). Call
    /// from inside `runtime`, or pass its handle.
    pub fn start(config: Config, runtime: tokio::runtime::Handle) -> Result<Node, String> {
        let device_id = config.identity.device_id()?;
        let tls = Arc::new(config.identity.server_config()?);

        std::fs::create_dir_all(&config.dir).map_err(|error| error.to_string())?;
        let group = read_group(&config.dir);
        let store = match &group {
            Some(group) => Some(Store::open(&config.dir, group.replica(&device_id))?),
            None => None,
        };

        let listener = bind(config.port.unwrap_or(DEFAULT_PORT))?;
        let port = listener.local_addr().map_err(|error| error.to_string())?.port();
        // A name changed in Settings is in the log; it outlives restarts.
        let name = store
            .as_ref()
            .and_then(|store| store.state().devices.get(&device_id).map(|device| device.name.clone()))
            .unwrap_or_else(|| config.device_name.clone());

        let inner = Arc::new(Inner {
            config,
            device_id,
            port,
            name: Mutex::new(name),
            group: Mutex::new(group),
            store: Mutex::new(store),
            peers: Mutex::new(HashMap::new()),
            files: Mutex::new(crate::files::Files::default()),
            offer: Mutex::new(None),
            discovery: Mutex::new(None),
            kick: Arc::new(Notify::new()),
            syncing: tokio::sync::Mutex::new(()),
            runtime: runtime.clone(),
        });

        let node = Node(inner);

        {
            let _guard = runtime.enter();
            let listener = tokio::net::TcpListener::from_std(listener).map_err(|error| error.to_string())?;
            runtime.spawn(serve(Arc::downgrade(&node.0), listener, tls));
            runtime.spawn(sync_loop(Arc::downgrade(&node.0), node.0.kick.clone()));
        }

        if node.0.config.discovery {
            match Discovery::start(&node) {
                Ok(discovery) => *lock(&node.0.discovery) = Some(discovery),
                Err(error) => eprintln!("Peer discovery is off: {error}"),
            }
        }

        Ok(node)
    }

    pub fn device_id(&self) -> &str {
        &self.0.device_id
    }

    pub fn port(&self) -> u16 {
        self.0.port
    }

    pub fn enabled(&self) -> bool {
        lock(&self.0.group).is_some()
    }

    /// Stops advertising; the listener and loops end with the last handle.
    pub fn shutdown(&self) {
        if let Some(discovery) = lock(&self.0.discovery).take() {
            discovery.stop();
        }
    }

    pub fn status(&self) -> Status {
        let inner = &self.0;
        let group = lock(&inner.group).clone();
        let peers = lock(&inner.peers).clone();
        let store = lock(&inner.store);

        let devices = store
            .as_ref()
            .map(|store| {
                store
                    .state()
                    .devices
                    .values()
                    .map(|device| {
                        let peer = peers.get(&device.id);
                        let this_device = device.id == inner.device_id;
                        DeviceStatus {
                            id: device.id.clone(),
                            name: device.name.clone(),
                            this_device,
                            online: this_device
                                || peer
                                    .and_then(|peer| peer.last_contact)
                                    .is_some_and(|at| at.elapsed() < ONLINE_FOR),
                            last_sync_at: peer.and_then(|peer| peer.last_sync_ms).map(|ms| crate::ops::iso_time(ms as i64)),
                            error: peer.and_then(|peer| peer.error.clone()),
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();

        let moved_to_server = store.as_ref().and_then(|store| store.state().moved_to_server.clone());
        drop(store);

        let offer = lock(&inner.offer);
        let offer = offer.as_ref().filter(|offer| offer.usable());

        Status {
            device_id: inner.device_id.clone(),
            device_name: lock(&inner.name).clone(),
            port: inner.port,
            addresses: local_addresses().into_iter().map(|ip| SocketAddr::new(ip, inner.port).to_string()).collect(),
            enabled: group.is_some(),
            devices,
            pairing_code: offer.map(|offer| pairing::format_code(&offer.code)),
            pairing_expires_in_secs: offer.map(|offer| offer.expires.saturating_duration_since(Instant::now()).as_secs()),
            manual_addresses: group.map(|group| group.addresses).unwrap_or_default(),
            moved_to_server,
        }
    }

    /// Starts a library of this device's own, from its existing playlists,
    /// likes and deleted songs. Other devices join it by pairing.
    pub fn create_library(&self, seed: Seed) -> Result<(), String> {
        self.begin(uuid::Uuid::new_v4().to_string(), seed)?;
        self.0.emit_status();
        Ok(())
    }

    fn begin(&self, group_id: String, seed: Seed) -> Result<(), String> {
        let inner = &self.0;
        let mut group = lock(&inner.group);
        if group.is_some() {
            return Err("This device already syncs with other devices".into());
        }

        // Logs left from an earlier library don't belong to this one.
        archive_logs(&inner.config.dir);

        let replica = new_replica(&inner.device_id)?;
        let mut store = Store::open(&inner.config.dir, &replica)?;
        let name = lock(&inner.name).clone();
        store.record(vec![OpKind::AddDevice { device_id: inner.device_id.clone(), name }])?;
        store.seed(seed)?;

        let new_group = Group { group_id, addresses: Vec::new(), replica: Some(replica) };
        write_group(&inner.config.dir, &new_group)?;
        *group = Some(new_group);
        *lock(&inner.store) = Some(store);
        drop(group);

        inner.advertise();
        Ok(())
    }

    /// Stops syncing: this device keeps the library as it is now (the app
    /// saves [`Node::document`] first) and the logs are set aside.
    pub fn leave(&self) -> Result<(), String> {
        let inner = &self.0;
        // Told now, while this device can still prove it's a member.
        let goodbye = inner.goodbye();
        *lock(&inner.store) = None;
        *lock(&inner.group) = None;
        *lock(&inner.offer) = None;
        lock(&inner.peers).clear();
        {
            let mut files = lock(&inner.files);
            files.forget_others();
        }
        let _ = std::fs::remove_file(inner.config.dir.join("group.json"));
        archive_logs(&inner.config.dir);
        inner.advertise();
        inner.emit_status();
        if let Some(goodbye) = goodbye {
            inner.runtime.spawn(goodbye);
        }
        Ok(())
    }

    /// Shows a code another device can join with.
    pub fn open_pairing(&self) -> Result<Status, String> {
        if !self.enabled() {
            return Err("Turn on syncing between devices first".into());
        }
        *lock(&self.0.offer) = Some(Offer::new());
        self.0.advertise();
        self.0.emit_status();
        Ok(self.status())
    }

    pub fn close_pairing(&self) {
        *lock(&self.0.offer) = None;
        self.0.advertise();
        self.0.emit_status();
    }

    /// Devices nearby showing a code.
    pub fn pairable(&self) -> Vec<Pairable> {
        lock(&self.0.peers)
            .iter()
            .filter(|(id, peer)| peer.discovered && peer.pairing && **id != self.0.device_id)
            .filter_map(|(id, peer)| {
                peer.addresses.first().map(|address| Pairable {
                    device_id: id.clone(),
                    name: peer.name.clone(),
                    address: address.to_string(),
                })
            })
            .collect()
    }

    /// Joins the library of the device at `address` (`host:port`), with the
    /// code it shows. This device's own playlists, likes and deleted songs
    /// (`seed`) are added to the library's.
    pub async fn join(&self, address: &str, code: &str, seed: Seed) -> Result<(), String> {
        let inner = self.0.clone();
        if self.enabled() {
            return Err("This device already syncs with other devices".into());
        }

        let base = base_url(address)?;
        let client = inner.client(None)?;
        let name = lock(&inner.name).clone();

        let (state, message) = pairing::joiner_start(code);
        let response = client
            .post(format!("{base}/peer/pair/start"))
            .json(&PairStart { message: STANDARD.encode(message), name })
            .send()
            .await
            .map_err(|error| reach_error(address, &error))?;
        let member = peer_device(&response).ok_or("The other device didn't identify itself")?;
        let answer: PairStartAnswer = json_or_error(response).await?;

        let member_message = STANDARD.decode(answer.message).map_err(|_| "Bad pairing answer")?;
        let key = pairing::joiner_finish(state, &member_message)?;
        let proof = pairing::confirmation(&key, "joiner", &inner.device_id, &member);

        let response = client
            .post(format!("{base}/peer/pair/finish"))
            .json(&PairFinish { proof: proof.to_hex().to_string() })
            .send()
            .await
            .map_err(|error| reach_error(address, &error))?;
        if peer_device(&response).as_deref() != Some(member.as_str()) {
            return Err("A different device answered".into());
        }
        let answer: PairFinishAnswer = json_or_error(response).await?;

        let expected = pairing::confirmation(&key, "member", &inner.device_id, &member);
        let proof = blake3::Hash::from_hex(&answer.proof).map_err(|_| "Bad pairing answer")?;
        if proof != expected {
            return Err("The other device couldn't prove it has the code".into());
        }

        self.begin(answer.group_id, seed)?;
        // The code proved who the member is: trust it until the first sync
        // brings the library's own list of devices.
        inner.record(vec![OpKind::AddDevice { device_id: member.clone(), name: answer.name.clone() }])?;

        {
            let mut peers = lock(&inner.peers);
            let peer = peers.entry(member).or_default();
            peer.name = answer.name;
            if let Ok(address) = address.parse::<SocketAddr>() {
                if !peer.addresses.contains(&address) {
                    peer.addresses.insert(0, address);
                }
            }
        }
        // Kept, so the two find each other again after a restart even where
        // discovery doesn't work (a firewall, guest Wi-Fi, another network).
        self.add_address(address)?;

        inner.emit_status();
        inner.kick.notify_one();
        Ok(())
    }

    /// Adds an address (`host:port`) to try for devices of this library.
    pub fn add_address(&self, address: &str) -> Result<(), String> {
        base_url(address)?;
        let mut group = lock(&self.0.group);
        let Some(group) = group.as_mut() else {
            return Err("Turn on syncing between devices first".into());
        };
        let address = address.trim().to_string();
        if !group.addresses.contains(&address) {
            group.addresses.push(address);
            write_group(&self.0.config.dir, group)?;
        }
        self.0.kick.notify_one();
        Ok(())
    }

    pub fn remove_address(&self, address: &str) -> Result<(), String> {
        let mut group = lock(&self.0.group);
        if let Some(group) = group.as_mut() {
            group.addresses.retain(|a| a != address);
            write_group(&self.0.config.dir, group)?;
        }
        Ok(())
    }

    /// Removes another device from the library: it can't sync any more.
    pub fn remove_device(&self, device_id: &str) -> Result<(), String> {
        if device_id == self.0.device_id {
            return Err("To remove this device, stop syncing instead".into());
        }
        self.0.record(vec![OpKind::RemoveDevice { device_id: device_id.to_string() }])?;
        lock(&self.0.peers).remove(device_id);
        self.0.emit_status();
        Ok(())
    }

    pub fn rename(&self, name: &str) -> Result<(), String> {
        let name = name.trim();
        if name.is_empty() {
            return Err("Give this device a name".into());
        }
        *lock(&self.0.name) = name.to_string();
        if self.enabled() {
            self.0.record(vec![OpKind::AddDevice { device_id: self.0.device_id.clone(), name: name.to_string() }])?;
        }
        self.0.advertise();
        self.0.emit_status();
        Ok(())
    }

    /// Carries out a change to the library, and tells the other devices.
    pub fn run(&self, command: Command) -> Result<Value, String> {
        let result = {
            let mut store = lock(&self.0.store);
            let store = store.as_mut().ok_or("Syncing between devices is off")?;
            store.run(command)?
        };
        self.0.kick.notify_one();
        Ok(result)
    }

    /// Records that the library moved to a server, for the other devices.
    pub fn record_moved(&self, server_id: &str, host: &str) -> Result<(), String> {
        self.0.record(vec![OpKind::MovedToServer { server_id: server_id.to_string(), host: host.to_string() }])?;
        self.0.kick.notify_one();
        Ok(())
    }

    /// The playlists, likes and deleted songs.
    pub fn document(&self) -> Result<Value, String> {
        let store = lock(&self.0.store);
        let store = store.as_ref().ok_or("Syncing between devices is off")?;
        let mut document = store.document();
        document["deletedSongs"] = json!(store.state().deleted_songs_json());
        Ok(document)
    }

    /// Syncs with every reachable device now (the app came to the front).
    pub fn sync_now(&self) {
        self.0.kick.notify_one();
    }

    /// Syncs with every device it can reach, and waits for that.
    pub async fn sync_all(&self) {
        self.0.clone().sync_round().await;
    }
}

impl Inner {
    pub(crate) fn emit(&self, name: &str, payload: Value) {
        (self.config.events)(name, payload);
    }

    pub(crate) fn kick_sync(&self) {
        self.kick.notify_one();
    }

    pub(crate) fn emit_status(&self) {
        self.emit("peer:status", json!({}));
    }

    fn record(&self, kinds: Vec<OpKind>) -> Result<(), String> {
        let mut store = lock(&self.store);
        let store = store.as_mut().ok_or("Syncing between devices is off")?;
        store.record(kinds)?;
        Ok(())
    }

    pub(crate) fn group_hash(&self) -> String {
        lock(&self.group).as_ref().map(|group| group_hash(&group.group_id)).unwrap_or_default()
    }

    pub(crate) fn pairing_open(&self) -> bool {
        lock(&self.offer).as_ref().is_some_and(Offer::usable)
    }

    pub(crate) fn advertise(&self) {
        if let Some(discovery) = lock(&self.discovery).as_ref() {
            discovery.advertise(self);
        }
    }

    /// Whether `device` is in this library (and this device is in one).
    pub(crate) fn is_member(&self, device: &str) -> bool {
        lock(&self.store).as_ref().is_some_and(|store| {
            let state = store.state();
            state.devices.contains_key(device) && !state.device_removed(device)
        })
    }

    /// A client for calling peers: `trusted` decides which devices it may
    /// reach (`None`: any, for pairing).
    pub(crate) fn client(&self, trusted: Option<Trusted>) -> Result<reqwest::Client, String> {
        let tls = self.config.identity.client_config(trusted)?;
        reqwest::Client::builder()
            .tls_backend_preconfigured(tls)
            .tls_info(true)
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(60))
            .no_proxy()
            .build()
            .map_err(|error| error.to_string())
    }

    pub(crate) fn member_client(self: &Arc<Self>) -> Result<reqwest::Client, String> {
        let weak = Arc::downgrade(self);
        let me = self.device_id.clone();
        let trusted: Trusted =
            Arc::new(move |id: &str| id != me && weak.upgrade().is_some_and(|inner| inner.is_member(id)));
        self.client(Some(trusted))
    }

    /// Tells the other devices this one stopped syncing, so they show it
    /// offline at once (not when it next fails to answer). Built before
    /// the library is cleared: the client trusts the members as they were.
    fn goodbye(self: &Arc<Self>) -> Option<impl std::future::Future<Output = ()> + Send + 'static> {
        let members: std::collections::HashSet<String> = lock(&self.store)
            .as_ref()?
            .state()
            .devices
            .keys()
            .filter(|id| **id != self.device_id)
            .cloned()
            .collect();
        let (known, manual) = self.targets();
        let addresses: Vec<String> = known
            .into_iter()
            .flat_map(|(_, addresses)| addresses.into_iter().map(|address| address.to_string()))
            .chain(manual)
            .collect();
        let trusted: Trusted = Arc::new(move |id: &str| members.contains(id));
        let client = self.client(Some(trusted)).ok()?;

        Some(async move {
            for address in addresses {
                let Ok(base) = base_url(&address) else { continue };
                let _ = client
                    .post(format!("{base}/peer/bye"))
                    .timeout(Duration::from_secs(3))
                    .send()
                    .await;
            }
        })
    }

    /// The devices to sync with, and where to try them.
    fn targets(&self) -> (Vec<(String, Vec<SocketAddr>)>, Vec<String>) {
        let members: Vec<String> = lock(&self.store)
            .as_ref()
            .map(|store| {
                store
                    .state()
                    .devices
                    .keys()
                    .filter(|id| **id != self.device_id && !store.state().device_removed(id))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();

        let peers = lock(&self.peers);
        let known: Vec<(String, Vec<SocketAddr>)> = members
            .into_iter()
            .filter_map(|id| {
                let addresses = peers.get(&id).map(|peer| peer.addresses.clone()).unwrap_or_default();
                (!addresses.is_empty()).then_some((id, addresses))
            })
            .collect();
        drop(peers);

        let manual = lock(&self.group).as_ref().map(|group| group.addresses.clone()).unwrap_or_default();
        (known, manual)
    }

    async fn sync_round(self: Arc<Self>) {
        let _round = self.syncing.lock().await;
        if lock(&self.group).is_none() {
            return;
        }

        let Ok(client) = self.member_client() else { return };
        let (known, manual) = self.targets();
        let mut reached = std::collections::HashSet::new();

        for (device, addresses) in known {
            for address in addresses {
                match self.sync_with(&client, &address.to_string()).await {
                    Ok(id) => {
                        reached.insert(id);
                        break;
                    }
                    Err(error) => {
                        if let Some(peer) = lock(&self.peers).get_mut(&device) {
                            peer.error = Some(error);
                        }
                    }
                }
            }
            // Not answering at any address: offline now, not once the
            // last contact ages out.
            if !reached.contains(&device) {
                if let Some(peer) = lock(&self.peers).get_mut(&device) {
                    peer.last_contact = None;
                }
            }
        }

        for address in manual {
            if let Ok(id) = self.sync_with(&client, &address).await {
                reached.insert(id);
            }
        }

        crate::files::after_sync(&self, &client, &reached).await;

        self.emit_status();
    }

    /// Swaps operations with the device at `address`; returns its id.
    async fn sync_with(self: &Arc<Self>, client: &reqwest::Client, address: &str) -> Result<String, String> {
        let base = base_url(address)?;
        let name = lock(&self.name).clone();
        let mut device = None;
        let mut theirs;
        let mut added = false;

        loop {
            let have = lock(&self.store).as_ref().map(Store::version_vector).ok_or("Syncing is off")?;
            let response = client
                .post(format!("{base}/peer/sync"))
                .json(&SyncRequest { have, port: self.port, name: name.clone() })
                .send()
                .await
                .map_err(|error| reach_error(address, &error))?;
            let id = peer_device(&response).ok_or("No device id")?;
            if device.get_or_insert_with(|| id.clone()) != &id {
                return Err("A different device answered".into());
            }
            let answer: SyncResponse = match json_or_error(response).await {
                Ok(answer) => answer,
                Err(error) => {
                    if error == REMOVED {
                        self.emit("peer:removed", json!({}));
                    }
                    return Err(error);
                }
            };
            theirs = answer.have;

            let changed = {
                let mut store = lock(&self.store);
                let store = store.as_mut().ok_or("Syncing is off")?;
                store.receive(answer.ops)?
            };
            added |= changed;

            if !answer.more {
                break;
            }
        }

        let device = device.ok_or("No answer")?;

        loop {
            let ops = lock(&self.store)
                .as_ref()
                .map(|store| store.ops_since(&theirs, OPS_PER_MESSAGE))
                .unwrap_or_default();
            if ops.is_empty() {
                break;
            }
            for op in &ops {
                let seq = theirs.entry(op.device.clone()).or_insert(0);
                *seq = (*seq).max(op.seq);
            }
            let response = client
                .post(format!("{base}/peer/push"))
                .json(&PushRequest { ops })
                .send()
                .await
                .map_err(|error| reach_error(address, &error))?;
            json_or_error::<Value>(response).await?;
        }

        {
            let mut peers = lock(&self.peers);
            let peer = peers.entry(device.clone()).or_default();
            if let Ok(address) = address.parse::<SocketAddr>() {
                if !peer.addresses.contains(&address) {
                    peer.addresses.insert(0, address);
                }
            }
            peer.last_contact = Some(Instant::now());
            peer.last_sync_ms = Some(now_ms());
            peer.error = None;
        }

        if added {
            self.after_receive();
        }

        Ok(device)
    }

    /// Operations came in: tell the app, and notice being removed.
    fn after_receive(&self) {
        let (removed, moved) = {
            let store = lock(&self.store);
            let Some(store) = store.as_ref() else { return };
            let state = store.state();
            (state.device_removed(&self.device_id), state.moved_to_server.clone())
        };

        self.emit("peer:changed", json!({}));

        if removed {
            self.emit("peer:removed", json!({}));
        }
        if let Some(moved) = moved {
            self.emit("peer:moved", json!(moved));
        }
    }

    fn note_caller(&self, caller: &Caller, port: u16, name: &str) {
        let mut peers = lock(&self.peers);
        let peer = peers.entry(caller.device.clone()).or_default();
        let address = SocketAddr::new(caller.ip, port);
        if port != 0 && !peer.addresses.contains(&address) {
            peer.addresses.push(address);
        }
        if peer.name.is_empty() {
            peer.name = name.to_string();
        }
        peer.last_contact = Some(Instant::now());
    }
}

async fn sync_loop(inner: std::sync::Weak<Inner>, kick: Arc<Notify>) {
    loop {
        let was_kicked = tokio::time::timeout(SYNC_INTERVAL, kick.notified()).await.is_ok();

        // Let a burst of changes settle into one round.
        if was_kicked {
            tokio::time::sleep(Duration::from_millis(400)).await;
        }

        let Some(node) = inner.upgrade() else { return };
        node.sync_round().await;
    }
}

// Serving peers.

async fn serve(inner: std::sync::Weak<Inner>, listener: tokio::net::TcpListener, tls: Arc<rustls::ServerConfig>) {
    let acceptor = tokio_rustls::TlsAcceptor::from(tls);

    loop {
        let Ok((stream, remote)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(100)).await;
            continue;
        };
        let Some(node) = inner.upgrade() else { return };
        let router = router(node.clone());
        drop(node);
        let acceptor = acceptor.clone();

        tokio::spawn(async move {
            let Ok(Ok(tls)) = tokio::time::timeout(Duration::from_secs(10), acceptor.accept(stream)).await else {
                return;
            };
            let Some(cert) = tls.get_ref().1.peer_certificates().and_then(|certs| certs.first()) else {
                return;
            };
            let caller = Caller { device: device_id_of(cert), ip: remote.ip().to_canonical() };

            let service = hyper_util::service::TowerToHyperService::new(router.layer(Extension(caller)));
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(hyper_util::rt::TokioIo::new(tls), service)
                .await;
        });
    }
}

fn router(inner: Arc<Inner>) -> Router {
    let files = crate::files::routes();

    Router::new()
        .route("/peer/sync", post(sync_handler))
        .route("/peer/push", post(push_handler))
        .route("/peer/bye", post(bye_handler))
        .route("/peer/pair/start", post(pair_start))
        .route("/peer/pair/finish", post(pair_finish))
        .merge(files)
        .layer(DefaultBodyLimit::max(32 * 1024 * 1024))
        .with_state(inner)
}

/// What a member answers a device removed from the library, so it knows.
const REMOVED: &str = "This device was removed from the library";

pub(crate) fn require_member(inner: &Inner, caller: &Caller) -> Result<(), ApiError> {
    if inner.is_member(&caller.device) && caller.device != inner.device_id {
        return Ok(());
    }

    let removed = lock(&inner.store).as_ref().is_some_and(|store| store.state().device_removed(&caller.device));
    Err(if removed { ApiError(StatusCode::FORBIDDEN, REMOVED.into()) } else { forbidden() })
}

async fn sync_handler(
    State(inner): State<Arc<Inner>>,
    Extension(caller): Extension<Caller>,
    Json(request): Json<SyncRequest>,
) -> Result<Json<SyncResponse>, ApiError> {
    require_member(&inner, &caller)?;
    inner.note_caller(&caller, request.port, &request.name);

    let store = lock(&inner.store);
    let store = store.as_ref().ok_or_else(forbidden)?;
    let ops = store.ops_since(&request.have, OPS_PER_MESSAGE + 1);
    let more = ops.len() > OPS_PER_MESSAGE;
    let ops = ops.into_iter().take(OPS_PER_MESSAGE).collect();

    Ok(Json(SyncResponse { have: store.version_vector(), ops, more }))
}

/// The caller stopped syncing: show it offline now.
async fn bye_handler(State(inner): State<Arc<Inner>>, Extension(caller): Extension<Caller>) -> Result<Json<Value>, ApiError> {
    require_member(&inner, &caller)?;
    if let Some(peer) = lock(&inner.peers).get_mut(&caller.device) {
        peer.last_contact = None;
    }
    inner.emit_status();
    Ok(Json(json!({ "ok": true })))
}

async fn push_handler(
    State(inner): State<Arc<Inner>>,
    Extension(caller): Extension<Caller>,
    Json(request): Json<PushRequest>,
) -> Result<Json<Value>, ApiError> {
    require_member(&inner, &caller)?;

    let added = {
        let mut store = lock(&inner.store);
        let store = store.as_mut().ok_or_else(forbidden)?;
        store.receive(request.ops).map_err(|error| ApiError(StatusCode::INTERNAL_SERVER_ERROR, error))?
    };

    if added {
        inner.after_receive();
        inner.emit_status();
    }

    Ok(Json(json!({ "ok": true })))
}

async fn pair_start(
    State(inner): State<Arc<Inner>>,
    Extension(caller): Extension<Caller>,
    Json(request): Json<PairStart>,
) -> Result<Json<PairStartAnswer>, ApiError> {
    let message = STANDARD
        .decode(&request.message)
        .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "Bad pairing message".into()))?;

    let mut offer = lock(&inner.offer);
    let Some(current) = offer.as_mut().filter(|offer| offer.usable()) else {
        *offer = None;
        return Err(ApiError(StatusCode::NOT_FOUND, "This device isn't showing a pairing code".into()));
    };

    current.attempts_left -= 1;
    let (answer, key) = pairing::member_respond(&current.code, &message)
        .map_err(|error| ApiError(StatusCode::BAD_REQUEST, error))?;
    let name: String = request.name.chars().take(64).collect();
    current.pending = Some(Pending { device: caller.device.clone(), name, key });

    Ok(Json(PairStartAnswer { message: STANDARD.encode(answer) }))
}

async fn pair_finish(
    State(inner): State<Arc<Inner>>,
    Extension(caller): Extension<Caller>,
    Json(request): Json<PairFinish>,
) -> Result<Json<PairFinishAnswer>, ApiError> {
    let wrong = || ApiError(StatusCode::FORBIDDEN, "Wrong code".into());

    let pending = {
        let mut offer = lock(&inner.offer);
        let Some(current) = offer.as_mut().filter(|offer| offer.usable() || offer.pending.is_some()) else {
            return Err(ApiError(StatusCode::NOT_FOUND, "This device isn't showing a pairing code".into()));
        };
        let pending = current.pending.take().ok_or_else(wrong)?;
        if pending.device != caller.device {
            return Err(wrong());
        }

        let expected = pairing::confirmation(&pending.key, "joiner", &caller.device, &inner.device_id);
        let proof = blake3::Hash::from_hex(&request.proof).map_err(|_| wrong())?;
        if proof != expected {
            if current.attempts_left == 0 {
                *offer = None;
            }
            drop(offer);
            inner.advertise();
            inner.emit_status();
            return Err(wrong());
        }

        *offer = None;
        pending
    };

    inner
        .record(vec![OpKind::AddDevice { device_id: caller.device.clone(), name: pending.name.clone() }])
        .map_err(|error| ApiError(StatusCode::INTERNAL_SERVER_ERROR, error))?;

    {
        let mut peers = lock(&inner.peers);
        let peer = peers.entry(caller.device.clone()).or_default();
        peer.name = pending.name;
        peer.last_contact = Some(Instant::now());
    }

    let group_id = lock(&inner.group).as_ref().map(|group| group.group_id.clone()).unwrap_or_default();
    let proof = pairing::confirmation(&pending.key, "member", &caller.device, &inner.device_id);

    inner.advertise();
    inner.emit_status();
    inner.emit("peer:paired", json!({ "deviceId": caller.device }));

    Ok(Json(PairFinishAnswer { proof: proof.to_hex().to_string(), group_id, name: lock(&inner.name).clone() }))
}

// Helpers.

fn bind(port: u16) -> Result<std::net::TcpListener, String> {
    let listener = std::net::TcpListener::bind(("0.0.0.0", port))
        .or_else(|_| std::net::TcpListener::bind(("0.0.0.0", 0)))
        .map_err(|error| format!("Couldn't listen for other devices: {error}"))?;
    listener.set_nonblocking(true).map_err(|error| error.to_string())?;
    Ok(listener)
}

/// `https://host:port`, from what a person typed (port defaults to ours).
pub(crate) fn base_url(address: &str) -> Result<String, String> {
    let address = address.trim().trim_start_matches("https://").trim_end_matches('/');
    if address.is_empty() || address.contains('/') || address.contains(' ') {
        return Err(format!("\"{address}\" isn't an address"));
    }

    if let Ok(socket) = address.parse::<SocketAddr>() {
        return Ok(format!("https://{socket}"));
    }
    if let Ok(ip) = address.parse::<IpAddr>() {
        return Ok(format!("https://{}", SocketAddr::new(ip, DEFAULT_PORT)));
    }
    if address.contains(':') {
        Ok(format!("https://{address}"))
    } else {
        Ok(format!("https://{address}:{DEFAULT_PORT}"))
    }
}

/// The device id behind a response, from its TLS certificate.
pub(crate) fn peer_device(response: &reqwest::Response) -> Option<String> {
    response
        .extensions()
        .get::<reqwest::tls::TlsInfo>()
        .and_then(|info| info.peer_certificate())
        .map(device_id_of)
}

pub(crate) async fn json_or_error<T: serde::de::DeserializeOwned>(response: reqwest::Response) -> Result<T, String> {
    let status = response.status();
    if status.is_success() {
        return response.json::<T>().await.map_err(|error| format!("Bad answer: {error}"));
    }
    let message = response
        .json::<Value>()
        .await
        .ok()
        .and_then(|body| body.get("error").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| format!("The other device answered {status}"));
    Err(message)
}

pub(crate) fn reach_error(address: &str, error: &reqwest::Error) -> String {
    if error.is_timeout() || error.is_connect() {
        format!("Couldn't reach {address}")
    } else {
        format!("Couldn't reach {address}: {error}")
    }
}

pub(crate) fn group_hash(group_id: &str) -> String {
    blake3::hash(group_id.as_bytes()).to_hex()[..16].to_string()
}

fn read_group(dir: &Path) -> Option<Group> {
    let text = std::fs::read_to_string(dir.join("group.json")).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_group(dir: &Path, group: &Group) -> Result<(), String> {
    let text = serde_json::to_vec_pretty(group).map_err(|error| error.to_string())?;
    let path = dir.join("group.json");
    let temp = dir.join(format!("group.{}.tmp", uuid::Uuid::new_v4()));
    std::fs::write(&temp, text).map_err(|error| error.to_string())?;
    std::fs::rename(&temp, &path).map_err(|error| error.to_string())
}

/// Moves the logs aside (`<dir>/archive/<time>/`), kept in case they're
/// needed, rather than deleted.
fn archive_logs(dir: &Path) {
    let logs = dir.join("logs");
    let has_logs = std::fs::read_dir(&logs).map(|mut entries| entries.next().is_some()).unwrap_or(false);
    if !has_logs {
        return;
    }
    let archive = dir.join("archive");
    let _ = std::fs::create_dir_all(&archive);
    let _ = std::fs::rename(&logs, archive.join(now_ms().to_string()));
}

/// This device's IPv4 addresses on its networks.
pub(crate) fn local_addresses() -> Vec<IpAddr> {
    let mut addresses: Vec<IpAddr> = if_addrs::get_if_addrs()
        .map(|interfaces| {
            interfaces
                .into_iter()
                .filter(|interface| !interface.is_loopback())
                .map(|interface| interface.ip())
                .filter(|ip| matches!(ip, IpAddr::V4(v4) if !v4.is_link_local()))
                .collect()
        })
        .unwrap_or_default();
    addresses.sort();
    addresses.dedup();
    addresses
}
