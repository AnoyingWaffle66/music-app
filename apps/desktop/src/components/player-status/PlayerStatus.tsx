interface PlayerStatusProps {
    status: string;
}

/** Shows the player's status message; renders nothing while it is "Fine". */
export function PlayerStatus({ status }: PlayerStatusProps) {
    if (status === "Fine") return null;

    return <p className="player-status">{status}</p>;
}
