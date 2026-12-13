import { create } from "zustand";
import { type Conn, EngineError, WsConn } from "@/engine/conn";
import { MockEngine } from "@/engine/mock";
import type { DriveProject, DriveStatus, EngineEvent, Meters, Peaks, Project, Status } from "@/engine/protocol";
import { MeterBallistics, type Snap } from "@/lib/audio-math";
import { PeaksCache } from "@/lib/peaks-cache";
import type { View } from "@/timeline/geometry";
import { LANG_KEY, type Lang, S, applyLang, initialLang } from "@/strings";

export type ConnState = "idle" | "connecting" | "pairing" | "ready" | "offline";
export type Panel = "mixer" | "fx" | "drums" | "clip" | "setup";

export interface Notice {
  id: number;
  level: "info" | "warn" | "error";
  text: string;
}

export const DEFAULT_URL = "ws://127.0.0.1:47800/ws";
const TOKEN_KEY = "daw.engine.token";

const emptyStatus: Status = {
  position: 0,
  playing: false,
  recording: false,
  can_undo: false,
  can_redo: false,
  input_xruns: 0,
  record_dropped: 0,
  audio: null,
  project_path: null,
};

export interface MeterLevels {
  master: [MeterBallistics, MeterBallistics];
  tracks: MeterBallistics[];
  inputs: MeterBallistics[];
}

export interface DawState {
  conn: Conn | null;
  connState: ConnState;
  url: string;
  lastError: string | null;
  project: Project | null;
  rev: number;
  path: string | null;
  status: Status;
  meters: MeterLevels;
  meterTick: number;
  notices: Notice[];
  view: View;
  snap: Snap;
  selectedClip: number | null;
  selectedTrack: number | null;
  panel: Panel;
  peaks: PeaksCache | null;
  peaksTick: number;
  drive: DriveStatus | null;
  driveProjects: DriveProject[] | null;
  lang: Lang;

  connect(kind: "engine" | "mock", url?: string): Promise<void>;
  pair(code: string): Promise<void>;
  disconnect(): void;
  run<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T | undefined>;
  notify(level: Notice["level"], text: string): void;
  dismiss(id: number): void;
  setView(v: Partial<View>): void;
  setSnap(s: Snap): void;
  select(clip: number | null, track?: number | null): void;
  setPanel(p: Panel): void;
  /** Reads the saved / browser language (after the first render, so hydration matches). */
  initLang(): void;
  setLang(l: Lang): void;
}

let noticeId = 1;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = 1000;
let lastMeters = 0;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function newMeters(): MeterLevels {
  return { master: [new MeterBallistics(), new MeterBallistics()], tracks: [], inputs: [] };
}

export const useDaw = create<DawState>((set, get) => {
  const onEvent = (e: EngineEvent) => {
    switch (e.event) {
      case "project": {
        const sel = get().selectedClip;
        const exists = sel == null || e.project.tracks.some((t) => t.clips.some((c) => c.id === sel) || t.drums.some((d) => d.id === sel));
        const trackSel = get().selectedTrack;
        set({
          project: e.project,
          rev: e.rev,
          path: e.path,
          selectedClip: exists ? sel : null,
          selectedTrack: trackSel != null && e.project.tracks.some((t) => t.id === trackSel) ? trackSel : (e.project.tracks[0]?.id ?? null),
        });
        break;
      }
      case "status": {
        const { event: _e, ...st } = e;
        set({ status: st });
        break;
      }
      case "meters": {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        const dt = lastMeters ? Math.min(0.5, (now - lastMeters) / 1000) : 0.05;
        lastMeters = now;
        const m = get().meters;
        const feed = (arr: MeterBallistics[], vals: number[]) => {
          while (arr.length < vals.length) arr.push(new MeterBallistics());
          vals.forEach((v, i) => arr[i].update(v, dt));
        };
        const mm = e as Meters;
        m.master[0].update(mm.master[0], dt);
        m.master[1].update(mm.master[1], dt);
        feed(m.tracks, mm.tracks);
        feed(m.inputs, mm.inputs);
        set({ meterTick: get().meterTick + 1 });
        break;
      }
      case "notice":
        get().notify(e.level, e.text);
        break;
      case "drive":
        set({ drive: e.status });
        if (!e.ok) break; // the engine also sends the error as a notice
        if (e.op === "login") get().notify("info", S.driveSignedIn);
        if (e.op === "list" && e.result) set({ driveProjects: e.result });
        if (e.op === "push" && e.result) get().notify("info", S.drivePushed(e.result.uploaded, e.result.already_there));
        if (e.op === "pull" && e.result) {
          get().notify("info", S.drivePulled(e.result.path, e.result.downloaded));
          void get().run("project.open", { path: e.result.path });
        }
        break;
    }
  };

  const attach = (conn: Conn) => {
    conn.onEvent(onEvent);
    const peaks = new PeaksCache(
      (media, fpp) => conn.request<Peaks>("media.peaks", { media, frames_per_peak: fpp }),
      64 * 1024 * 1024,
      () => set({ peaksTick: get().peaksTick + 1 }),
    );
    set({ conn, peaks });
    conn.onClose(() => {
      if (get().conn !== conn) return;
      const wasReady = get().connState === "ready";
      set({ connState: "offline", conn: null });
      if (wasReady && conn.kind === "engine") scheduleReconnect();
    });
  };

  const scheduleReconnect = () => {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      if (get().connState === "ready") return;
      await get().connect("engine");
      if (get().connState !== "ready") {
        reconnectDelay = Math.min(30000, reconnectDelay * 2);
        scheduleReconnect();
      }
    }, reconnectDelay);
  };

  return {
    conn: null,
    connState: "idle",
    url: DEFAULT_URL,
    lastError: null,
    project: null,
    rev: 0,
    path: null,
    status: emptyStatus,
    meters: newMeters(),
    meterTick: 0,
    notices: [],
    view: { start: 0, fpp: 400, trackHeight: 84 },
    snap: "beat",
    selectedClip: null,
    selectedTrack: null,
    panel: "mixer",
    peaks: null,
    peaksTick: 0,
    drive: null,
    driveProjects: null,
    lang: "en",

    async connect(kind, url) {
      get().conn?.close();
      set({ connState: "connecting", lastError: null, meters: newMeters(), project: null, conn: null, drive: null, driveProjects: null });
      if (kind === "mock") {
        const m = new MockEngine();
        attach(m);
        await m.request("hello", { token: "mock" });
        set({ connState: "ready" });
        return;
      }
      const target = url ?? get().url;
      set({ url: target });
      try {
        const c = await WsConn.open(target);
        attach(c);
        const token = storage()?.getItem(TOKEN_KEY);
        if (!token) {
          set({ connState: "pairing" });
          return;
        }
        try {
          await c.request("hello", { token, client: "web" });
          reconnectDelay = 1000;
          set({ connState: "ready" });
        } catch {
          storage()?.removeItem(TOKEN_KEY);
          set({ connState: "pairing" });
        }
      } catch (e) {
        set({ connState: "offline", lastError: e instanceof Error ? e.message : String(e) });
      }
    },

    async pair(code) {
      const c = get().conn;
      if (!c) return;
      try {
        const r = await c.request<{ token: string }>("hello", { code: code.trim(), client: "web" });
        storage()?.setItem(TOKEN_KEY, r.token);
        set({ connState: "ready", lastError: null });
      } catch (e) {
        set({ lastError: e instanceof Error ? e.message : String(e) });
      }
    },

    disconnect() {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      const c = get().conn;
      set({ conn: null, connState: "idle", project: null, status: emptyStatus, drive: null, driveProjects: null });
      c?.close();
    },

    async run<T>(cmd: string, args: Record<string, unknown> = {}) {
      const c = get().conn;
      if (!c) {
        get().notify("warn", S.notConnected);
        return undefined;
      }
      try {
        return await c.request<T>(cmd, args);
      } catch (e) {
        get().notify("error", e instanceof EngineError || e instanceof Error ? e.message : String(e));
        return undefined;
      }
    },

    notify(level, text) {
      const n = { id: noticeId++, level, text };
      set({ notices: [...get().notices.slice(-4), n] });
      setTimeout(() => get().dismiss(n.id), level === "error" ? 8000 : 4000);
    },
    dismiss(id) {
      set({ notices: get().notices.filter((n) => n.id !== id) });
    },
    setView(v) {
      set({ view: { ...get().view, ...v } });
    },
    setSnap(snap) {
      set({ snap });
    },
    select(clip, track) {
      set({ selectedClip: clip, ...(track !== undefined ? { selectedTrack: track } : {}) });
    },
    setPanel(panel) {
      set({ panel });
    },
    initLang() {
      const l = initialLang(storage()?.getItem(LANG_KEY) ?? null, typeof navigator === "undefined" ? undefined : navigator.language);
      applyLang(l);
      set({ lang: l });
    },
    setLang(lang) {
      applyLang(lang);
      storage()?.setItem(LANG_KEY, lang);
      set({ lang });
    },
  };
});
