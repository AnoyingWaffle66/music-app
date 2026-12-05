//! Finding devices on the network with mDNS (`_musicpeer._tcp`). Each
//! device advertises its id, name, the library it's in (a hash of the
//! group id, so the id itself isn't broadcast) and whether it shows a
//! pairing code; every device listens for the others.

use std::{
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Instant,
};

use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};

use crate::node::{Inner, Node};

const SERVICE: &str = "_musicpeer._tcp.local.";

pub(crate) struct Discovery {
    daemon: ServiceDaemon,
    fullname: std::sync::Mutex<Option<String>>,
}

impl Discovery {
    pub(crate) fn start(node: &Node) -> Result<Discovery, String> {
        let daemon = ServiceDaemon::new().map_err(|error| error.to_string())?;
        let events = daemon.browse(SERVICE).map_err(|error| error.to_string())?;

        let discovery = Discovery { daemon, fullname: std::sync::Mutex::new(None) };
        discovery.advertise(&node.0);

        let weak = Arc::downgrade(&node.0);
        node.0.runtime.spawn(async move {
            while let Ok(event) = events.recv_async().await {
                let Some(inner) = weak.upgrade() else { return };
                handle(&inner, event);
            }
        });

        Ok(discovery)
    }

    /// (Re)announces this device with its current name and state.
    pub(crate) fn advertise(&self, inner: &Inner) {
        let id = inner.device_id.clone();
        let name = inner.name.lock().map(|name| name.clone()).unwrap_or_default();
        let group = inner.group_hash();
        let pairing = if inner.pairing_open() { "1" } else { "0" };

        let properties = [
            ("d", id.as_str()),
            ("n", name.as_str()),
            ("g", group.as_str()),
            ("p", pairing),
            ("v", "1"),
        ];

        let info = ServiceInfo::new(SERVICE, &id, &format!("{id}.local."), "", inner.port, &properties[..])
            .map(ServiceInfo::enable_addr_auto);

        match info {
            Ok(info) => {
                let fullname = info.get_fullname().to_string();
                if let Err(error) = self.daemon.register(info) {
                    eprintln!("Couldn't advertise this device: {error}");
                }
                *self.fullname.lock().unwrap_or_else(|p| p.into_inner()) = Some(fullname);
            }
            Err(error) => eprintln!("Couldn't advertise this device: {error}"),
        }
    }

    pub(crate) fn stop(self) {
        if let Some(fullname) = self.fullname.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = self.daemon.unregister(&fullname);
        }
        let _ = self.daemon.shutdown();
    }
}

fn handle(inner: &Arc<Inner>, event: ServiceEvent) {
    match event {
        ServiceEvent::ServiceResolved(info) => {
            let Some(id) = info.get_property_val_str("d").map(str::to_string) else { return };
            if id == inner.device_id || !crate::store::valid_device_id(&id) {
                return;
            }

            let addresses: Vec<SocketAddr> = info
                .get_addresses_v4()
                .into_iter()
                .filter(|ip| !ip.is_loopback() && !ip.is_link_local())
                .map(|ip| SocketAddr::new(IpAddr::V4(*ip), info.get_port()))
                .collect();

            let group = info.get_property_val_str("g").unwrap_or("").to_string();
            let same_library = !group.is_empty() && group == inner.group_hash();

            {
                let mut peers = inner.peers.lock().unwrap_or_else(|p| p.into_inner());
                let peer = peers.entry(id).or_default();
                peer.name = info.get_property_val_str("n").unwrap_or("").to_string();
                peer.pairing = info.get_property_val_str("p") == Some("1");
                peer.group_hash = group;
                peer.discovered = true;
                // Advertised addresses first; ones learned from calls stay as fallbacks.
                let mut merged = addresses;
                for address in &peer.addresses {
                    if !merged.contains(address) {
                        merged.push(*address);
                    }
                }
                peer.addresses = merged;
                if same_library {
                    peer.last_contact.get_or_insert_with(Instant::now);
                }
            }

            inner.emit_status();
            if same_library {
                inner.kick_sync();
            }
        }
        ServiceEvent::ServiceRemoved(_, fullname) => {
            let id = fullname.split('.').next().unwrap_or("").to_string();
            if let Some(peer) = inner.peers.lock().unwrap_or_else(|p| p.into_inner()).get_mut(&id) {
                peer.discovered = false;
                peer.pairing = false;
            }
            inner.emit_status();
        }
        _ => {}
    }
}
