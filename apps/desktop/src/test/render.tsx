import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { PlaybackProvider } from "../playback-context";
import type { PlaybackControllerDesktop } from "../playback-controller";
import { usePlayerActions } from "../use-player-actions";
import { testController } from "./controller";

/** What a page needs around it: the playback context and a query client. */
export function renderApp(ui: ReactNode, controller: PlaybackControllerDesktop = testController()) {
    const actions = renderHook(() => usePlayerActions(controller)).result.current;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrap = (node: ReactNode) => (
        <QueryClientProvider client={client}>
            <PlaybackProvider value={{ controller, actions }}>{node}</PlaybackProvider>
        </QueryClientProvider>
    );
    const result = render(wrap(ui));
    return { ...result, controller, actions, client, rerender: (node: ReactNode) => result.rerender(wrap(node)) };
}

export function queryWrapper() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
