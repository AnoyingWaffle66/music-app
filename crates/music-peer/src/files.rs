//! Songs between devices (filled in with the song sync).

use std::{collections::HashSet, sync::Arc};

use axum::Router;

use crate::node::Inner;

/// The app's songs, for serving and fetching.
pub trait Files: Send + Sync {}

pub(crate) fn routes() -> Router<Arc<Inner>> {
    Router::new()
}

pub(crate) async fn after_sync(
    _inner: &Arc<Inner>,
    _files: Arc<dyn Files>,
    _client: &reqwest::Client,
    _reached: &HashSet<String>,
) {
}
