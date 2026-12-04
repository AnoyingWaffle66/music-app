import { IconButton } from "../icon-button/IconButton";
import { RepeatIcon, RepeatOneIcon } from "../icons/icons";

interface RepeatButtonProps {
    looping: boolean;
    repeatOne: boolean;
    onClick: () => void;
}

/** Cycles off → repeat the queue → repeat this song. */
export function RepeatButton({ looping, repeatOne, onClick }: RepeatButtonProps) {
    let label = "Repeat: off. Click to repeat the queue";
    if (repeatOne) label = "Repeat: this song. Click to turn repeat off";
    else if (looping) label = "Repeat: the queue. Click to repeat this song";

    return (
        <IconButton label={label} className="repeat-button" active={looping || repeatOne} onClick={onClick}>
            {repeatOne ? <RepeatOneIcon /> : <RepeatIcon />}
        </IconButton>
    );
}
