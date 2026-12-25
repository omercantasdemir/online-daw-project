import { describe, expect, it } from "vitest";
import {
  DEFAULT_REVOKE_DELAY_MS,
  DEFAULT_WAV_MIME_TYPE,
  WAV_FORMAT_IEEE_FLOAT,
  WAV_FORMAT_PCM,
  downloadBlob,
  encodeWav,
  sanitizeDownloadName,
  type DownloadAnchorLike,
  type DownloadEnv,
  type WavFormat,
} from "./wav";

interface WavChunkInfo {
  id: string;
  size: number;
  offset: number;
}

interface ParsedWav {
  riffId: string;
  riffSize: number;
  waveId: string;
  chunks: WavChunkInfo[];
  fmtSize: number;
  audioFormat: number;
  numChannels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  cbSize: number | undefined;
  factSampleLength: number | undefined;
  dataOffset: number;
  dataSize: number;
  frames: number;
  /** Normalized planar samples decoded with the same scale as `engine/src/media.rs`. */
  channels: Float32Array[];
  /** Raw signed integer samples for PCM formats (undefined for IEEE float). */
  rawIntChannels: number[][] | undefined;
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

/** Minimal spec-compliant chunk-walking RIFF/WAVE reader for verifying encoded outputs. */
function readWav(bytes: Uint8Array): ParsedWav {
  if (bytes.byteLength < 12) {
    throw new Error(`WAV too short: ${bytes.byteLength} bytes`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffId = readFourCC(bytes, 0);
  const riffSize = view.getUint32(4, true);
  const waveId = readFourCC(bytes, 8);
  if (riffId !== "RIFF" || waveId !== "WAVE") {
    throw new Error(`Not a RIFF/WAVE file: ${riffId}/${waveId}`);
  }
  if (8 + riffSize !== bytes.byteLength) {
    throw new Error(`RIFF size mismatch: header says ${8 + riffSize}, actual ${bytes.byteLength}`);
  }

  const chunks: WavChunkInfo[] = [];
  let fmtOffset = -1;
  let fmtSize = 0;
  let factSampleLength: number | undefined;
  let dataOffset = -1;
  let dataSize = 0;

  let pos = 12;
  while (pos < bytes.byteLength) {
    if (pos + 8 > bytes.byteLength) {
      throw new Error(`Truncated chunk header at offset ${pos}`);
    }
    const id = readFourCC(bytes, pos);
    const size = view.getUint32(pos + 4, true);
    const bodyOffset = pos + 8;
    const paddedEnd = bodyOffset + size + (size % 2);
    if (paddedEnd > bytes.byteLength) {
      throw new Error(`Chunk "${id}" at ${pos} extends past end of file`);
    }
    if (size % 2 === 1 && bytes[bodyOffset + size] !== 0) {
      throw new Error(`Non-zero RIFF pad byte after odd-length chunk "${id}"`);
    }
    chunks.push({ id, size, offset: pos });
    if (id === "fmt ") {
      fmtOffset = bodyOffset;
      fmtSize = size;
    } else if (id === "fact") {
      if (size < 4) throw new Error(`Invalid fact chunk size: ${size}`);
      factSampleLength = view.getUint32(bodyOffset, true);
    } else if (id === "data") {
      dataOffset = bodyOffset;
      dataSize = size;
    }
    pos = paddedEnd;
  }

  if (fmtOffset < 0 || fmtSize < 16) {
    throw new Error("Missing or truncated fmt chunk");
  }
  if (dataOffset < 0) {
    throw new Error("Missing data chunk");
  }

  const audioFormat = view.getUint16(fmtOffset, true);
  const numChannels = view.getUint16(fmtOffset + 2, true);
  const sampleRate = view.getUint32(fmtOffset + 4, true);
  const byteRate = view.getUint32(fmtOffset + 8, true);
  const blockAlign = view.getUint16(fmtOffset + 12, true);
  const bitsPerSample = view.getUint16(fmtOffset + 14, true);
  const cbSize = fmtSize >= 18 ? view.getUint16(fmtOffset + 16, true) : undefined;

  if (blockAlign === 0 || dataSize % blockAlign !== 0) {
    throw new Error(`dataSize (${dataSize}) is not aligned to blockAlign (${blockAlign})`);
  }
  const frames = dataSize / blockAlign;
  const channels = Array.from({ length: numChannels }, () => new Float32Array(frames));
  const rawIntChannels =
    audioFormat === WAV_FORMAT_PCM
      ? Array.from({ length: numChannels }, () => new Array<number>(frames))
      : undefined;

  let offset = dataOffset;
  if (audioFormat === WAV_FORMAT_PCM && bitsPerSample === 16) {
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < numChannels; c++) {
        const sample = view.getInt16(offset, true);
        rawIntChannels![c][i] = sample;
        channels[c][i] = sample / 32768;
        offset += 2;
      }
    }
  } else if (audioFormat === WAV_FORMAT_PCM && bitsPerSample === 24) {
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < numChannels; c++) {
        const raw = bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
        const signed = (raw << 8) >> 8;
        rawIntChannels![c][i] = signed;
        channels[c][i] = signed / 8388608;
        offset += 3;
      }
    }
  } else if (audioFormat === WAV_FORMAT_IEEE_FLOAT && bitsPerSample === 32) {
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < numChannels; c++) {
        channels[c][i] = view.getFloat32(offset, true);
        offset += 4;
      }
    }
  } else {
    throw new Error(`Unsupported decoded WAV format=${audioFormat} bits=${bitsPerSample}`);
  }

  return {
    riffId,
    riffSize,
    waveId,
    chunks,
    fmtSize,
    audioFormat,
    numChannels,
    sampleRate,
    byteRate,
    blockAlign,
    bitsPerSample,
    cbSize,
    factSampleLength,
    dataOffset,
    dataSize,
    frames,
    channels,
    rawIntChannels,
  };
}

interface FakeDownloadHarness {
  env: DownloadEnv;
  blobs: Blob[];
  createdUrls: string[];
  revokedUrls: string[];
  anchors: Array<DownloadAnchorLike & { clicked: number; removed: number; appended: boolean }>;
  scheduled: Array<{ fn: () => void; delayMs: number }>;
  events: string[];
  runScheduled(): void;
}

function createFakeDownloadEnv(options?: {
  onClick?: () => void;
  onAppend?: () => void;
  onSchedule?: () => void;
}): FakeDownloadHarness {
  const blobs: Blob[] = [];
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const anchors: FakeDownloadHarness["anchors"] = [];
  const scheduled: FakeDownloadHarness["scheduled"] = [];
  const events: string[] = [];

  const env: DownloadEnv = {
    createObjectURL(blob: Blob): string {
      blobs.push(blob);
      const url = `blob:test-${createdUrls.length + 1}`;
      createdUrls.push(url);
      events.push(`createObjectURL:${url}`);
      return url;
    },
    revokeObjectURL(url: string): void {
      revokedUrls.push(url);
      events.push(`revokeObjectURL:${url}`);
    },
    createAnchor(): DownloadAnchorLike {
      const anchor = {
        href: "",
        download: "",
        style: { display: "" },
        clicked: 0,
        removed: 0,
        appended: false,
        click() {
          anchor.clicked++;
          events.push("anchor.click");
          options?.onClick?.();
        },
        remove() {
          anchor.removed++;
          events.push("anchor.remove");
        },
      };
      anchors.push(anchor);
      events.push("createAnchor");
      return anchor;
    },
    appendAnchor(anchor: DownloadAnchorLike): void {
      events.push("appendAnchor");
      options?.onAppend?.();
      const found = anchors.find((a) => a === anchor);
      if (found) found.appended = true;
    },
    schedule(fn: () => void, delayMs: number): void {
      events.push(`schedule:${delayMs}`);
      options?.onSchedule?.();
      scheduled.push({ fn, delayMs });
    },
  };

  return {
    env,
    blobs,
    createdUrls,
    revokedUrls,
    anchors,
    scheduled,
    events,
    runScheduled() {
      const pending = scheduled.splice(0, scheduled.length);
      for (const item of pending) item.fn();
    },
  };
}

describe("encodeWav", () => {
  describe("header fields across formats, sample rates, and channel counts", () => {
    const formats: Array<{
      format: WavFormat;
      audioFormat: number;
      bitsPerSample: number;
      bytesPerSample: number;
      headerSize: number;
      fmtSize: number;
    }> = [
      {
        format: "pcm16",
        audioFormat: WAV_FORMAT_PCM,
        bitsPerSample: 16,
        bytesPerSample: 2,
        headerSize: 44,
        fmtSize: 16,
      },
      {
        format: "pcm24",
        audioFormat: WAV_FORMAT_PCM,
        bitsPerSample: 24,
        bytesPerSample: 3,
        headerSize: 44,
        fmtSize: 16,
      },
      {
        format: "f32",
        audioFormat: WAV_FORMAT_IEEE_FLOAT,
        bitsPerSample: 32,
        bytesPerSample: 4,
        headerSize: 58,
        fmtSize: 18,
      },
    ];

    const sampleRates = [44100, 48000, 96000, 192000];
    const channelCounts = [1, 2, 3, 4, 6, 8];

    it("writes spec-compliant headers for all format × sampleRate × channelCount combinations", () => {
      const frames = 12;
      for (const spec of formats) {
        for (const sampleRate of sampleRates) {
          for (const numChannels of channelCounts) {
            const channels = Array.from({ length: numChannels }, () => new Float32Array(frames));
            const wav = encodeWav(channels, sampleRate, spec.format);

            expect(wav.buffer).toBeInstanceOf(ArrayBuffer);
            expect(wav.byteOffset).toBe(0);
            expect(wav.byteLength).toBe(wav.buffer.byteLength);

            const parsed = readWav(wav);
            const expectedBlockAlign = numChannels * spec.bytesPerSample;
            const expectedByteRate = sampleRate * expectedBlockAlign;
            const expectedDataSize = frames * expectedBlockAlign;
            const expectedPad = expectedDataSize % 2;

            expect(parsed.riffId).toBe("RIFF");
            expect(parsed.waveId).toBe("WAVE");
            expect(parsed.fmtSize).toBe(spec.fmtSize);
            expect(parsed.audioFormat).toBe(spec.audioFormat);
            expect(parsed.numChannels).toBe(numChannels);
            expect(parsed.sampleRate).toBe(sampleRate);
            expect(parsed.blockAlign).toBe(expectedBlockAlign);
            expect(parsed.byteRate).toBe(expectedByteRate);
            expect(parsed.bitsPerSample).toBe(spec.bitsPerSample);
            expect(parsed.dataSize).toBe(expectedDataSize);
            expect(parsed.frames).toBe(frames);
            expect(parsed.riffSize).toBe(spec.headerSize - 8 + expectedDataSize + expectedPad);
            expect(wav.byteLength).toBe(spec.headerSize + expectedDataSize + expectedPad);

            if (spec.format === "f32") {
              expect(parsed.cbSize).toBe(0);
              expect(parsed.factSampleLength).toBe(frames);
              expect(parsed.chunks.map((c) => c.id)).toEqual(["fmt ", "fact", "data"]);
            } else {
              expect(parsed.cbSize).toBeUndefined();
              expect(parsed.factSampleLength).toBeUndefined();
              expect(parsed.chunks.map((c) => c.id)).toEqual(["fmt ", "data"]);
            }
          }
        }
      }
    });

    it("defaults format to 32-bit IEEE float (f32)", () => {
      const wav = encodeWav([new Float32Array([0.25, -0.5])], 48000);
      const parsed = readWav(wav);
      expect(parsed.audioFormat).toBe(WAV_FORMAT_IEEE_FLOAT);
      expect(parsed.bitsPerSample).toBe(32);
      expect(parsed.fmtSize).toBe(18);
      expect(parsed.cbSize).toBe(0);
      expect(parsed.factSampleLength).toBe(2);
      expect(wav.byteLength).toBe(58 + 8);
      expect(Array.from(parsed.channels[0])).toEqual([0.25, -0.5]);
    });

    it("encodes zero-frame buffers cleanly in all three formats", () => {
      for (const format of ["pcm16", "pcm24", "f32"] as const) {
        for (const ch of [1, 2]) {
          const channels = Array.from({ length: ch }, () => new Float32Array(0));
          const wav = encodeWav(channels, 48000, format);
          const parsed = readWav(wav);
          expect(parsed.frames).toBe(0);
          expect(parsed.dataSize).toBe(0);
          expect(parsed.numChannels).toBe(ch);
          expect(wav.byteLength).toBe(format === "f32" ? 58 : 44);
          if (format === "f32") {
            expect(parsed.factSampleLength).toBe(0);
          }
        }
      }
    });
  });

  describe("24-bit RIFF word-alignment padding", () => {
    it("appends one 0x00 pad byte when 24-bit dataSize is odd (1, 3, 5 frames × 1 or 3 channels)", () => {
      for (const numChannels of [1, 3]) {
        for (const frames of [1, 3, 5]) {
          const channels = Array.from({ length: numChannels }, (_, c) => {
            const buf = new Float32Array(frames);
            for (let i = 0; i < frames; i++) {
              buf[i] = ((i + 1) * (c + 1)) / 16 - 0.5;
            }
            return buf;
          });
          const wav = encodeWav(channels, 48000, "pcm24");
          const expectedDataSize = frames * numChannels * 3;
          expect(expectedDataSize % 2).toBe(1);
          expect(wav.byteLength).toBe(44 + expectedDataSize + 1);
          expect(wav[wav.byteLength - 1]).toBe(0);

          const parsed = readWav(wav);
          expect(parsed.dataSize).toBe(expectedDataSize);
          expect(parsed.riffSize).toBe(36 + expectedDataSize + 1);
          expect(parsed.frames).toBe(frames);
        }
      }
    });

    it("does not append a pad byte when 24-bit dataSize is even", () => {
      const cases: Array<[number, number]> = [
        [1, 2], // 6 bytes
        [2, 1], // 6 bytes
        [2, 3], // 18 bytes
        [4, 1], // 12 bytes
        [3, 2], // 18 bytes
      ];
      for (const [numChannels, frames] of cases) {
        const channels = Array.from({ length: numChannels }, () => new Float32Array(frames));
        const wav = encodeWav(channels, 48000, "pcm24");
        const expectedDataSize = frames * numChannels * 3;
        expect(expectedDataSize % 2).toBe(0);
        expect(wav.byteLength).toBe(44 + expectedDataSize);
        const parsed = readWav(wav);
        expect(parsed.dataSize).toBe(expectedDataSize);
        expect(parsed.riffSize).toBe(36 + expectedDataSize);
      }
    });
  });

  describe("sample round-trips and channel interleaving", () => {
    it("round-trips exact power-of-two values and full-scale rails accurately", () => {
      const input = new Float32Array([0, 0.5, -0.5, 0.25, -0.25, 0.125, -0.125, -1.0, 1.0]);

      const parsed16 = readWav(encodeWav([input], 48000, "pcm16"));
      expect(parsed16.rawIntChannels![0]).toEqual([
        0, 16384, -16384, 8192, -8192, 4096, -4096, -32768, 32767,
      ]);
      for (let i = 0; i < 8; i++) {
        expect(parsed16.channels[0][i]).toBe(input[i]);
      }
      expect(parsed16.channels[0][8]).toBe(32767 / 32768);

      const parsed24 = readWav(encodeWav([input], 48000, "pcm24"));
      expect(parsed24.rawIntChannels![0]).toEqual([
        0, 4194304, -4194304, 2097152, -2097152, 1048576, -1048576, -8388608, 8388607,
      ]);
      for (let i = 0; i < 8; i++) {
        expect(parsed24.channels[0][i]).toBe(input[i]);
      }
      expect(parsed24.channels[0][8]).toBe(Math.fround(8388607 / 8388608));

      const parsed32 = readWav(encodeWav([input], 48000, "f32"));
      expect(Array.from(parsed32.channels[0])).toEqual(Array.from(input));
    });

    it("encodes 24-bit signed little-endian bytes cleanly for positive, negative, and boundary ints", () => {
      const lsb = 1 / 8388608;
      const input = new Float32Array([0, lsb, -lsb, 1.0, -1.0]);
      const wav = encodeWav([input], 48000, "pcm24");

      // data starts at byte 44 (15 bytes + 1 pad byte)
      expect(Array.from(wav.subarray(44, 47))).toEqual([0x00, 0x00, 0x00]); // 0
      expect(Array.from(wav.subarray(47, 50))).toEqual([0x01, 0x00, 0x00]); // +1
      expect(Array.from(wav.subarray(50, 53))).toEqual([0xff, 0xff, 0xff]); // -1
      expect(Array.from(wav.subarray(53, 56))).toEqual([0xff, 0xff, 0x7f]); // +8388607
      expect(Array.from(wav.subarray(56, 59))).toEqual([0x00, 0x00, 0x80]); // -8388608
      expect(wav[59]).toBe(0x00); // RIFF alignment pad byte
    });

    it("preserves interleaving order and quantization tolerances across multi-channel waveforms", () => {
      const frames = 257;
      for (const numChannels of [1, 2, 3, 6]) {
        const channels = Array.from({ length: numChannels }, (_, c) => {
          const buf = new Float32Array(frames);
          for (let i = 0; i < frames; i++) {
            const phase = (2 * Math.PI * (c + 1) * i) / frames + c * 0.37;
            // Amplitude 0.99 keeps samples away from the asymmetric +1.0 rail.
            buf[i] = Math.sin(phase) * 0.99;
          }
          return buf;
        });

        const parsed16 = readWav(encodeWav(channels, 48000, "pcm16"));
        const parsed24 = readWav(encodeWav(channels, 48000, "pcm24"));
        const parsed32 = readWav(encodeWav(channels, 48000, "f32"));

        const tol16 = 0.5 / 32768 + 1e-7;
        const tol24 = 0.5 / 8388608 + 1e-7;

        for (let c = 0; c < numChannels; c++) {
          for (let i = 0; i < frames; i++) {
            const expected = channels[c][i];
            expect(Math.abs(parsed16.channels[c][i] - expected)).toBeLessThanOrEqual(tol16);
            expect(Math.abs(parsed24.channels[c][i] - expected)).toBeLessThanOrEqual(tol24);
            expect(parsed32.channels[c][i]).toBe(expected);
          }
        }
      }
    });
  });

  describe("clipping at ±1 and non-finite sample handling", () => {
    it("saturates hot signals and sanitizes NaN/Infinity without wraparound in pcm16", () => {
      const input = new Float32Array([
        1.0001,
        1.5,
        100,
        Number.POSITIVE_INFINITY,
        -1.0001,
        -1.5,
        -100,
        Number.NEGATIVE_INFINITY,
        Number.NaN,
        -0,
      ]);
      const parsed = readWav(encodeWav([input], 48000, "pcm16"));
      expect(parsed.rawIntChannels![0]).toEqual([
        32767, 32767, 32767, 32767, -32768, -32768, -32768, -32768, 0, 0,
      ]);
    });

    it("saturates hot signals and sanitizes NaN/Infinity without wraparound in pcm24", () => {
      const input = new Float32Array([
        1.0001,
        2.5,
        1e6,
        Number.POSITIVE_INFINITY,
        -1.0001,
        -2.5,
        -1e6,
        Number.NEGATIVE_INFINITY,
        Number.NaN,
        -0,
      ]);
      const parsed = readWav(encodeWav([input], 48000, "pcm24"));
      expect(parsed.rawIntChannels![0]).toEqual([
        8388607, 8388607, 8388607, 8388607, -8388608, -8388608, -8388608, -8388608, 0, 0,
      ]);
    });

    it("preserves finite headroom beyond ±1 and sanitizes NaN/Infinity in f32", () => {
      const input = new Float32Array([
        1.5,
        -2.25,
        12.5,
        -100.0,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
      ]);
      const parsed = readWav(encodeWav([input], 48000, "f32"));
      expect(Array.from(parsed.channels[0])).toEqual([1.5, -2.25, 12.5, -100.0, 0, 1, -1]);
    });
  });

  describe("input validation", () => {
    it("rejects empty or out-of-range channel arrays", () => {
      expect(() => encodeWav([], 48000)).toThrow(RangeError);
      expect(() => encodeWav(null as unknown as Float32Array[], 48000)).toThrow(TypeError);
      const tooMany = new Array<Float32Array>(65536).fill(new Float32Array(0));
      expect(() => encodeWav(tooMany, 48000, "pcm16")).toThrow(RangeError);
    });

    it("rejects non-Float32Array channels with TypeError", () => {
      expect(() => encodeWav([new Float64Array(4) as unknown as Float32Array], 48000)).toThrow(
        TypeError,
      );
      expect(() =>
        encodeWav([new Float32Array(4), [0, 0, 0, 0] as unknown as Float32Array], 48000),
      ).toThrow(TypeError);
    });

    it("rejects mismatched channel lengths with RangeError", () => {
      expect(() => encodeWav([new Float32Array(4), new Float32Array(5)], 48000)).toThrow(
        RangeError,
      );
      expect(() => encodeWav([new Float32Array(0), new Float32Array(1)], 48000)).toThrow(
        RangeError,
      );
    });

    it("rejects invalid sample rates and unsupported formats", () => {
      const ch = [new Float32Array(4)];
      for (const badRate of [0, -48000, 44100.5, Number.NaN, Number.POSITIVE_INFINITY, 0x1_0000_0000]) {
        expect(() => encodeWav(ch, badRate)).toThrow(RangeError);
      }
      expect(() => encodeWav(ch, 48000, "pcm32" as WavFormat)).toThrow(RangeError);
    });

    it("rejects header integer overflows (blockAlign, byteRate, dataSize, riffSize)", () => {
      // blockAlign overflow: 16384 channels * 4 bytes = 65536 > 0xffff
      const f32Overflow = new Array<Float32Array>(16384).fill(new Float32Array(0));
      expect(() => encodeWav(f32Overflow, 48000, "f32")).toThrow(RangeError);

      // blockAlign overflow for pcm24: 21846 channels * 3 bytes = 65538 > 0xffff
      const pcm24Overflow = new Array<Float32Array>(21846).fill(new Float32Array(0));
      expect(() => encodeWav(pcm24Overflow, 48000, "pcm24")).toThrow(RangeError);

      // byteRate overflow: 0xffffffff * 2 > 0xffffffff
      expect(() => encodeWav([new Float32Array(0)], 0xffffffff, "pcm16")).toThrow(RangeError);

      // dataSize overflow (> 0xffffffff) without allocating gigabytes
      const hugeData = new Float32Array(0);
      Object.defineProperty(hugeData, "length", { value: 0x4000_0000 });
      expect(() => encodeWav([hugeData], 48000, "f32")).toThrow(RangeError);

      // riffSize overflow: dataSize fits in uint32 (0xfffffffe) but 36 + dataSize overflows uint32
      const hugeRiff = new Float32Array(0);
      Object.defineProperty(hugeRiff, "length", { value: 0x7fff_ffff });
      expect(() => encodeWav([hugeRiff], 48000, "pcm16")).toThrow(RangeError);
    });
  });
});

describe("sanitizeDownloadName", () => {
  it("extracts basenames across POSIX and Windows path separators", () => {
    expect(sanitizeDownloadName("mix.wav")).toBe("mix.wav");
    expect(sanitizeDownloadName("/Users/me/projects/riff/mix.wav")).toBe("mix.wav");
    expect(sanitizeDownloadName("C:\\Users\\me\\Music\\riff\\mix.wav")).toBe("mix.wav");
    expect(sanitizeDownloadName("folder/sub\\track 1.wav")).toBe("track 1.wav");
    expect(sanitizeDownloadName("../mix.wav")).toBe("mix.wav");
  });

  it("strips control characters and trims surrounding whitespace while preserving Unicode", () => {
    expect(sanitizeDownloadName("\x00mix\r\n\t\x1f\x7f.wav")).toBe("mix.wav");
    expect(sanitizeDownloadName("  My Riff (v2) — ğüş.wav  ")).toBe("My Riff (v2) — ğüş.wav");
    expect(sanitizeDownloadName(".hidden.wav")).toBe(".hidden.wav");
  });

  it("falls back when empty, trailing separator, dot, dot-dot, or control-only", () => {
    for (const bad of ["", "   ", "/", "\\", "folder/sub/", "C:\\folder\\", ".", "..", "a/.", "a/..", "\x00\x1f\x7f", "\x00."]) {
      expect(sanitizeDownloadName(bad)).toBe("download.wav");
    }
    expect(sanitizeDownloadName("", "bounce.wav")).toBe("bounce.wav");
  });
});

describe("downloadBlob", () => {
  it("downloads a Uint8Array with sanitized name, hidden anchor, and deferred cleanup", async () => {
    const wav = encodeWav([new Float32Array([0.5, -0.5])], 48000, "pcm16");
    const harness = createFakeDownloadEnv();

    downloadBlob(wav, "/projects/riff/mix.wav", { env: harness.env });

    expect(harness.blobs).toHaveLength(1);
    expect(harness.blobs[0].type).toBe(DEFAULT_WAV_MIME_TYPE);
    expect(new Uint8Array(await harness.blobs[0].arrayBuffer())).toEqual(wav);

    expect(harness.anchors).toHaveLength(1);
    const anchor = harness.anchors[0];
    expect(anchor.href).toBe("blob:test-1");
    expect(anchor.download).toBe("mix.wav");
    expect(anchor.style.display).toBe("none");
    expect(anchor.appended).toBe(true);
    expect(anchor.clicked).toBe(1);
    expect(anchor.removed).toBe(0);
    expect(harness.revokedUrls).toEqual([]);

    expect(harness.scheduled).toHaveLength(1);
    expect(harness.scheduled[0].delayMs).toBe(DEFAULT_REVOKE_DELAY_MS);
    expect(harness.events).toEqual([
      "createObjectURL:blob:test-1",
      "createAnchor",
      "appendAnchor",
      "anchor.click",
      `schedule:${DEFAULT_REVOKE_DELAY_MS}`,
    ]);

    harness.runScheduled();
    expect(anchor.removed).toBe(1);
    expect(harness.revokedUrls).toEqual(["blob:test-1"]);
  });

  it("respects Uint8Array subarray byteOffset and byteLength without copying surrounding bytes", async () => {
    const backing = new Uint8Array([9, 8, 1, 2, 3, 4, 7, 6]);
    const subview = backing.subarray(2, 6);
    const harness = createFakeDownloadEnv();

    downloadBlob(subview, "slice.wav", { env: harness.env });

    expect(new Uint8Array(await harness.blobs[0].arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3, 4]),
    );
  });

  it("accepts ArrayBuffer, SharedArrayBuffer-backed Uint8Array, and Blob inputs", async () => {
    const ab = new Uint8Array([10, 20, 30, 40]).buffer;
    const hAb = createFakeDownloadEnv();
    downloadBlob(ab, "ab.wav", { env: hAb.env, mimeType: "audio/x-wav", revokeDelayMs: 0 });
    expect(hAb.blobs[0].type).toBe("audio/x-wav");
    expect(new Uint8Array(await hAb.blobs[0].arrayBuffer())).toEqual(new Uint8Array([10, 20, 30, 40]));
    expect(hAb.scheduled[0].delayMs).toBe(0);

    const sab = new SharedArrayBuffer(6);
    const fullSab = new Uint8Array(sab);
    fullSab.set([99, 11, 22, 33, 44, 88]);
    const sabSub = fullSab.subarray(1, 5);
    const hSab = createFakeDownloadEnv();
    downloadBlob(sabSub, "sab.wav", { env: hSab.env });
    expect(hSab.blobs[0].type).toBe(DEFAULT_WAV_MIME_TYPE);
    expect(new Uint8Array(await hSab.blobs[0].arrayBuffer())).toEqual(new Uint8Array([11, 22, 33, 44]));

    const originalBlob = new Blob([new Uint8Array([5, 6, 7])], { type: "audio/mpeg" });
    const hBlob = createFakeDownloadEnv();
    downloadBlob(originalBlob, "mix.mp3", { env: hBlob.env });
    expect(hBlob.blobs[0]).toBe(originalBlob);
    expect(hBlob.blobs[0].type).toBe("audio/mpeg");

    const hBlobOverride = createFakeDownloadEnv();
    downloadBlob(originalBlob, "mix.bin", {
      env: hBlobOverride.env,
      mimeType: "application/octet-stream",
    });
    expect(hBlobOverride.blobs[0]).not.toBe(originalBlob);
    expect(hBlobOverride.blobs[0].type).toBe("application/octet-stream");
    expect(new Uint8Array(await hBlobOverride.blobs[0].arrayBuffer())).toEqual(
      new Uint8Array([5, 6, 7]),
    );
  });

  it("cleans up immediately and rethrows if click or append fails", () => {
    const hClickFail = createFakeDownloadEnv({
      onClick() {
        throw new Error("click blocked");
      },
    });
    expect(() =>
      downloadBlob(new Uint8Array([1, 2]), "fail.wav", { env: hClickFail.env }),
    ).toThrow("click blocked");
    expect(hClickFail.anchors[0].removed).toBe(1);
    expect(hClickFail.revokedUrls).toEqual(["blob:test-1"]);
    expect(hClickFail.scheduled).toHaveLength(0);

    const hAppendFail = createFakeDownloadEnv({
      onAppend() {
        throw new Error("append failed");
      },
    });
    expect(() =>
      downloadBlob(new Uint8Array([1, 2]), "fail.wav", { env: hAppendFail.env }),
    ).toThrow("append failed");
    expect(hAppendFail.anchors[0].removed).toBe(0);
    expect(hAppendFail.revokedUrls).toEqual(["blob:test-1"]);
    expect(hAppendFail.scheduled).toHaveLength(0);

    const hScheduleFail = createFakeDownloadEnv({
      onSchedule() {
        throw new Error("schedule failed");
      },
    });
    expect(() =>
      downloadBlob(new Uint8Array([1, 2]), "fail.wav", { env: hScheduleFail.env }),
    ).toThrow("schedule failed");
    expect(hScheduleFail.anchors[0].removed).toBe(1);
    expect(hScheduleFail.revokedUrls).toEqual(["blob:test-1"]);
  });

  it("validates revokeDelayMs, bytes input, and browser environment availability", () => {
    const harness = createFakeDownloadEnv();
    for (const badDelay of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() =>
        downloadBlob(new Uint8Array([1]), "a.wav", { env: harness.env, revokeDelayMs: badDelay }),
      ).toThrow(RangeError);
    }

    expect(() =>
      downloadBlob("not-bytes" as unknown as Uint8Array, "a.wav", { env: harness.env }),
    ).toThrow(TypeError);

    // In Vitest's Node environment without `document`, omitting `env` must throw a clear Error.
    expect(() => downloadBlob(new Uint8Array([1, 2, 3]), "a.wav")).toThrow(
      /browser environment/i,
    );
  });
});
