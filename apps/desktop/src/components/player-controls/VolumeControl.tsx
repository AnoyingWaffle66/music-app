import Slider from "rc-slider";
import { VolumeIcon } from "../icons/icons";

import "rc-slider/assets/index.css";

interface VolumeControlProps {
    /** 0 to 1. */
    volume: number;
    onChange: (volume: number) => void;
}

export function VolumeControl({ volume, onChange }: VolumeControlProps) {
    return (
        <div className="volume-control">
            <VolumeIcon />

            <Slider
                min={0}
                max={1}
                step={0.01}
                value={volume}
                onChange={value => onChange(Number(value))}
            />
        </div>
    );
}
