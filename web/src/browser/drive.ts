// Google Drive straight from the page: the same folders and files the engine uses
// ("DAW Projects/<name>/project.json" + "media/"), so a project moves freely between computers.
//
// Sign-in is Google's own popup (Google Identity Services) with the `drive.file` scope: the app
// only ever sees files it created. The access token lives in memory and lasts an hour; nothing
// secret is stored. Needs a "Web application" OAuth client id in the same Google Cloud project as
// the engine's desktop client, or each side won't see the other's files.

import { mediaOf } from "./links";
import type { Project } from "@/engine/protocol";

export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const FOLDER = "application/vnd.google-apps.folder";
const ROOT_FOLDER = "DAW Projects";
const PROJECT_FILE = "project.json";
const MEDIA_DIR = "media";
const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const GSI = "https://accounts.google.com/gsi/client";

export class DriveError extends Error {
  constructor(
    message: string,
    readonly code: "signed_out" | "changed" | "http" | "missing",
  ) {
    super(message);
    this.name = "DriveError";
  }
}

export type TokenSource = () => Promise<string>;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

interface DriveFile {
  id: string;
  name: string;
}

export interface DriveLink {
  folder: string;
  file: string;
  sum: string | null;
}

const quote = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

export class GoogleDrive {
  constructor(
    private readonly token: TokenSource,
    private readonly fetchFn: Fetch = (u, i) => fetch(u, i),
  ) {}

  private async call(url: string, what: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${await this.token()}`);
    const r = await this.fetchFn(url, { ...init, headers });
    if (r.status === 401) throw new DriveError("the Google sign-in has expired", "signed_out");
    if (!r.ok) throw new DriveError(`Drive ${what}: HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`, r.status === 404 ? "missing" : "http");
    return r;
  }

  private async children(parent: string, name: string | null, folders: boolean): Promise<DriveFile[]> {
    let q = `'${quote(parent)}' in parents and trashed = false and mimeType ${folders ? "=" : "!="} '${FOLDER}'`;
    if (name != null) q += ` and name = '${quote(name)}'`;
    const out: DriveFile[] = [];
    let page: string | undefined;
    do {
      const p = new URLSearchParams({ q, fields: "nextPageToken,files(id,name)", pageSize: "1000", spaces: "drive", orderBy: "createdTime" });
      if (page) p.set("pageToken", page);
      const v = (await (await this.call(`${API}/files?${p}`, "list")).json()) as { files?: DriveFile[]; nextPageToken?: string };
      out.push(...(v.files ?? []));
      page = v.nextPageToken;
    } while (page);
    return out;
  }

  private async folder(parent: string, name: string): Promise<string> {
    const have = await this.children(parent, name, true);
    if (have[0]) return have[0].id;
    const r = await this.call(`${API}/files?fields=id`, "create folder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, mimeType: FOLDER, parents: [parent] }),
    });
    return ((await r.json()) as DriveFile).id;
  }

  private async upload(parent: string, fileId: string | null, name: string, mime: string, data: Uint8Array): Promise<string> {
    const start = await this.call(`${UPLOAD}/files${fileId ? `/${fileId}` : ""}?uploadType=resumable`, "start upload", {
      method: fileId ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json", "X-Upload-Content-Type": mime },
      body: JSON.stringify(fileId ? {} : { name, parents: [parent] }),
    });
    const session = start.headers.get("location");
    if (!session) throw new DriveError("Drive gave no upload address", "http");
    const r = await this.call(session, "upload", { method: "PUT", headers: { "Content-Type": mime }, body: data as Uint8Array<ArrayBuffer> });
    return ((await r.json()) as DriveFile).id;
  }

  private async checksum(id: string): Promise<string | null> {
    try {
      const v = (await (await this.call(`${API}/files/${id}?fields=md5Checksum,trashed`, "file details")).json()) as { md5Checksum?: string; trashed?: boolean };
      return v.trashed ? null : (v.md5Checksum ?? null);
    } catch (e) {
      if (e instanceof DriveError && e.code === "missing") return null;
      throw e;
    }
  }

  private async download(id: string): Promise<Uint8Array> {
    return new Uint8Array(await (await this.call(`${API}/files/${id}?alt=media`, "download")).arrayBuffer());
  }

  /** Projects on Drive: folder id and name. */
  async list(): Promise<DriveFile[]> {
    return this.children(await this.folder("root", ROOT_FOLDER), null, true);
  }

  /**
   * Uploads a project: media once, project.json in place (Drive keeps the older versions).
   * Stops with "changed" when Drive's copy isn't the one this browser last had, unless `replace`.
   */
  async push(json: string, link: DriveLink | null, readMedia: (name: string) => Promise<Uint8Array>, opts: { replace?: boolean; progress?: (done: number, total: number) => void } = {}): Promise<{ link: DriveLink; uploaded: number; already: number }> {
    const project = JSON.parse(json) as Project;
    let folder = link?.folder;
    let file: string | null = null;
    if (folder && link) {
      const now = await this.checksum(link.file);
      if (now != null && now !== link.sum && !opts.replace) throw new DriveError("changed on Drive", "changed");
      if (now != null) file = link.file;
      else if (!(await this.exists(folder))) folder = undefined; // deleted there: start again
    }
    if (!folder) {
      folder = await this.folder(await this.folder("root", ROOT_FOLDER), project.name);
      file = (await this.children(folder, PROJECT_FILE, false))[0]?.id ?? null;
      // Another project of the same name is already there (or this one, from another computer).
      if (file && !opts.replace) throw new DriveError("changed on Drive", "changed");
    }
    const mediaFolder = await this.folder(folder, MEDIA_DIR);
    const there = new Set((await this.children(mediaFolder, null, false)).map((f) => f.name));
    const media = mediaOf(project);
    const missing = media.filter((m) => !there.has(m));
    let done = 0;
    opts.progress?.(done, missing.length);
    for (const m of missing) {
      await this.upload(mediaFolder, null, m, m.endsWith(".wav") ? "audio/wav" : "application/json", await readMedia(m));
      opts.progress?.(++done, missing.length);
    }
    const id = await this.upload(folder, file, PROJECT_FILE, "application/json", new TextEncoder().encode(json));
    return { link: { folder, file: id, sum: await this.checksum(id) }, uploaded: missing.length, already: media.length - missing.length };
  }

  private async exists(id: string): Promise<boolean> {
    try {
      const v = (await (await this.call(`${API}/files/${id}?fields=trashed`, "folder details")).json()) as { trashed?: boolean };
      return !v.trashed;
    } catch (e) {
      if (e instanceof DriveError && e.code === "missing") return false;
      throw e;
    }
  }

  /** Fetches a project's text and hands over each media file the browser doesn't have yet. */
  async pull(folder: string, has: (name: string) => Promise<boolean>, save: (name: string, bytes: Uint8Array) => Promise<void>, progress: (done: number, total: number) => void = () => {}): Promise<{ json: string; link: DriveLink; downloaded: number }> {
    const file = (await this.children(folder, PROJECT_FILE, false))[0];
    if (!file) throw new DriveError("no project.json in that folder", "missing");
    const sum = await this.checksum(file.id);
    const json = new TextDecoder().decode(await this.download(file.id));
    const project = JSON.parse(json) as Project;
    const mediaFolder = await this.folder(folder, MEDIA_DIR);
    const there = new Map((await this.children(mediaFolder, null, false)).map((f) => [f.name, f.id]));
    const missing: string[] = [];
    for (const m of mediaOf(project)) if (!(await has(m))) missing.push(m);
    let done = 0;
    progress(done, missing.length);
    for (const m of missing) {
      const id = there.get(m);
      if (!id) throw new DriveError(`${m} is missing on Drive`, "missing");
      await save(m, await this.download(id));
      progress(++done, missing.length);
    }
    return { json, link: { folder, file: file.id, sum }, downloaded: missing.length };
  }
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number | string;
  error?: string;
}
interface Gsi {
  accounts: {
    oauth2: {
      initTokenClient(o: { client_id: string; scope: string; callback: (r: TokenResponse) => void; error_callback?: (e: { type?: string; message?: string }) => void }): { requestAccessToken(o?: { prompt?: string }): void };
      revoke(token: string, done?: () => void): void;
    };
  };
}

let gsi: Promise<Gsi> | null = null;
function loadGsi(): Promise<Gsi> {
  gsi ??= new Promise<Gsi>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = GSI;
    s.async = true;
    s.onload = () => resolve((window as unknown as { google: Gsi }).google);
    s.onerror = () => reject(new DriveError("Google's sign-in couldn't be loaded", "http"));
    document.head.appendChild(s);
  }).catch((e) => {
    gsi = null;
    throw e;
  });
  return gsi;
}

/** Google's sign-in popup and the token it gives. */
export class GoogleSignIn {
  private token: string | null = null;
  private until = 0;

  constructor(
    private readonly clientId: string,
    private readonly now: () => number = Date.now,
  ) {}

  get signedIn(): boolean {
    return this.token != null && this.now() < this.until;
  }

  /** Must start from a click (it opens a popup). */
  async signIn(): Promise<void> {
    const g = await loadGsi();
    await new Promise<void>((resolve, reject) => {
      g.accounts.oauth2
        .initTokenClient({
          client_id: this.clientId,
          scope: DRIVE_SCOPE,
          callback: (r) => {
            if (!r.access_token) return reject(new DriveError(r.error ?? "sign-in failed", "signed_out"));
            this.token = r.access_token;
            this.until = this.now() + (Number(r.expires_in) || 3600) * 1000 - 60_000;
            resolve();
          },
          error_callback: (e) => reject(new DriveError(e.message ?? e.type ?? "sign-in was cancelled", "signed_out")),
        })
        .requestAccessToken({ prompt: "" });
    });
  }

  readonly get: TokenSource = async () => {
    if (!this.signedIn) throw new DriveError("not signed in to Google Drive", "signed_out");
    return this.token!;
  };

  signOut() {
    const t = this.token;
    this.forget();
    if (t) void loadGsi().then((g) => g.accounts.oauth2.revoke(t), () => {});
  }

  forget() {
    this.token = null;
    this.until = 0;
  }
}
