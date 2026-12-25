import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SocketLike } from "@/engine/conn";

/** A pretend engine on the other end of a fake WebSocket: pairing code 123456 gives token "tok-1". */
class FakeWs implements SocketLike {
  static all: FakeWs[] = [];
  /** Connections fail while this is set (engine not running). */
  static refuse = false;
  static tokens = new Set(["tok-1"]);
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;

  constructor(public url: string) {
    FakeWs.all.push(this);
    void Promise.resolve().then(() => {
      if (FakeWs.refuse) {
        this.readyState = 3;
        this.onerror?.({});
      } else {
        this.readyState = 1;
        this.onopen?.({});
      }
    });
  }

  send(data: string) {
    const m = JSON.parse(data) as { id: number; cmd: string; token?: string; code?: string };
    this.sent.push(m);
    let reply: Record<string, unknown>;
    if (m.cmd === "hello") {
      if (m.token != null) reply = FakeWs.tokens.has(m.token) ? { ok: true, result: { version: 1 } } : { ok: false, error: "unknown token" };
      else if (m.code === "123456") reply = { ok: true, result: { token: "tok-1" } };
      else reply = { ok: false, error: "wrong code" };
    } else {
      reply = { ok: true, result: null };
    }
    void Promise.resolve().then(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, ...reply }) }));
  }

  close() {
    this.drop();
  }

  /** The engine goes away. */
  drop() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({});
  }
}

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

const TOKEN_KEY = "daw.engine.token";
let storage: MemStorage;

/** A fresh store module for each test (it keeps reconnect timers at module level). */
async function freshStore() {
  vi.resetModules();
  const { useDaw } = await import("@/store");
  return useDaw;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  FakeWs.all = [];
  FakeWs.refuse = false;
  storage = new MemStorage();
  vi.stubGlobal("WebSocket", FakeWs);
  vi.stubGlobal("localStorage", storage);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("store: connecting and pairing", () => {
  it("connects to the demo engine without a socket", async () => {
    const useDaw = await freshStore();
    await useDaw.getState().connect("mock");
    await flush();
    const st = useDaw.getState();
    expect(st.connState).toBe("ready");
    expect(st.conn?.kind).toBe("mock");
    expect(st.project?.name).toBe("Demo");
    expect(FakeWs.all).toHaveLength(0);
    st.disconnect();
  });

  it("asks for the pairing code when no token is remembered", async () => {
    const useDaw = await freshStore();
    await useDaw.getState().connect("engine");
    expect(useDaw.getState().connState).toBe("pairing");
    expect(FakeWs.all[0].url).toBe("ws://127.0.0.1:47800/ws");
    expect(FakeWs.all[0].sent).toEqual([]);
  });

  it("stays on pairing with the engine's error after a wrong code", async () => {
    const useDaw = await freshStore();
    await useDaw.getState().connect("engine");
    await useDaw.getState().pair("000000");
    expect(useDaw.getState().connState).toBe("pairing");
    expect(useDaw.getState().lastError).toBe("wrong code");
    expect(storage.getItem(TOKEN_KEY)).toBeNull();
  });

  it("stores the token after the right code", async () => {
    const useDaw = await freshStore();
    await useDaw.getState().connect("engine");
    await useDaw.getState().pair(" 123456 ");
    expect(useDaw.getState().connState).toBe("ready");
    expect(useDaw.getState().lastError).toBeNull();
    expect(storage.getItem(TOKEN_KEY)).toBe("tok-1");
    expect(FakeWs.all[0].sent[0]).toMatchObject({ cmd: "hello", code: "123456", client: "web" });
  });

  it("skips pairing with a remembered token", async () => {
    storage.setItem(TOKEN_KEY, "tok-1");
    const useDaw = await freshStore();
    await useDaw.getState().connect("engine");
    expect(useDaw.getState().connState).toBe("ready");
    expect(FakeWs.all[0].sent[0]).toMatchObject({ cmd: "hello", token: "tok-1" });
  });

  it("falls back to pairing when the remembered token is unknown, and forgets it", async () => {
    storage.setItem(TOKEN_KEY, "old");
    const useDaw = await freshStore();
    await useDaw.getState().connect("engine");
    expect(useDaw.getState().connState).toBe("pairing");
    expect(storage.getItem(TOKEN_KEY)).toBeNull();
  });

  it("shows offline when the engine isn't running", async () => {
    FakeWs.refuse = true;
    const useDaw = await freshStore();
    await useDaw.getState().connect("engine");
    expect(useDaw.getState().connState).toBe("offline");
    expect(useDaw.getState().lastError).toBe("engine not reachable");
  });
});

describe("store: dropped connection", () => {
  it("goes offline, then retries after 1 s, 2 s, 4 s … until the engine is back", async () => {
    vi.useFakeTimers();
    storage.setItem(TOKEN_KEY, "tok-1");
    const useDaw = await freshStore();
    const ready = useDaw.getState().connect("engine");
    await vi.advanceTimersByTimeAsync(0);
    await ready;
    expect(useDaw.getState().connState).toBe("ready");

    FakeWs.refuse = true;
    FakeWs.all[0].drop();
    expect(useDaw.getState().connState).toBe("offline");
    expect(useDaw.getState().conn).toBeNull();

    await vi.advanceTimersByTimeAsync(999);
    expect(FakeWs.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWs.all).toHaveLength(2); // first retry after 1 s, refused
    expect(useDaw.getState().connState).toBe("offline");

    await vi.advanceTimersByTimeAsync(1999);
    expect(FakeWs.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWs.all).toHaveLength(3); // then after 2 s

    FakeWs.refuse = false;
    await vi.advanceTimersByTimeAsync(4000); // then after 4 s: the engine is back
    expect(FakeWs.all).toHaveLength(4);
    expect(useDaw.getState().connState).toBe("ready");

    // Back to 1 s after a good connection.
    FakeWs.refuse = true;
    FakeWs.all[3].drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWs.all).toHaveLength(5);
  });

  it("doesn't reconnect after Disconnect", async () => {
    vi.useFakeTimers();
    storage.setItem(TOKEN_KEY, "tok-1");
    const useDaw = await freshStore();
    const ready = useDaw.getState().connect("engine");
    await vi.advanceTimersByTimeAsync(0);
    await ready;
    useDaw.getState().disconnect();
    expect(useDaw.getState().connState).toBe("idle");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWs.all).toHaveLength(1);
  });
});

describe("store: language", () => {
  it("takes the saved language, else the browser's, and remembers a switch", async () => {
    vi.stubGlobal("navigator", { language: "tr-TR" });
    const useDaw = await freshStore();
    const { S } = await import("@/strings");
    useDaw.getState().initLang();
    expect(useDaw.getState().lang).toBe("tr");
    expect(S.play).toBe("Çal");
    useDaw.getState().setLang("en");
    expect(S.play).toBe("Play");
    expect(storage.getItem("daw.lang")).toBe("en");
    useDaw.getState().initLang();
    expect(useDaw.getState().lang).toBe("en");
  });
});

describe("store: onAudioFiles", () => {
  it("warns when disconnected and ignores empty file lists", async () => {
    const useDaw = await freshStore();
    const { S } = await import("@/strings");
    const file = new File([new Uint8Array([1])], "guitar.wav", { type: "audio/wav" });

    await useDaw.getState().onAudioFiles([], null, 0);
    expect(useDaw.getState().notices).toHaveLength(0);

    await useDaw.getState().onAudioFiles([file], null, 0);
    expect(useDaw.getState().notices).toHaveLength(1);
    expect(useDaw.getState().notices[0]).toMatchObject({ level: "warn", text: S.notConnected });
  });

  it("delegates to conn.onAudioFiles and surfaces thrown errors as notices", async () => {
    const useDaw = await freshStore();
    const calls: { files: File[]; trackId: number | null; startFrame: number }[] = [];
    const file = new File([new Uint8Array([1])], "drums.flac", { type: "audio/flac" });

    useDaw.setState({
      conn: {
        kind: "browser",
        request: async () => null as never,
        onEvent: () => () => {},
        onClose: () => () => {},
        close: () => {},
        onAudioFiles: async (files, trackId, startFrame) => {
          calls.push({ files, trackId, startFrame });
        },
      },
      connState: "ready",
    });

    await useDaw.getState().onAudioFiles([file], 3, 48000);
    expect(calls).toEqual([{ files: [file], trackId: 3, startFrame: 48000 }]);
    expect(useDaw.getState().notices).toHaveLength(0);

    useDaw.setState({
      conn: {
        kind: "browser",
        request: async () => null as never,
        onEvent: () => () => {},
        onClose: () => () => {},
        close: () => {},
        onAudioFiles: async () => {
          throw new Error("corrupt audio");
        },
      },
    });

    await useDaw.getState().onAudioFiles([file], null, 0);
    expect(useDaw.getState().notices).toHaveLength(1);
    expect(useDaw.getState().notices[0]).toMatchObject({ level: "error", text: "corrupt audio" });
  });

  it("does nothing without error when conn omits onAudioFiles (engine mode)", async () => {
    storage.setItem(TOKEN_KEY, "tok-1");
    const useDaw = await freshStore();
    await useDaw.getState().connect("engine");
    const file = new File([new Uint8Array([1])], "riff.wav", { type: "audio/wav" });

    await useDaw.getState().onAudioFiles([file], 1, 0);
    expect(useDaw.getState().notices).toHaveLength(0);
    useDaw.getState().disconnect();
  });
});
