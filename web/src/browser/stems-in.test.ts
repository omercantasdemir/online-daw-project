import { describe, expect, it } from "vitest";
import { type StemsSong, gridStart, isHomeOrigin, receiveStems } from "./stems-in";

const HOME = "http://192.168.1.150";

/** This page's window and the page that opened it: `answer` gets what the DAW posts. */
function pages(answer: (m: { type: string }, say: (d: unknown, origin?: string, source?: unknown) => void) => void) {
  let fn: ((e: MessageEvent) => void) | null = null;
  const opener = { postMessage: (m: unknown) => queueMicrotask(() => answer(m as { type: string }, say)) };
  const say = (data: unknown, origin = HOME, source: unknown = opener) => fn?.({ data, origin, source } as MessageEvent);
  return {
    opener,
    addEventListener: (_: "message", f: (e: MessageEvent) => void) => void (fn = f),
    removeEventListener: () => void (fn = null),
    get listening() {
      return fn != null;
    },
  };
}

const stem = (name: string) => ({ type: "daw.stems.stem", name, data: new Uint8Array([1, 2, 3]).buffer });

describe("isHomeOrigin", () => {
  it("takes the home network, this computer and a tailnet, nothing else", () => {
    for (const o of [HOME, "http://192.168.1.150:8090", "http://beast", "https://beast.tail1234.ts.net", "http://100.84.0.1", "http://localhost:8765", "http://10.0.0.2", "http://172.20.0.2", "http://beast.local"]) expect(isHomeOrigin(o), o).toBe(true);
    for (const o of ["https://example.com", "https://ts.net.example.com", "http://8.8.8.8", "http://172.40.0.2", "http://100.20.0.1", "null", "file://", ""]) expect(isHomeOrigin(o), o).toBe(false);
  });
});

describe("gridStart", () => {
  it("puts the first beat on a grid line", () => {
    const perBeat = 24_000; // 120 bpm at 48 kHz
    for (const beat of [0, 0.1, 0.49, 0.5, 1.3]) {
      const at = (gridStart(120, beat, 48_000) + beat * 48_000) % perBeat;
      expect(Math.min(at, perBeat - at)).toBeLessThan(1);
    }
    expect(gridStart(null, 0.3, 48_000)).toBe(0);
    expect(gridStart(120, null, 48_000)).toBe(0);
  });
});

describe("receiveStems", () => {
  it("takes the song, then each stem after the one before it was dealt with", async () => {
    const left = ["Drums.mp3", "Bass.mp3"];
    let asked = 0;
    const win = pages((m, say) => {
      if (m.type === "daw.stems.ready" && asked++ === 0) {
        say({ type: "daw.stems.song", name: "Evil", count: 1 }, "https://example.com");
        say({ type: "daw.stems.song", name: "Other tab", count: 1 }, HOME, {});
        say({ type: "daw.stems.song", name: " Song ", bpm: 128, beat: 0.4, count: 2 });
        say(stem(left.shift()!));
      } else if (m.type === "daw.stems.got" && left.length) say(stem(left.shift()!));
    });
    const seen: unknown[] = [];
    const song = await receiveStems(
      win,
      async (s: StemsSong) => void seen.push(s),
      async (f, n) => void seen.push([f.name, f.size, n, left.length]),
    );
    expect(song).toEqual({ name: "Song", bpm: 128, beat: 0.4, count: 2 });
    expect(seen).toEqual([song, ["Drums.mp3", 3, 1, 1], ["Bass.mp3", 3, 2, 0]]);
    expect(win.listening).toBe(false);
  });

  it("says so when nobody is there, nobody answers, or the other page gives up", async () => {
    const no = async () => {};
    await expect(receiveStems({ ...pages(() => {}), opener: null }, no, no)).rejects.toMatchObject({ code: "no_opener" });
    await expect(receiveStems(pages(() => {}), no, no, { first: 20, next: 20 })).rejects.toMatchObject({ code: "no_answer" });
    const win = pages((m, say) => m.type === "daw.stems.ready" && say({ type: "daw.stems.fail", text: "beast is off" }));
    await expect(receiveStems(win, no, no)).rejects.toMatchObject({ code: "stopped", message: "beast is off" });
  });

  it("tells the other page when the song can't be opened", async () => {
    const told: unknown[] = [];
    const win = pages((m, say) => {
      told.push(m);
      if (m.type === "daw.stems.ready") say({ type: "daw.stems.song", name: "x", bpm: 9999, count: 1 });
    });
    await expect(receiveStems(win, async () => Promise.reject(new Error("no room")), async () => {})).rejects.toThrow("no room");
    await Promise.resolve();
    expect(told.at(-1)).toEqual({ type: "daw.stems.fail", text: "no room" });
  });
});
