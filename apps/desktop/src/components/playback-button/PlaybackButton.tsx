import { PlaybackState } from "../../enums/PlaybackState";

function PlaybackToString(state: PlaybackState) { // This is temporary, eventually PlaybackState will map to image icons to display over the buttons
    let stateString = "";
    switch(state) {
        case PlaybackState.PLAYING:
            stateString = "Playing";
            break;
        case PlaybackState.PAUSED:
            stateString = "Paused";
            break;
        case PlaybackState.STOPPED:
            stateString = "Stopped";
            break;
    }
    return stateString;
}

export interface PlaybackButtonProps {
    state: PlaybackState,
    onClick: () => void,
}

export const PlaybackButton = (props: PlaybackButtonProps) => {
    return (
        <button onClick={props.onClick}>{PlaybackToString(props.state)}</button>
    )
}