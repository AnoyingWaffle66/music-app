//! Peer sync on the phone (crates/music-peer): the `peer*` calls.
//!
//! The phone's key comes from the app (it keeps it in the secure store),
//! made by `peerNewIdentity` the first time. Events (`peer:status`,
//! `peer:changed`, …) go to Kotlin like the others.

use std::sync::Arc;

use music_peer::{Command, Config, Identity, Node, Seed};
use serde_json::{json, Value};

use crate::{arg, err, ok, Core};

fn node(core: &Core) -> Result<Node, Value> {
    core.peer
        .lock()
        .map_err(|_| json!("Peer sync failed"))?
        .clone()
        .ok_or_else(|| json!("Peer sync hasn't started"))
}

/// Answers a `peer*` call, or `None` for any other method.
pub(crate) fn dispatch(core: &Core, method: &str, args: &Value) -> Option<Result<Value, Value>> {
    let result = match method {
        "peerNewIdentity" => Identity::generate().map_err(err).and_then(ok),
        "peerStart" => start(core, args),
        "peerStatus" => node(core).and_then(|node| ok(node.status())),
        "peerCreate" => (|| {
            let node = node(core)?;
            let seed: Seed = arg(args, "seed")?;
            node.create_library(seed).map_err(err)?;
            ok(node.status())
        })(),
        "peerOpenPairing" => node(core).and_then(|node| node.open_pairing().map_err(err)).and_then(ok),
        "peerClosePairing" => node(core).map(|node| {
            node.close_pairing();
            Value::Null
        }),
        "peerPairable" => node(core).and_then(|node| ok(node.pairable())),
        "peerJoin" => (|| {
            let node = node(core)?;
            let address: String = arg(args, "address")?;
            let code: String = arg(args, "code")?;
            let seed: Seed = arg(args, "seed")?;
            core.runtime.block_on(node.join(&address, &code, seed)).map_err(err)?;
            ok(node.status())
        })(),
        "peerRun" => (|| {
            let command: Command = arg(args, "command")?;
            node(core)?.run(command).map_err(err)
        })(),
        "peerDocument" => node(core).and_then(|node| node.document().map_err(err)),
        "peerSyncNow" => node(core).map(|node| {
            node.sync_now();
            Value::Null
        }),
        "peerAddAddress" => (|| {
            let node = node(core)?;
            node.add_address(&arg::<String>(args, "address")?).map_err(err)?;
            ok(node.status())
        })(),
        "peerRemoveAddress" => (|| {
            let node = node(core)?;
            node.remove_address(&arg::<String>(args, "address")?).map_err(err)?;
            ok(node.status())
        })(),
        "peerRemoveDevice" => (|| {
            let node = node(core)?;
            node.remove_device(&arg::<String>(args, "deviceId")?).map_err(err)?;
            ok(node.status())
        })(),
        "peerRename" => (|| {
            let node = node(core)?;
            node.rename(&arg::<String>(args, "name")?).map_err(err)?;
            ok(node.status())
        })(),
        // Songs: the phone's own (after each scan), the others', and where
        // its player fetches theirs.
        "peerSetSongs" => (|| {
            let root: String = arg(args, "root")?;
            let tracks: Vec<Value> = arg(args, "tracks")?;
            node(core)?.set_songs(std::path::Path::new(&root), tracks);
            Ok(Value::Null)
        })(),
        "peerRemoteSongs" => node(core).and_then(|node| ok(node.remote_songs())),
        "peerSongProxy" => node(core).and_then(|node| node.song_proxy().map_err(err)).and_then(ok),
        "peerLeave" => (|| {
            let node = node(core)?;
            node.leave().map_err(err)?;
            ok(node.status())
        })(),
        _ => return None,
    };

    Some(result)
}

/// Starts the phone's node (once).
fn start(core: &Core, args: &Value) -> Result<Value, Value> {
    let mut slot = core.peer.lock().map_err(|_| json!("Peer sync failed"))?;
    if let Some(node) = slot.as_ref() {
        return ok(node.status());
    }

    let identity: Identity = arg(args, "identity")?;
    let device_name: String = arg(args, "deviceName")?;
    let events = core.events.clone();

    let node = Node::start(
        Config {
            dir: core.data_dir.join("peer"),
            identity,
            device_name: device_name.trim().chars().take(64).collect(),
            events: Arc::new(move |name: &str, payload: Value| events.emit(name, &payload)),
            port: None,
            discovery: true,
        },
        core.runtime.handle().clone(),
    )
    .map_err(err)?;

    let status = node.status();
    *slot = Some(node);
    ok(status)
}
