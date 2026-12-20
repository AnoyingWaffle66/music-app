import { ApiError, type ApiClient } from "@music/api-client";
import type { OnlineError } from "@music/shared-types";

/** Runs `call` on the server, turning its errors into `OnlineError`s. */
export async function onServer<T>(call: (client: ApiClient) => Promise<T>): Promise<T> {
    // Lazy: the server session imports stores that import this module.
    const { serverClient } = await import("../server/server-session");

    try {
        return await call(await serverClient());
    } catch (error) {
        if (error instanceof ApiError) {
            const online: OnlineError = error.online ?? { kind: "network", message: error.message };
            throw online;
        }
        throw error;
    }
}
