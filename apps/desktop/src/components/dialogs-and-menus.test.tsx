import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { confirmDialog, notify, openAddToPlaylist, promptDialog, toggleShortcutsDialog, useDialogStore, useToastStore } from "../stores/ui-store";
import { resetStore } from "../test/fixtures";
import { ContextMenu, useMenuAnchor, type ContextMenuItem } from "./context-menu/ContextMenu";
import { DialogHost } from "./dialogs/DialogHost";

vi.mock("../server/server-session", async () => (await import("../test/session-mock")).sessionMock.module);

beforeEach(() => {
    resetStore(useDialogStore);
    useToastStore.setState({ toasts: [] });
});

/** Opens a dialog (outside act's promise handling) and returns its answer. */
function open<T>(show: () => Promise<T>): Promise<T> {
    let result!: Promise<T>;
    act(() => {
        result = show();
    });
    return result;
}

describe("DialogHost", () => {
    it("confirms or cancels", async () => {
        render(<DialogHost />);
        let result = open(() => confirmDialog({ title: "Delete?", message: "Gone for good", confirmLabel: "Delete", destructive: true }));
        expect(screen.getByRole("dialog", { name: "Delete?" })).toHaveTextContent("Gone for good");
        expect(screen.getByRole("button", { name: "Delete" })).toHaveClass("button--danger");
        await userEvent.click(screen.getByRole("button", { name: "Delete" }));
        expect(await result).toBe(true);
        expect(screen.queryByRole("dialog")).toBeNull();

        result = open(() => confirmDialog({ title: "Sure?", message: "m", confirmLabel: "Yes" }));
        expect(screen.getByRole("button", { name: "Yes" })).toHaveClass("button--primary");
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await result).toBe(false);
    });

    it("asks for text, trimming it and checking it", async () => {
        render(<DialogHost />);
        const result = open(() => promptDialog({ title: "Rename", message: "New name", initialValue: "Old", confirmLabel: "Save", isValid: v => v !== "bad" }));
        const input = screen.getByRole("textbox");
        expect(input).toHaveValue("Old");
        await userEvent.clear(input);
        expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
        await userEvent.type(input, "bad");
        expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
        fireEvent.submit(input.closest("form")!);
        expect(screen.getByRole("dialog")).toBeInTheDocument();
        await userEvent.clear(input);
        await userEvent.type(input, "  New  {Enter}");
        expect(await result).toBe("New");
    });

    it("cancels a prompt", async () => {
        render(<DialogHost />);
        const result = open(() => promptDialog({ title: "Name", confirmLabel: "OK" }));
        expect(screen.getByText("Name", { selector: "h2" })).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(await result).toBeNull();
    });

    it("shows the shortcuts list, the playlist picker and toasts", async () => {
        render(<DialogHost />);
        act(() => toggleShortcutsDialog());
        expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toHaveTextContent("Play / pause");
        await userEvent.click(screen.getByRole("button", { name: "Close" }));
        expect(screen.queryByRole("dialog")).toBeNull();
        act(() => openAddToPlaylist(["a"]));
        expect(screen.getByRole("dialog", { name: "Add to playlist" })).toBeInTheDocument();
        act(() => notify("Saved"));
        expect(screen.getByRole("status")).toHaveTextContent("Saved");
    });
});

describe("ContextMenu", () => {
    const items = (onSelect = vi.fn()): ContextMenuItem[] => [
        { label: "Disabled", onSelect, disabled: true },
        { label: "Play", onSelect },
    ];
    const sized = (w: number, h: number) => vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ width: w, height: h, top: 0, left: 0, right: w, bottom: h, x: 0, y: 0, toJSON() {} } as DOMRect);

    it("opens at the cursor, focuses the first enabled item and runs it", async () => {
        const onClose = vi.fn();
        const onSelect = vi.fn();
        render(<ContextMenu anchor={{ x: 10, y: 20 }} items={items(onSelect)} onClose={onClose} />);
        const menu = screen.getByRole("menu");
        expect(menu.style.visibility).toBe("visible");
        expect(screen.getByRole("menuitem", { name: "Play" })).toHaveFocus();
        await userEvent.click(screen.getByRole("menuitem", { name: "Play" }));
        expect(onClose).toHaveBeenCalled();
        expect(onSelect).toHaveBeenCalled();
    });

    it("flips near the edges of the window", () => {
        const spy = sized(100, 50);
        Object.assign(window, { innerWidth: 300, innerHeight: 200 });
        render(<ContextMenu anchor={{ x: 280, y: 190 }} items={items()} onClose={() => {}} />);
        const menu = screen.getByRole("menu");
        expect([menu.style.top, menu.style.left]).toEqual(["140px", "180px"]);
        spy.mockRestore();
    });

    it("opens below an element, or above it without room", () => {
        Object.assign(window, { innerWidth: 300, innerHeight: 200 });
        const anchor = document.body.appendChild(document.createElement("button"));
        const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
            const rect = this === anchor ? { top: 150, bottom: 170, left: 200, right: 250 } : { top: 0, bottom: 50, left: 0, right: 100 };
            return { ...rect, width: rect.right - rect.left, height: rect.bottom - rect.top, x: rect.left, y: rect.top, toJSON() {} } as DOMRect;
        });
        const { unmount } = render(<ContextMenu anchor={anchor} items={items()} onClose={() => {}} />);
        expect([screen.getByRole("menu").style.top, screen.getByRole("menu").style.left]).toEqual(["96px", "150px"]);
        unmount();
        spy.mockImplementation(function (this: Element) {
            const rect = this === anchor ? { top: 10, bottom: 30, left: 0, right: 40 } : { top: 0, bottom: 50, left: 0, right: 100 };
            return { ...rect, width: rect.right - rect.left, height: rect.bottom - rect.top, x: rect.left, y: rect.top, toJSON() {} } as DOMRect;
        });
        render(<ContextMenu anchor={anchor} items={items()} onClose={() => {}} />);
        expect([screen.getByRole("menu").style.top, screen.getByRole("menu").style.left]).toEqual(["34px", "8px"]);
        spy.mockRestore();
        anchor.remove();
    });

    it("closes on outside clicks, Escape, resizing and leaving the window", () => {
        const anchor = document.body.appendChild(document.createElement("button"));
        const onClose = vi.fn();
        render(<ContextMenu anchor={anchor} items={items()} onClose={onClose} />);
        fireEvent.pointerDown(screen.getByRole("menuitem", { name: "Play" }));
        fireEvent.pointerDown(anchor, { button: 0 });
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.pointerDown(anchor, { button: 2 });
        fireEvent.pointerDown(document.body);
        fireEvent.keyDown(document, { key: "a" });
        expect(onClose).toHaveBeenCalledTimes(2);
        fireEvent.keyDown(document, { key: "Escape" });
        expect(anchor).toHaveFocus();
        window.dispatchEvent(new Event("resize"));
        window.dispatchEvent(new Event("blur"));
        expect(onClose).toHaveBeenCalledTimes(5);
        anchor.remove();
    });

    it("Escape at a cursor menu just closes", () => {
        const onClose = vi.fn();
        render(<ContextMenu anchor={{ x: 1, y: 1 }} items={items()} onClose={onClose} />);
        fireEvent.keyDown(document, { key: "Escape" });
        expect(onClose).toHaveBeenCalled();
    });
});

describe("useMenuAnchor", () => {
    function Row() {
        const menu = useMenuAnchor();
        return (
            <div onContextMenu={menu.openAtCursor} data-testid="row">
                <input aria-label="field" />
                <span onContextMenu={e => e.preventDefault()}>inner</span>
                <button onClick={e => menu.toggleFrom(e.currentTarget)}>More</button>
                {menu.anchor && <ContextMenu anchor={menu.anchor} items={[{ label: "Go", onSelect: () => {} }]} onClose={menu.close} />}
            </div>
        );
    }

    it("opens at a right-click, toggles from a button, and leaves text fields and inner menus alone", async () => {
        render(<Row />);
        fireEvent.contextMenu(screen.getByLabelText("field"));
        fireEvent.contextMenu(screen.getByText("inner"));
        expect(screen.queryByRole("menu")).toBeNull();
        fireEvent.contextMenu(screen.getByTestId("row"), { clientX: 5, clientY: 6 });
        expect(screen.getByRole("menu")).toBeInTheDocument();
        fireEvent.keyDown(document, { key: "Escape" });
        expect(screen.queryByRole("menu")).toBeNull();
        await userEvent.click(screen.getByText("More"));
        expect(screen.getByRole("menu")).toBeInTheDocument();
        await userEvent.click(screen.getByText("More"));
        expect(screen.queryByRole("menu")).toBeNull();
    });
});
