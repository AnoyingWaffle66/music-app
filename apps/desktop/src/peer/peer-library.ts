import { invoke } from "@tauri-apps/api/core";
import type { PeerLibrary } from "@music/sync";

/** The change log of peer sync, through the Tauri commands in src-tauri/src/peer.rs. */
export const desktopPeerLibrary: PeerLibrary = {
    run: command => invoke("peer_run", { command }),
    document: () => invoke("peer_document"),
};
