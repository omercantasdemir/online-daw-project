import { create } from "zustand";
import { type Conn, EngineError, WsConn } from "@/engine/conn";
import { BrowserEngine } from "@/engine/browser";
import { MockEngine } from "@/engine/mock";
import { sendToEngine, takeFromEngine } from "@/engine/transfer";
import { Links } from "@/browser/links";
import { OpfsStore } from "@/browser/storage";
import { StemsError, gridStart, receiveStems } from "@/browser/stems-in";
import { type DriveProject, type DriveStatus, type EngineEvent, type Meters, type Peaks, type Project, type Status, framesPerBar } from "@/engine/protocol";
import { MeterBallistics, type Snap } from "@/lib/audio-math";
import { PeaksCache } from "@/lib/peaks-cache";
import { MIN_ENGINE, isOlder } from "@/lib/version";
import type { View } from "@/timeline/geometry";
import { LINE_MODES, type LineMode } from "@/timeline/lines";
import { LANG_KEY, type Lang, S, applyLang, initialLang } from "@/strings";

export type ConnState = "idle" | "connecting" | "pairing" | "ready" | "offline";
export type Panel = "mixer" | "fx" | "drums" | "clip" | "setup";

export interface Notice {
  id: number;
  level: "info" | "warn" | "error";
  text: string;
}

/** The newest engine for every system. */
export const ENGINE_DOWNLOAD = "https://github.com/omercantasdemir/online-daw-project/releases/latest";
export const DEFAULT_URL = "ws://127.0.0.1:47800/ws";
const TOKEN_KEY = "daw.engine.token";
/** Where the work was done last: "browser" or "engine". */
const MODE_KEY = "daw.mode";
const COUNT_KEY = "daw.countin";
const EDGES_KEY = "daw.edges";

/** What the machine's sides are made of. */
export const EDGES = ["wood", "dark", "none"] as const;
export type Edges = (typeof EDGES)[number];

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
  /** Bars of click before recording (0–2). */
  countIn: number;
  /** The automation line shown over the tracks. */
  lineMode: LineMode;
  edges: Edges;
  tunerOpen: boolean;
  /** What the tuner heard last. */
  heard: { hz: number | null; clarity: number; level: number } | null;
  /** Where the running recording started. */
  recordFrom: number | null;

  /** Drive's copy was saved from somewhere else: the user picks which one goes on. */
  driveChanged: boolean;
  /** A browser project on its way to the engine: sent as soon as the engine is connected. */
  moving: string | null;
  /** What a transfer is doing right now, shown over the page. */
  busyText: string | null;
  /** Something that needs the installed engine was pressed in the browser. */
  needEngine: boolean;

  /** `target`: the engine's address, or the browser project to open. `fresh`: name of a new browser project instead. */
  connect(kind: "engine" | "mock" | "browser", target?: string, fresh?: string): Promise<void>;
  /** Takes a song's stems from the page that opened this one into a new browser project, a track each. */
  openStems(): Promise<void>;
  /** The mode used last, or null on a first visit. */
  lastMode(): "browser" | "engine" | null;
  /** Takes the open browser project to the engine on this computer. */
  continueInEngine(): Promise<void>;
  /** Takes the engine's open project into the browser. */
  continueInBrowser(): Promise<void>;
  setNeedEngine(on: boolean): void;
  pair(code: string): Promise<void>;
  disconnect(): void;
  run<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T | undefined>;
  onAudioFiles(files: File[], trackId: number | null, startFrame: number): Promise<void>;
  notify(level: Notice["level"], text: string): void;
  dismiss(id: number): void;
  setView(v: Partial<View>): void;
  setSnap(s: Snap): void;
  select(clip: number | null, track?: number | null): void;
  setPanel(p: Panel): void;
  setCountIn(bars: number): void;
  setEdges(e: Edges): void;
  /** Adds an audio track, or a drum track with a pattern at the playhead. */
  addTrack(drums: boolean): Promise<void>;
  setLineMode(m?: LineMode): void;
  setTuner(open: boolean): void;
  /** ●: starts recording (with the count-in), stops it, or offers the engine in the browser. */
  record(): void;
  /** Space: play or stop (also stops a count-in). */
  playStop(): void;
  /** Reads the saved / browser language (after the first render, so hydration matches). */
  initLang(): void;
  setLang(l: Lang): void;
}

let noticeId = 1;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = 1000;
let lastMeters = 0;
/** Goes up with every connect: an older one that finishes late steps aside. */
let connectTurn = 0;
let takingStems = false;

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
        const was = get().status.recording;
        set({ status: st, recordFrom: st.recording ? (was ? get().recordFrom : st.position) : null });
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
      case "tuner":
        set({ heard: { hz: e.hz, clarity: e.clarity, level: e.level } });
        break;
      case "notice":
        get().notify(e.level, e.text);
        break;
      case "drive":
        set({ drive: e.status });
        if (!e.ok) {
          if (e.op === "push" && e.error?.startsWith("changed on Drive")) set({ driveChanged: true });
          break; // the engine also sends the error as a notice
        }
        if (e.op === "push" || e.op === "pull") set({ driveChanged: false });
        if (e.op === "login") get().notify("info", S.driveSignedIn);
        if (e.op === "list" && e.result) set({ driveProjects: e.result });
        if (e.op === "push" && e.result && !e.result.quiet) get().notify("info", S.drivePushed(e.result.uploaded, e.result.already_there));
        if (e.op === "pull" && e.result) {
          if (e.result.opened) get().notify("info", S.drivePulledHere(e.result.downloaded));
          else {
            get().notify("info", S.drivePulled(e.result.path, e.result.downloaded));
            void get().run("project.open", { path: e.result.path });
          }
        }
        break;
      case "drive_status":
        set({ drive: e.status });
        break;
    }
  };

  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

  /** An older engine would drop what it doesn't know from a project. */
  let oldEngine = false;
  const checkVersion = (hello: { engine_version?: string } | undefined) => {
    oldEngine = isOlder(hello?.engine_version ?? "", MIN_ENGINE);
    if (oldEngine) get().notify("warn", S.engineTooOld);
  };

  /** Once the engine is connected: hands over the browser project waiting for it, if any. */
  const deliver = async () => {
    const id = get().moving;
    const conn = get().conn;
    if (!id || !conn || conn.kind !== "engine") return;
    if (oldEngine) {
      set({ moving: null });
      return;
    }
    set({ busyText: S.movingToEngine });
    try {
      const r = await sendToEngine(conn, await OpfsStore.open(), new Links(storage()), id, (n, of) => set({ busyText: of > 0 ? `${S.movingToEngine} ${n}/${of}` : S.movingToEngine }));
      get().notify("info", S.nowInEngine(r.path));
      if (r.keptBoth) get().notify("warn", S.keptBoth);
    } catch (e) {
      const m = message(e);
      get().notify("error", /unknown command/.test(m) ? S.engineTooOld : m);
    } finally {
      set({ moving: null, busyText: null });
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
    view: { start: 0, fpp: 400, trackHeight: 76 },
    snap: "beat",
    selectedClip: null,
    selectedTrack: null,
    panel: "mixer",
    peaks: null,
    peaksTick: 0,
    drive: null,
    driveProjects: null,
    lang: "en",
    countIn: 1,
    edges: "wood",
    lineMode: "off",
    tunerOpen: false,
    heard: null,
    recordFrom: null,
    driveChanged: false,
    moving: null,
    busyText: null,
    needEngine: false,

    async connect(kind, url, fresh) {
      const turn = ++connectTurn;
      const old = get().conn;
      if (kind !== "engine" && reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      set({ connState: "connecting", lastError: null, meters: newMeters(), project: null, status: emptyStatus, conn: null, drive: null, driveProjects: null, driveChanged: false, needEngine: false, tunerOpen: false, recordFrom: null });
      old?.close();
      if (kind === "browser") {
        set({ moving: null });
        try {
          const b = await BrowserEngine.open();
          if (turn !== connectTurn) {
            b.close();
            return;
          }
          attach(b);
          await b.start(url, fresh);
          if (get().conn !== b) return;
          storage()?.setItem(MODE_KEY, "browser");
          set({ connState: "ready" });
        } catch (e) {
          if (turn !== connectTurn) return;
          get().conn?.close();
          set({ connState: "offline", conn: null, lastError: S.browserFailed(message(e)) });
        }
        return;
      }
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
        if (turn !== connectTurn) {
          c.close();
          return;
        }
        attach(c);
        const token = storage()?.getItem(TOKEN_KEY);
        if (!token) {
          set({ connState: "pairing" });
          return;
        }
        try {
          checkVersion(await c.request("hello", { token, client: "web" }));
        } catch {
          storage()?.removeItem(TOKEN_KEY);
          set({ connState: "pairing" });
          return;
        }
        reconnectDelay = 1000;
        storage()?.setItem(MODE_KEY, "engine");
        set({ connState: "ready" });
        await deliver();
      } catch (e) {
        if (turn !== connectTurn) return;
        set({ connState: "offline", lastError: message(e) });
      }
    },

    async openStems() {
      if (takingStems) return;
      takingStems = true;
      set({ busyText: S.stemsWaiting });
      try {
        let start = 0;
        let of = 0;
        const song = await receiveStems(
          window,
          async (s) => {
            of = s.count;
            set({ busyText: S.stemsComing(s.name, 0, of) });
            await get().connect("browser", undefined, s.name);
            const c = get().conn;
            if (!c || get().connState !== "ready") throw new Error(get().lastError ?? S.notConnected);
            if (s.bpm) await c.request("project.set", { tempo_bpm: s.bpm });
            start = gridStart(s.bpm, s.beat, get().project!.sample_rate);
          },
          async (file, n) => {
            const c = get().conn;
            if (!c?.onAudioFiles) throw new Error(S.notConnected);
            await c.onAudioFiles([file], null, start);
            set({ busyText: S.stemsComing(get().project?.name ?? "", n, of) });
          },
        );
        get().notify("info", S.stemsHere(song.count));
      } catch (e) {
        const code = e instanceof StemsError ? e.code : null;
        get().notify("error", code === "no_opener" || code === "no_answer" ? S.stemsNoPage : S.stemsFailed(message(e)));
        const mode = get().lastMode();
        if (get().connState === "idle" && mode) await get().connect(mode);
      } finally {
        takingStems = false;
        set({ busyText: null });
      }
    },

    lastMode() {
      const m = storage()?.getItem(MODE_KEY);
      if (m === "browser" || m === "engine") return m;
      return storage()?.getItem(TOKEN_KEY) ? "engine" : null; // paired before modes existed
    },

    async continueInEngine() {
      const c = get().conn;
      if (!(c instanceof BrowserEngine) || !c.projectId) return;
      const id = c.projectId;
      set({ needEngine: false });
      try {
        await c.flush();
      } catch (e) {
        get().notify("error", S.saveFailed(message(e)));
        return;
      }
      set({ moving: id });
      await get().connect("engine");
    },

    async continueInBrowser() {
      const c = get().conn;
      if (!c || c.kind !== "engine" || !get().project) return;
      set({ busyText: S.movingToBrowser });
      try {
        const r = await takeFromEngine(c, await OpfsStore.open(), new Links(storage()), (n, of) => set({ busyText: of > 0 ? `${S.movingToBrowser} ${n}/${of}` : S.movingToBrowser }));
        await get().connect("browser", r.id);
        if (r.keptBoth) get().notify("warn", S.keptBoth);
      } catch (e) {
        const m = message(e);
        get().notify("error", /unknown command/.test(m) ? S.engineTooOld : m);
      } finally {
        set({ busyText: null });
      }
    },

    setNeedEngine(needEngine) {
      set({ needEngine });
    },

    async pair(code) {
      const c = get().conn;
      if (!c) return;
      try {
        const r = await c.request<{ token: string; engine_version?: string }>("hello", { code: code.trim(), client: "web" });
        checkVersion(r);
        storage()?.setItem(TOKEN_KEY, r.token);
        storage()?.setItem(MODE_KEY, "engine");
        set({ connState: "ready", lastError: null });
        await deliver();
      } catch (e) {
        set({ lastError: e instanceof Error ? e.message : String(e) });
      }
    },

    disconnect() {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      const c = get().conn;
      connectTurn++;
      set({ conn: null, connState: "idle", project: null, status: emptyStatus, drive: null, driveProjects: null, moving: null, needEngine: false });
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

    async onAudioFiles(files, trackId, startFrame) {
      if (files.length === 0) return;
      const c = get().conn;
      if (!c) {
        get().notify("warn", S.notConnected);
        return;
      }
      if (!c.onAudioFiles) return;
      try {
        await c.onAudioFiles(files, trackId, startFrame);
      } catch (e) {
        get().notify("error", e instanceof EngineError || e instanceof Error ? e.message : String(e));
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
    setCountIn(countIn) {
      storage()?.setItem(COUNT_KEY, String(countIn));
      set({ countIn });
    },
    setEdges(edges) {
      storage()?.setItem(EDGES_KEY, edges);
      set({ edges });
    },
    async addTrack(drums) {
      const { project, status, run, select, setPanel } = get();
      if (!project) return;
      if (!drums) {
        const r = await run<{ track_id: number }>("track.add", { name: S.trackName(project.tracks.length + 1), input: 0 });
        if (r) select(null, r.track_id);
        return;
      }
      const r = await run<{ track_id: number }>("track.add", { name: S.drumTrackName, input: null });
      if (!r) return;
      const bar = framesPerBar(project);
      const c = await run<{ clip_id: number }>("drums.add", { track_id: r.track_id, start: Math.round(Math.floor(status.position / bar) * bar), bars: 2 });
      if (c) {
        select(c.clip_id, r.track_id);
        setPanel("drums");
      }
    },
    setLineMode(m) {
      set({ lineMode: m ?? LINE_MODES[(LINE_MODES.indexOf(get().lineMode) + 1) % LINE_MODES.length] });
    },
    setTuner(tunerOpen) {
      set({ tunerOpen, heard: null });
    },
    record() {
      const { status, conn, run, countIn } = get();
      if (conn?.kind === "browser") get().setNeedEngine(true);
      else if (status.recording || status.count_in) run("transport.stop");
      else run("transport.record", { count_in: countIn });
    },
    playStop() {
      const { status, run } = get();
      run(status.playing || status.count_in ? "transport.stop" : "transport.play");
    },
    initLang() {
      const bars = Number(storage()?.getItem(COUNT_KEY) ?? 1);
      if ([0, 1, 2].includes(bars)) set({ countIn: bars });
      const edges = storage()?.getItem(EDGES_KEY) as Edges | null;
      if (edges && EDGES.includes(edges)) set({ edges });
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
