import { vi } from "vitest";

/**
 * Gives every element a size, so virtualized lists (which measure their
 * scroll container) render rows in jsdom. Call before rendering.
 */
export function mockLayout(width = 800, height = 600) {
    const spies = [
        vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(width),
        vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(height),
        vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width),
        vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(height),
        vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ width, height, top: 0, left: 0, right: width, bottom: height, x: 0, y: 0, toJSON() {} } as DOMRect),
    ];
    return () => spies.forEach(spy => spy.mockRestore());
}
