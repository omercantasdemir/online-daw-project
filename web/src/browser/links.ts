// Where else a browser project lives: its folder on the engine's disk and on Google Drive, and
// which version was last the same on both sides. Kept in localStorage, one record per project.

import type { StorageLike } from "@/lib/file-picker";
import type { Project } from "@/engine/protocol";

export interface ProjectLink {
  /** Folder on the engine's computer, and the version last exchanged with it. */
  enginePath?: string;
  engineVersion?: string;
  /** Folder and project.json on Drive, its checksum there, and the version last exchanged. */
  driveFolder?: string;
  driveFile?: string;
  driveSum?: string | null;
  driveVersion?: string;
}

const KEY = "daw.links";

export class Links {
  constructor(private readonly store: StorageLike | null) {}

  private all(): Record<string, ProjectLink> {
    try {
      const v: unknown = JSON.parse(this.store?.getItem(KEY) ?? "{}");
      return v && typeof v === "object" ? (v as Record<string, ProjectLink>) : {};
    } catch {
      return {};
    }
  }

  private write(all: Record<string, ProjectLink>) {
    try {
      this.store?.setItem(KEY, JSON.stringify(all));
    } catch {
      // Storage full or blocked: the link is only a convenience.
    }
  }

  get(id: string): ProjectLink {
    return this.all()[id] ?? {};
  }

  set(id: string, change: ProjectLink) {
    const all = this.all();
    all[id] = { ...all[id], ...change };
    this.write(all);
  }

  remove(id: string) {
    const all = this.all();
    delete all[id];
    this.write(all);
  }

  find(pred: (l: ProjectLink) => boolean): string | null {
    return Object.entries(this.all()).find(([, l]) => pred(l))?.[0] ?? null;
  }
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, x]) => [k, sortKeys(x)]),
    );
  }
  return v;
}

/** A short fingerprint of a project's content, whatever the spacing or key order of its text. */
export async function versionOf(json: string): Promise<string> {
  const text = JSON.stringify(sortKeys(JSON.parse(json)));
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d).slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Every media file a project uses (clips and their other takes, cab IRs, amp models, drum samples), once each. */
export function mediaOf(p: Pick<Project, "tracks">): string[] {
  const names = new Set<string>();
  for (const t of p.tracks) {
    for (const c of t.clips ?? []) {
      names.add(c.media);
      for (const k of c.takes ?? []) names.add(k.media);
      if (c.stretch) names.add(c.stretch.source);
    }
    for (const f of t.fx ?? []) if ((f.type === "cab" || f.type === "nam") && f.media) names.add(f.media);
    for (const d of t.drums ?? []) for (const l of d.lanes) if (/\.wav$/i.test(l.sound)) names.add(l.sound);
  }
  return [...names].sort();
}
