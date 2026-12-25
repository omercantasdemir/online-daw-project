// Saving a project that arrived from somewhere else (the engine or Drive) into the browser.

import type { Links, ProjectLink } from "./links";
import { versionOf } from "./links";
import { StorageError, type OpfsStore } from "./storage";

export function newProjectId(): string {
  return crypto.randomUUID();
}

export interface SavedIncoming {
  id: string;
  /** The browser's own copy had changed too: it's still there, and this one is a new project. */
  keptBoth: boolean;
}

/**
 * Writes `json` over the browser project it came from (`id`), or as a new one. When the browser's
 * copy has changed since the version last exchanged, both are kept.
 */
export async function saveIncoming(
  store: OpfsStore,
  links: Links,
  json: string,
  id: string | null,
  lastVersion: (l: ProjectLink) => string | undefined,
): Promise<SavedIncoming> {
  let mine: string | null = null;
  if (id) {
    try {
      mine = await store.readProject(id);
    } catch (e) {
      if (!(e instanceof StorageError && e.code === "not_found")) throw e;
    }
  }
  if (id && mine != null) {
    const have = await versionOf(mine);
    if (have === (await versionOf(json)) || have === lastVersion(links.get(id))) {
      await store.writeProject(id, json);
      return { id, keptBoth: false };
    }
  }
  const fresh = newProjectId();
  await store.writeProject(fresh, json);
  return { id: fresh, keptBoth: mine != null };
}
