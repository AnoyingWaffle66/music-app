//! The phone's songs for peer sync (filled in with the song sync).

use std::sync::Arc;

use crate::Core;

pub(crate) fn files(_core: &Core) -> Option<Arc<dyn music_peer::files::Files>> {
    None
}
