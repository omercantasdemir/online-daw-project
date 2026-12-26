// A song's stems handed over by the page that opened this one ("Open in the DAW" on a stem splitter
// on the home network). The two pages talk with postMessage, so a plain http page works too:
//
//   DAW    → page  {type: "daw.stems.ready"}                            repeated until it answers
//   page   → DAW   {type: "daw.stems.song", name, bpm?, beat?, count}   beat = first beat, in seconds
//   page   → DAW   {type: "daw.stems.stem", name, data: ArrayBuffer}    one at a time
//   DAW    → page  {type: "daw.stems.got"}                              after each: send the next
//   either → other {type: "daw.stems.fail", text?}

export interface StemsSong {
  name: string;
  bpm: number | null;
  /** The first beat, in seconds from the start of the stems. */
  beat: number | null;
  count: number;
}

export type StemsErrorCode = "no_opener" | "no_answer" | "stopped";

export class StemsError extends Error {
  constructor(
    readonly code: StemsErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = "StemsError";
  }
}

interface Opener {
  postMessage(message: unknown, targetOrigin: string): void;
}
interface Win {
  opener: Opener | null;
  addEventListener(type: "message", fn: (e: MessageEvent) => void): void;
  removeEventListener(type: "message", fn: (e: MessageEvent) => void): void;
}

/** Only pages on the home network (or this computer, or a tailnet) may hand songs over. */
export function isHomeOrigin(origin: string): boolean {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const h = u.hostname;
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b < 32) || (a === 100 && b >= 64 && b < 128);
  }
  return /^[a-z0-9-]+$/i.test(h) || /\.(local|localhost|ts\.net)$/i.test(h);
}

/** Where on the timeline the stems start, so that the song's beats fall on the grid. */
export function gridStart(bpm: number | null, beat: number | null, sampleRate: number): number {
  if (!bpm || beat == null) return 0;
  const perBeat = (sampleRate * 60) / bpm;
  const into = (beat * sampleRate) % perBeat;
  return into < 1 ? 0 : Math.round(perBeat - into);
}

const within = (v: unknown, lo: number, hi: number): number | null => (typeof v === "number" && v >= lo && v <= hi ? v : null);

/**
 * Takes one song from the page that opened this one: `onSong` first, then `onStem` for each stem,
 * in order. A rejection of either is reported to the other page too.
 */
export async function receiveStems(
  win: Win,
  onSong: (s: StemsSong) => Promise<void>,
  onStem: (file: File, n: number) => Promise<void>,
  waitMs = { first: 30_000, next: 120_000 },
): Promise<StemsSong> {
  const opener = win.opener;
  if (!opener) throw new StemsError("no_opener");
  const inbox: Record<string, unknown>[] = [];
  let origin: string | null = null;
  let wake: (() => void) | null = null;
  const onMessage = (e: MessageEvent) => {
    if ((e.source as unknown) !== opener || !isHomeOrigin(e.origin) || (origin && e.origin !== origin)) return;
    const d = e.data as Record<string, unknown> | null;
    if (!d || typeof d.type !== "string" || !d.type.startsWith("daw.stems.")) return;
    origin = e.origin;
    inbox.push(d);
    wake?.();
  };
  const next = async (type: string, ms: number): Promise<Record<string, unknown>> => {
    const until = Date.now() + ms;
    for (;;) {
      const d = inbox.shift();
      if (d?.type === "daw.stems.fail") throw new StemsError("stopped", typeof d.text === "string" ? d.text : undefined);
      if (d?.type === type) return d;
      if (d) continue;
      const left = until - Date.now();
      if (left <= 0) throw new StemsError("no_answer");
      await new Promise<void>((r) => {
        const t = setTimeout(r, left);
        wake = () => {
          clearTimeout(t);
          r();
        };
      });
      wake = null;
    }
  };
  win.addEventListener("message", onMessage);
  // Nothing in it is private, and the opener's address isn't known yet.
  const hello = () => opener.postMessage({ type: "daw.stems.ready" }, "*");
  const knock = setInterval(hello, 500);
  try {
    hello();
    const d = await next("daw.stems.song", waitMs.first);
    clearInterval(knock);
    const song: StemsSong = {
      name: (typeof d.name === "string" && d.name.trim().slice(0, 120)) || "Song",
      bpm: within(d.bpm, 20, 400),
      beat: within(d.beat, 0, 60),
      count: Math.round(within(d.count, 1, 32) ?? 1),
    };
    await onSong(song);
    for (let n = 1; n <= song.count; n++) {
      const s = await next("daw.stems.stem", waitMs.next);
      if (!(s.data instanceof ArrayBuffer)) throw new StemsError("stopped", "not an audio file");
      await onStem(new File([s.data], typeof s.name === "string" && s.name ? s.name : `${n}`), n);
      opener.postMessage({ type: "daw.stems.got" }, origin!);
    }
    return song;
  } catch (e) {
    if (origin) opener.postMessage({ type: "daw.stems.fail", text: e instanceof Error ? e.message : String(e) }, origin);
    throw e;
  } finally {
    clearInterval(knock);
    win.removeEventListener("message", onMessage);
  }
}
