// Screens live in src/app, where every file is a route; their tests live here.
function mockStore(state: object) {
    return jest.requireActual("zustand").create(() => state);
}
function mockElement(type: string, props: object | null, ...children: unknown[]) {
    const React = jest.requireActual("react");
    const RN = jest.requireActual("react-native");
    return React.createElement(RN[type], props, ...children);
}

jest.mock("expo-router", () => ({ router: { back: jest.fn(), canGoBack: jest.fn(() => true) } }));
jest.mock("expo-clipboard", () => ({ setStringAsync: jest.fn(async () => true) }));
jest.mock("@expo/vector-icons", () => ({ MaterialIcons: ({ name }: { name: string }) => mockElement("Text", null, `icon:${name}`) }));
jest.mock("../server/session", () => ({
    SETUP_ON_DESKTOP: "Set up your server from the desktop app first.",
    useSession: mockStore({ setup: { phase: "idle" } }),
    joinServer: jest.fn(async () => {}),
    cancelSetup: jest.fn(),
}));
jest.mock("../ui/toast-store", () => ({ notify: jest.fn() }));

import { act, fireEvent, render, screen } from "@testing-library/react-native";
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import SetupScreen from "../app/setup";
import { cancelSetup, joinServer, useSession } from "../server/session";
import { updateSettings } from "../settings";
import { notify } from "../ui/toast-store";

const setSetup = (setup: object) => act(async () => (useSession as unknown as { setState: (s: object) => void }).setState({ setup }));
const press = (text: string) => fireEvent.press(screen.getByText(text));
const type = (placeholder: string, text: string) => fireEvent.changeText(screen.getByPlaceholderText(placeholder), text);
/** The SSH port field, the one with no hint. */
const portField = () => screen.getByDisplayValue("22");

async function fillIn() {
    await type("Tailscale name, hostname or IP", "music.home");
    await fireEvent.changeText(portField(), "2222");
    await type("Your account on that computer", "josh");
    await type("Used once to add this phone's key; never saved", "secret");
}
const FORM = { host: "music.home", port: 2222, user: "josh", password: "secret" };

beforeEach(async () => {
    jest.clearAllMocks();
    updateSettings({ server: null });
    await setSetup({ phase: "idle" });
});

it("explains where the server is set up", async () => {
    await render(<SetupScreen />);
    expect(screen.getByText("Join your music server")).toBeOnTheScreen();
    expect(screen.getByText(/Set up your server from the desktop app first\. The phone signs in over SSH/)).toBeOnTheScreen();
});

it("joins with the login typed in", async () => {
    await render(<SetupScreen />);
    await fillIn();
    await press("Join");
    expect(joinServer).toHaveBeenCalledWith(FORM);
});

it("joins from the password field's return key", async () => {
    await render(<SetupScreen />);
    await fillIn();
    await fireEvent(screen.getByPlaceholderText("Used once to add this phone's key; never saved"), "submitEditing");
    expect(joinServer).toHaveBeenCalledWith(FORM);
});

it("uses port 22 when the port isn't a number", async () => {
    await render(<SetupScreen />);
    await fireEvent.changeText(portField(), "ssh");
    await press("Join");
    expect(joinServer).toHaveBeenCalledWith({ host: "", port: 22, user: "", password: "" });
});

it("spins and says the step while joining", async () => {
    await render(<SetupScreen />);
    await setSetup({ phase: "working", step: "Finding the server…" });
    expect(screen.getByText("Finding the server…")).toBeOnTheScreen();
    expect(screen.container.queryAll(node => node.type === "ActivityIndicator")).toHaveLength(1);
    expect(screen.queryByText("Join")).toBeNull();
});

it("asks whether the host key is the server's, and continues or cancels", async () => {
    await render(<SetupScreen />);
    await fillIn();
    await setSetup({ phase: "confirmHostKey", message: "First time connecting.", fingerprint: "SHA256:abc" });
    expect(screen.getByText("Is this your server?")).toBeOnTheScreen();
    expect(screen.getByText("First time connecting.")).toBeOnTheScreen();
    expect(screen.getByText("SHA256:abc")).toBeOnTheScreen();
    expect(screen.queryByText("Join")).toBeNull();
    await press("It's my server");
    expect(joinServer).toHaveBeenCalledWith(FORM, "SHA256:abc");
    await press("Cancel");
    expect(cancelSetup).toHaveBeenCalled();
});

it("shows the error", async () => {
    await setSetup({ phase: "error", message: "Wrong password." });
    await render(<SetupScreen />);
    expect(screen.getByText("Wrong password.")).toBeOnTheScreen();
    expect(screen.queryByText("Copy command")).toBeNull();
    expect(screen.getByText("Join")).toBeOnTheScreen();
});

it("gives the command to add the phone's key, and copies it", async () => {
    await setSetup({ phase: "error", message: "Password sign-in is off.", publicKey: "ssh-ed25519 AAA phone" });
    await render(<SetupScreen />);
    const command = "echo 'ssh-ed25519 AAA phone' >> ~/.ssh/authorized_keys";
    expect(screen.getByText(command)).toBeOnTheScreen();
    await press("Copy command");
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(command);
    expect(notify).toHaveBeenCalledWith("Copied");
});

it("goes back once joined", async () => {
    await render(<SetupScreen />);
    expect(router.back).not.toHaveBeenCalled();
    await act(async () => updateSettings({ server: { url: "http://server" } } as never));
    expect(router.back).toHaveBeenCalled();
});

it("stays when there's nowhere to go back to", async () => {
    jest.mocked(router.canGoBack).mockReturnValue(false);
    updateSettings({ server: { url: "http://server" } } as never);
    await render(<SetupScreen />);
    expect(router.back).not.toHaveBeenCalled();
});
