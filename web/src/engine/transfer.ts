// Moving the open project between the browser's storage and the engine's disk, over the paired
// connection (transfer.* in docs/protocol.md). Media names are content hashes, so only files the
// other side doesn't have travel.

import { type Links, mediaOf, versionOf } from "@/browser/links";
import { type SavedIncoming, saveIncoming } from "@/browser/save-incoming";
import type { OpfsStore } from "@/browser/storage";
import type { Conn } from "./conn";
import { EngineError } from "./conn";
import type { Project } from "./protocol";

export type Progress = (done: number, total: number) => void;

const B64_STEP = 0x8000;

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += B64_STEP) s += String.fromCharCode(...bytes.subarray(i, i + B64_STEP));
  return btoa(s);
}

export function fromBase64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

type Requester = Pick<Conn, "request">;

/** Sends browser project `id` to the engine, which opens it. */
export async function sendToEngine(conn: Requester, store: OpfsStore, links: Links, id: string, progress: Progress = () => {}): Promise<{ path: string; keptBoth: boolean }> {
  const json = await store.readProject(id);
  const link = links.get(id);
  const r = await conn.request<{ path: string; missing: string[]; kept_both: boolean; chunk: number }>("transfer.begin", {
    project: JSON.parse(json),
    ...(link.enginePath ? { path: link.enginePath } : {}),
  });
  let done = 0;
  progress(done, r.missing.length);
  for (const media of r.missing) {
    const bytes = await store.readMedia(media);
    for (let offset = 0; offset === 0 || offset < bytes.length; offset += r.chunk) {
      const end = Math.min(bytes.length, offset + r.chunk);
      await conn.request("transfer.media", { media, offset, data: toBase64(bytes.subarray(offset, end)), last: end === bytes.length });
    }
    progress(++done, r.missing.length);
  }
  await conn.request("transfer.finish");
  links.set(id, { enginePath: r.path, engineVersion: await versionOf(json) });
  return { path: r.path, keptBoth: r.kept_both };
}

/** Takes the engine's open project (and media the browser lacks) into the browser's storage. */
export async function takeFromEngine(conn: Requester, store: OpfsStore, links: Links, progress: Progress = () => {}): Promise<SavedIncoming> {
  const r = await conn.request<{ path: string; media: string[]; project: Project }>("transfer.out");
  const wanted: string[] = [];
  for (const m of mediaOf(r.project)) if (!(await store.hasMedia(m))) wanted.push(m);
  let done = 0;
  progress(done, wanted.length);
  for (const media of wanted) {
    const parts: Uint8Array[] = [];
    let have = 0;
    for (;;) {
      const p = await conn.request<{ data: string; size: number }>("transfer.read", { media, offset: have });
      const bytes = fromBase64(p.data);
      parts.push(bytes);
      have += bytes.length;
      if (have >= p.size) break;
      if (bytes.length === 0) throw new EngineError(`${media}: the file ended early`);
    }
    const whole = new Uint8Array(have);
    let at = 0;
    for (const p of parts) {
      whole.set(p, at);
      at += p.length;
    }
    await store.writeMedia(media, whole);
    progress(++done, wanted.length);
  }
  const json = JSON.stringify(r.project, null, 2);
  const saved = await saveIncoming(store, links, json, links.find((l) => l.enginePath === r.path), (l) => l.engineVersion);
  if (saved.keptBoth) {
    // The folder now belongs to the new copy; the old one becomes a project of its own.
    const old = links.find((l) => l.enginePath === r.path);
    if (old) links.set(old, { enginePath: undefined, engineVersion: undefined });
  }
  links.set(saved.id, { enginePath: r.path, engineVersion: await versionOf(json) });
  return saved;
}
