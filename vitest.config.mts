import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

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
                resolve: { dedupe: ["react", "react-dom"] },
                test: {
                    name: "desktop",
                    root: "apps/desktop",
                    include: ["src/**/*.test.{ts,tsx}"],
                    environment: "jsdom",
                    setupFiles: ["src/test/setup.ts"],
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
