import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUDIO_ACCEPT,
  DEFAULT_DECODE_SAMPLE_RATE,
  DecodeError,
  decodeAudio,
  filterAudioFiles,
  isAudioDecodeSupported,
  isAudioFile,
  toPlanar,
  type AudioBufferLike,
  type DecodeContextLike,
} from "./decode";

function fakeBuffer(channels: Float32Array[], sampleRate = 48000): AudioBufferLike {
  const length = channels[0]?.length ?? 0;
  return {
    sampleRate,
    numberOfChannels: channels.length,
    length,
    getChannelData(c: number) {
      return channels[c];
    },
  };
}

function makeFile(name: string, type: string, content: Uint8Array = new Uint8Array([1, 2, 3, 4])): File {
  const buf = new ArrayBuffer(content.byteLength);
  new Uint8Array(buf).set(content);
  return new File([buf], name, { type });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AUDIO_ACCEPT and support check", () => {
  it("exports the expected accept attribute string", () => {
    expect(AUDIO_ACCEPT).toBe("audio/*,.wav,.mp3,.flac,.ogg,.m4a");
  });

  it("detects OfflineAudioContext and webkitOfflineAudioContext", () => {
    vi.stubGlobal("OfflineAudioContext", undefined);
    vi.stubGlobal("webkitOfflineAudioContext", undefined);
    expect(isAudioDecodeSupported()).toBe(false);

    vi.stubGlobal("webkitOfflineAudioContext", class {});
    expect(isAudioDecodeSupported()).toBe(true);

    vi.stubGlobal("webkitOfflineAudioContext", undefined);
    vi.stubGlobal("OfflineAudioContext", class {});
    expect(isAudioDecodeSupported()).toBe(true);
  });
});

describe("decodeAudio", () => {
  it("decodes a File/Blob into zero-copy channels and preserves buffer sampleRate", async () => {
    const ch0 = new Float32Array([0.1, -0.2, 0.3]);
    const ch1 = new Float32Array([-0.4, 0.5, -0.6]);
    const receivedBytes: number[] = [];
    let requestedRate = 0;

    const result = await decodeAudio(makeFile("riff.wav", "audio/wav", new Uint8Array([10, 20, 30, 40])), {
      sampleRate: 44100,
      createContext(rate): DecodeContextLike {
        requestedRate = rate;
        return {
          async decodeAudioData(data) {
            receivedBytes.push(...new Uint8Array(data));
            return fakeBuffer([ch0, ch1], 44100);
          },
        };
      },
    });

    expect(requestedRate).toBe(44100);
    expect(receivedBytes).toEqual([10, 20, 30, 40]);
    expect(result.sampleRate).toBe(44100);
    expect(result.channels).toHaveLength(2);
    expect(result.channels[0]).toBe(ch0);
    expect(result.channels[1]).toBe(ch1);
  });

  it("handles mono and multi-channel buffers", async () => {
    const mono = new Float32Array([0.25, -0.25]);
    const monoRes = await decodeAudio(new Uint8Array([1, 2]), {
      createContext: () => ({
        async decodeAudioData() {
          return fakeBuffer([mono], 48000);
        },
      }),
    });
    expect(monoRes.channels).toEqual([mono]);

    const quad = [
      new Float32Array([1, 2]),
      new Float32Array([3, 4]),
      new Float32Array([5, 6]),
      new Float32Array([7, 8]),
    ];
    const quadRes = await decodeAudio(new Uint8Array([1, 2]), {
      createContext: () => ({
        async decodeAudioData() {
          return fakeBuffer(quad, 96000);
        },
      }),
    });
    expect(quadRes.sampleRate).toBe(96000);
    expect(quadRes.channels).toHaveLength(4);
    expect(quadRes.channels[3]).toBe(quad[3]);
  });

  it("clones ArrayBuffer inputs so caller buffers are never detached or mutated", async () => {
    const src = new Uint8Array([5, 6, 7, 8]).buffer;
    let passed: ArrayBuffer | null = null;

    await decodeAudio(src, {
      createContext: () => ({
        async decodeAudioData(data) {
          passed = data;
          // Simulate browser detachment / mutation of the transferred buffer.
          new Uint8Array(data).fill(0);
          return fakeBuffer([new Float32Array([0.5])], 48000);
        },
      }),
    });

    expect(passed).not.toBe(src);
    expect(Array.from(new Uint8Array(src))).toEqual([5, 6, 7, 8]);
  });

  it("clones Uint8Array sub-views respecting byteOffset and byteLength", async () => {
    const backing = new Uint8Array([99, 11, 22, 33, 88]);
    const view = backing.subarray(1, 4);
    let received: number[] = [];

    await decodeAudio(view, {
      createContext: () => ({
        async decodeAudioData(data) {
          received = Array.from(new Uint8Array(data));
          new Uint8Array(data).fill(0);
          return fakeBuffer([new Float32Array([1])], 48000);
        },
      }),
    });

    expect(received).toEqual([11, 22, 33]);
    expect(Array.from(backing)).toEqual([99, 11, 22, 33, 88]);
  });

  it("constructs global OfflineAudioContext with (1, 128, DEFAULT_DECODE_SAMPLE_RATE)", async () => {
    const ctorArgs: unknown[][] = [];
    const ch = new Float32Array([0.1, 0.2]);

    class FakeOfflineAudioContext {
      constructor(...args: unknown[]) {
        ctorArgs.push(args);
      }
      async decodeAudioData() {
        return fakeBuffer([ch], DEFAULT_DECODE_SAMPLE_RATE);
      }
    }

    vi.stubGlobal("OfflineAudioContext", FakeOfflineAudioContext);
    const res = await decodeAudio(new Uint8Array([1, 2, 3]));
    expect(ctorArgs).toEqual([[1, 128, DEFAULT_DECODE_SAMPLE_RATE]]);
    expect(res.sampleRate).toBe(48000);
    expect(res.channels).toEqual([ch]);
  });

  it("falls back to webkitOfflineAudioContext and legacy callback-only decodeAudioData", async () => {
    const ch = new Float32Array([-0.5, 0.5]);
    class LegacyWebkitCtx implements DecodeContextLike {
      constructor(
        public chCount: number,
        public len: number,
        public rate: number,
      ) {}
      decodeAudioData(_data: ArrayBuffer, ok?: (b: AudioBufferLike) => void): void {
        queueMicrotask(() => ok?.(fakeBuffer([ch], this.rate)));
      }
    }

    vi.stubGlobal("OfflineAudioContext", undefined);
    vi.stubGlobal("webkitOfflineAudioContext", LegacyWebkitCtx);

    const res = await decodeAudio(new Uint8Array([42]), { sampleRate: 44100 });
    expect(res.sampleRate).toBe(44100);
    expect(res.channels).toEqual([ch]);
  });

  it("maps legacy callback-only errorCallback(null) to DecodeError('decode_failed')", async () => {
    const err = await decodeAudio(new Uint8Array([42]), {
      createContext: () => ({
        decodeAudioData(_data, _ok, fail) {
          queueMicrotask(() => fail?.(null));
        },
      }),
    }).catch((e) => e);

    expect(err).toBeInstanceOf(DecodeError);
    expect((err as DecodeError).code).toBe("decode_failed");
  });

  it("throws DecodeError('unsupported') when no OfflineAudioContext exists", async () => {
    vi.stubGlobal("OfflineAudioContext", undefined);
    vi.stubGlobal("webkitOfflineAudioContext", undefined);

    await expect(decodeAudio(new Uint8Array([1, 2]))).rejects.toMatchObject({
      name: "DecodeError",
      code: "unsupported",
    });
  });

  it("throws DecodeError('invalid_input') for empty input, invalid sampleRate, or bad source", async () => {
    await expect(decodeAudio(new Uint8Array(0))).rejects.toMatchObject({ code: "invalid_input" });
    await expect(decodeAudio(new ArrayBuffer(0))).rejects.toMatchObject({ code: "invalid_input" });
    await expect(decodeAudio(makeFile("empty.wav", "audio/wav", new Uint8Array(0)))).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(decodeAudio(new Uint8Array([1]), { sampleRate: 0 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(decodeAudio(new Uint8Array([1]), { sampleRate: Number.NaN })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(decodeAudio(null as unknown as Blob)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("throws DecodeError('read_failed') when Blob.arrayBuffer() rejects", async () => {
    const brokenBlob = {
      arrayBuffer: () => Promise.reject(new Error("disk error")),
    } as unknown as Blob;

    await expect(decodeAudio(brokenBlob)).rejects.toMatchObject({
      name: "DecodeError",
      code: "read_failed",
    });
  });

  it("throws DecodeError('decode_failed') on rejection, sync throw, or empty buffer", async () => {
    await expect(
      decodeAudio(new Uint8Array([1, 2]), {
        createContext: () => ({
          decodeAudioData: () => Promise.reject(new DOMException("corrupt", "EncodingError")),
        }),
      }),
    ).rejects.toMatchObject({ code: "decode_failed" });

    await expect(
      decodeAudio(new Uint8Array([1, 2]), {
        createContext: () => ({
          decodeAudioData() {
            throw new Error("boom");
          },
        }),
      }),
    ).rejects.toMatchObject({ code: "decode_failed" });

    await expect(
      decodeAudio(new Uint8Array([1, 2]), {
        createContext: () => ({
          async decodeAudioData() {
            return fakeBuffer([], 48000);
          },
        }),
      }),
    ).rejects.toMatchObject({ code: "decode_failed" });

    await expect(
      decodeAudio(new Uint8Array([1, 2]), {
        createContext: () => ({
          async decodeAudioData() {
            return fakeBuffer([new Float32Array(0)], 48000);
          },
        }),
      }),
    ).rejects.toMatchObject({ code: "decode_failed" });
  });
});

describe("toPlanar", () => {
  it("packs mono, stereo, and multi-channel arrays sequentially", () => {
    expect(Array.from(toPlanar([]))).toEqual([]);
    expect(Array.from(toPlanar([new Float32Array(0)]))).toEqual([]);
    expect(Array.from(toPlanar([new Float32Array([1, 2, 3])]))).toEqual([1, 2, 3]);
    expect(
      Array.from(toPlanar([new Float32Array([1, 2, 3]), new Float32Array([4, 5, 6])])),
    ).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("rejects mismatched channel lengths", () => {
    expect(() => toPlanar([new Float32Array([1, 2]), new Float32Array([3])])).toThrow(DecodeError);
  });
});

describe("isAudioFile and filterAudioFiles", () => {
  it("accepts audio/* MIME types even without an extension", () => {
    expect(isAudioFile({ name: "take", type: "audio/wav" })).toBe(true);
    expect(isAudioFile({ name: "song", type: "AUDIO/MPEG" })).toBe(true);
    expect(isAudioFile({ name: "clip.webm", type: "audio/webm" })).toBe(true);
  });

  it("accepts common audio extensions even when MIME type is empty or generic", () => {
    for (const ext of ["wav", "WAV", "mp3", "flac", "ogg", "m4a", "aac", "opus", "aiff"]) {
      expect(isAudioFile({ name: `sample.${ext}`, type: "" })).toBe(true);
      expect(isAudioFile({ name: `sample.${ext}`, type: "application/octet-stream" })).toBe(true);
    }
  });

  it("rejects non-audio files", () => {
    expect(isAudioFile({ name: "notes.txt", type: "text/plain" })).toBe(false);
    expect(isAudioFile({ name: "project.json", type: "application/json" })).toBe(false);
    expect(isAudioFile({ name: "video.webm", type: "video/webm" })).toBe(false);
    expect(isAudioFile({ name: "readme", type: "" })).toBe(false);
  });

  it("filters mixed file lists while preserving order", () => {
    const wav = makeFile("guitar.wav", "audio/wav");
    const txt = makeFile("notes.txt", "text/plain");
    const flac = makeFile("bass.flac", "");
    const png = makeFile("cover.png", "image/png");
    expect(filterAudioFiles([wav, txt, flac, png])).toEqual([wav, flac]);
  });
});
