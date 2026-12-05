//! Peer sync: the devices of one person, on the same network, keep one
//! library in step with no server.
//!
//! Every change to playlists, likes and the deleted list is an operation
//! ([`ops`]) in its device's append-only log ([`store`]); devices swap the
//! operations the other lacks, and each rebuilds the same state from them
//! ([`state`]).

pub mod ops;
pub mod position;
pub mod state;
pub mod store;

#[cfg(test)]
mod tests;
