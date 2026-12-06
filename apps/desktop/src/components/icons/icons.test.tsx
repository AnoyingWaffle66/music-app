import { render } from "@testing-library/react";
import type { ComponentType } from "react";
import { describe, expect, it } from "vitest";
import * as icons from "./icons";

describe("icons", () => {
    it.each(Object.entries(icons) as [string, ComponentType<{ className?: string }>][])("%s is a decorative SVG that takes a class", (_name, Icon) => {
        const { container } = render(<Icon className="extra" />);
        const svg = container.querySelector("svg")!;
        expect(svg).toHaveAttribute("aria-hidden", "true");
        expect(svg).toHaveClass("extra");
        expect(svg.getAttribute("viewBox")).toMatch(/^0 0 \d+ \d+$/);
        expect(svg.children.length).toBeGreaterThan(0);
    });
});
