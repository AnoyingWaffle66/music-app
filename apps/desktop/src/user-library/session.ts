import type { UserLibraryStore } from "@music/shared-types";
import { LocalJsonUserLibraryStore } from "./local-json-store";

/**
 * The signed-in user. There are no accounts yet, so everything belongs to a
 * single local user. When accounts arrive, this is where the active user (and
 * a server-backed {@link UserLibraryStore}) gets swapped in.
 */
export const LOCAL_USER_ID = "local";

export function createUserLibraryStore(userId: string = LOCAL_USER_ID): UserLibraryStore {
    return new LocalJsonUserLibraryStore(userId);
}
