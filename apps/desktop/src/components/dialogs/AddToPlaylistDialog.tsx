import type { Playlist } from "@music/shared-types";
import {
    addToPlaylist,
    createPlaylist,
    useCollectionsStore,
} from "../../stores/collections-store";
import { PlusIcon } from "../icons/icons";
import { PlaylistCover } from "../playlist-cover/PlaylistCover";
import { Modal } from "./Modal";
import { promptDialog } from "../../stores/ui-store";

interface AddToPlaylistDialogProps {
    trackIds: string[];
    onClose: () => void;
}

/** Lists the user's playlists; picking one adds the tracks to it. */
export function AddToPlaylistDialog({ trackIds, onClose }: AddToPlaylistDialogProps) {
    const playlists = useCollectionsStore(state => state.playlists);

    const addTo = async (playlist: Playlist) => {
        // Close first: a duplicate prompt replaces this dialog.
        onClose();
        await addToPlaylist(playlist.id, trackIds);
    };

    const createAndAdd = async () => {
        const name = await promptDialog({
            title: "New playlist",
            placeholder: "Playlist name",
            confirmLabel: "Create",
        });

        if (!name) return;

        const playlist = await createPlaylist(name);

        if (playlist) await addToPlaylist(playlist.id, trackIds);
    };

    return (
        <Modal title="Add to playlist" onClose={onClose}>
            <div className="playlist-picker">
                <button className="playlist-picker__item" onClick={() => void createAndAdd()}>
                    <span className="playlist-picker__new-icon">
                        <PlusIcon />
                    </span>
                    <span className="playlist-picker__name">New playlist</span>
                </button>

                {playlists.map(playlist => (
                    <button
                        key={playlist.id}
                        className="playlist-picker__item"
                        onClick={() => void addTo(playlist)}
                    >
                        <PlaylistCover playlist={playlist} size={40} />
                        <span className="playlist-picker__name">{playlist.name}</span>
                        <span className="playlist-picker__count">
                            {playlist.entries.length}
                        </span>
                    </button>
                ))}
            </div>
        </Modal>
    );
}
