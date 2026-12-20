// Shared setup for the mobile tests. jest-expo mocks the native side of
// most Expo modules; the ones the app reads synchronously at import time
// get working in-memory stand-ins here.

const mockKv = new Map<string, string>();

jest.mock("expo-sqlite/kv-store", () => ({
    __esModule: true,
    default: {
        getItemSync: (key: string) => mockKv.get(key) ?? null,
        setItemSync: (key: string, value: string) => void mockKv.set(key, value),
        removeItemSync: (key: string) => void mockKv.delete(key),
    },
}));

let mockUuid = 0;
jest.mock("expo-crypto", () => ({
    randomUUID: () => `uuid-${++mockUuid}`,
}));

/** The in-memory key-value store behind `platform/storage`. */
(globalThis as { __kv?: Map<string, string> }).__kv = mockKv;

afterEach(() => {
    mockKv.clear();
    mockUuid = 0;
});

// The native libraries' own Jest stand-ins.
jest.mock("react-native-worklets", () => require("react-native-worklets/src/mock"));
// Reanimated's mock makes a new shared value on every render; real ones last
// for the component's life, which components rely on (e.g. a list's height
// measured once, read later).
jest.mock("react-native-reanimated", () => {
    const mock = require("react-native-reanimated/mock");
    const { useRef } = require("react");
    const useSharedValue = (init: unknown) => {
        const ref = useRef(null as unknown);
        if (ref.current === null) ref.current = mock.useSharedValue(init);
        return ref.current;
    };
    return { ...mock, __esModule: true, default: mock.default ?? mock, useSharedValue };
});
jest.mock("react-native-safe-area-context", () => require("react-native-safe-area-context/jest/mock").default);
require("react-native-gesture-handler/jestSetup");

// The app's native modules (see test/fake-native.ts) and expo-file-system (test/fake-fs.ts).
jest.mock("expo-modules-core", () => {
    const actual = jest.requireActual("expo-modules-core");
    const { core, ssh } = require("./fake-native");
    return {
        ...actual,
        requireNativeModule: (name: string) => (name === "MusicCore" ? core.native : name === "MusicSsh" ? ssh.native : actual.requireNativeModule(name)),
    };
});
jest.mock("expo-file-system", () => require("./fake-file-system").expoFileSystemMock);
jest.mock("expo-audio", () => require("./fake-audio").expoAudioMock);

beforeEach(() => {
    const { core, ssh } = require("./fake-native");
    const { fs } = require("./fake-file-system");
    core.reset();
    ssh.reset();
    fs.reset();
});
