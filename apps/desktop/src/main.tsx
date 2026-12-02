import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import { ErrorBoundary } from "./components/error-boundary/ErrorBoundary";
import { disableNativeContextMenu } from "./native-behavior";
import { configureSync } from "@music/sync";

configureSync({
    storage: localStorage,
    uuid: () => crypto.randomUUID(),
    onOutboxChanged: () => window.dispatchEvent(new Event("music-outbox-changed")),
});

disableNativeContextMenu();

// Only used for online search results so far. Backend calls retry on their
// own, and window focus means nothing to a desktop app.
const queryClient = new QueryClient({
    defaultOptions: {
        queries: { retry: false, refetchOnWindowFocus: false },
    },
});

ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
        <QueryClientProvider client={queryClient}>
            <ErrorBoundary>
                <App />
            </ErrorBoundary>
        </QueryClientProvider>
    </React.StrictMode>
);