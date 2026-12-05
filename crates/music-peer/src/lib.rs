//! Peer sync: the devices of one person, on the same network, keep one
//! library in step with no server.
//!
//! Every change to playlists, likes and the deleted list is an operation
//! ([`ops`]) in its device's append-only log ([`store`]); devices swap the
//! operations the other lacks, and each rebuilds the same state from them
//! ([`state`]). A [`Node`] serves the other devices over mutual TLS
//! ([`identity`]), pairs new ones with a short code ([`pairing`]) and finds
//! them on the network (mDNS).

mod discovery;
pub mod files;
pub mod identity;
pub mod node;
pub mod ops;
pub mod pairing;
pub mod position;
pub mod state;
pub mod store;

pub use identity::Identity;
pub use node::{Config, Node, Status};
pub use ops::Op;
pub use store::{Command, Seed};

#[cfg(test)]
mod tests;
