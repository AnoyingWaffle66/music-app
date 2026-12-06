import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

/**
 * With pnpm's hoisted layout there are several copies of React: the phone's
 * (root, 19.3.0), the desktop's (19.3.1), and ones nested under
 * @testing-library/react and zustand. The desktop tests must all use the
 * desktop's, so it's aliased, and the packages that import React are
 * pre-bundled by Vite's optimizer, which applies the alias to their CJS
 * `require("react")` too (a plain alias can't).
 */
const desktopReact = fileURLToPath(new URL("./apps/desktop/node_modules/react", import.meta.url));

/**
 * Frontend tests: the shared packages (node) and the desktop app (jsdom).
 * The phone app runs under jest-expo instead (apps/mobile/jest.config.js),
 * since React Native's own sources don't load in Vitest.
 *
 * `pnpm test` runs everything once; `pnpm test:coverage` adds coverage.
 */
export default defineConfig({
    test: {
        projects: [
            {
                test: {
                    name: "packages",
                    include: ["packages/*/src/**/*.test.ts"],
                    environment: "node",
                },
            },
            {
                plugins: [react()],
                resolve: { alias: { react: desktopReact } },
                test: {
                    name: "desktop",
                    root: "apps/desktop",
                    include: ["src/**/*.test.{ts,tsx}"],
                    environment: "jsdom",
                    setupFiles: ["src/test/setup.ts"],
                    deps: {
                        optimizer: {
                            client: {
                                enabled: true,
                                include: ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom", "react-dom/client", "@testing-library/react", "zustand", "@tanstack/react-query", "@tanstack/react-virtual", "rc-slider"],
                            },
                        },
                    },
                },
            },
        ],
        coverage: {
            provider: "v8",
            include: ["packages/*/src/**/*.{ts,tsx}", "apps/desktop/src/**/*.{ts,tsx}"],
            exclude: ["**/*.test.{ts,tsx}", "**/test/**", "**/*.d.ts", "apps/desktop/src/main.tsx"],
            reporter: ["text-summary", "text", "html"],
            reportsDirectory: "coverage/vitest",
        },
    },
});
