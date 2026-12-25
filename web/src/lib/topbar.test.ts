import { afterEach, describe, expect, it } from "vitest";
import type { IoInfo } from "@/engine/protocol";
import { LANGS, S, applyLang, type Lang } from "@/strings";
import { formatAudioStatus, nextLoopRange, parseTempoBpm } from "./topbar";

const AUDIO: IoInfo = {
  input: "Mic",
  output: "Speakers",
  in_channels: 2,
  out_channels: 2,
  sample_rate: 48000,
  buffer_frames: 128,
  input_format: "f32",
  output_format: "f32",
};

describe("formatAudioStatus", () => {
  it("returns the fallback label when no audio device is open", () => {
    expect(formatAudioStatus({ audio: null, input_xruns: 0 }, "no device open")).toBe("no device open");
    expect(formatAudioStatus({ audio: null, input_xruns: 2 }, "açık cihaz yok")).toBe("açık cihaz yok");
  });

  it("formats sample rate, buffer size, and xruns when a device is open", () => {
    expect(formatAudioStatus({ audio: AUDIO, input_xruns: 0 }, "no device open")).toBe("48 kHz · 128 · xruns 0");
    expect(
      formatAudioStatus({ audio: { ...AUDIO, sample_rate: 44100, buffer_frames: null }, input_xruns: 3 }, "no device open"),
    ).toBe("44.1 kHz · ? · xruns 3");
  });
});

describe("parseTempoBpm", () => {
  it("returns a changed valid BPM within 20..400", () => {
    expect(parseTempoBpm("128", 120)).toBe(128);
    expect(parseTempoBpm(" 95.5 ", 120)).toBe(95.5);
    expect(parseTempoBpm("20", 120)).toBe(20);
    expect(parseTempoBpm("400", 120)).toBe(400);
  });

  it("rejects unchanged, empty, non-numeric, and out-of-range values", () => {
    expect(parseTempoBpm("120", 120)).toBeNull();
    expect(parseTempoBpm(" 120.0 ", 120)).toBeNull();
    expect(parseTempoBpm("", 120)).toBeNull();
    expect(parseTempoBpm("   ", 120)).toBeNull();
    expect(parseTempoBpm("abc", 120)).toBeNull();
    expect(parseTempoBpm("Infinity", 120)).toBeNull();
    expect(parseTempoBpm("19.9", 120)).toBeNull();
    expect(parseTempoBpm("400.1", 120)).toBeNull();
  });
});

describe("nextLoopRange", () => {
  const baseProject = {
    sample_rate: 48000,
    tempo_bpm: 120,
    time_signature: [4, 4] as [number, number],
    loop_range: null,
    loop_enabled: false,
  };

  it("toggles an existing loop range without changing its bounds", () => {
    const withRange = { ...baseProject, loop_range: { start: 96000, end: 288000 }, loop_enabled: false };
    expect(nextLoopRange(withRange, 0)).toEqual({ start: 96000, end: 288000, enabled: true });
    expect(nextLoopRange({ ...withRange, loop_enabled: true }, 0)).toEqual({ start: 96000, end: 288000, enabled: false });
  });

  it("creates a 4-bar loop starting at the current bar when no range exists", () => {
    expect(nextLoopRange(baseProject, 0)).toEqual({ start: 0, end: 384000, enabled: true });
    // Position mid-way through bar 2 (96000..192000) snaps down to bar 2 start.
    expect(nextLoopRange(baseProject, 140000)).toEqual({ start: 96000, end: 480000, enabled: true });
  });

  it("respects non-4/4 time signatures", () => {
    const waltz = { ...baseProject, time_signature: [3, 4] as [number, number] };
    // 1 bar at 120 BPM in 3/4 = 3 beats = 72000 frames; 4 bars = 288000 frames.
    expect(nextLoopRange(waltz, 80000)).toEqual({ start: 72000, end: 360000, enabled: true });
  });
});

describe("top-bar localized strings", () => {
  afterEach(() => applyLang("en"));

  const TOP_BAR_KEYS = [
    "appName",
    "demo",
    "engine",
    "disconnect",
    "language",
    "home",
    "play",
    "stop",
    "record",
    "loop",
    "metronome",
    "undo",
    "redo",
    "snap",
    "tempo",
    "positionHelp",
    "zoomIn",
    "zoomOut",
    "noDevice",
  ] as const;

  it("defines non-empty labels and accessible titles for every top-bar control in EN and TR", () => {
    for (const lang of ["en", "tr"] as Lang[]) {
      applyLang(lang);
      for (const key of TOP_BAR_KEYS) {
        expect(S[key].trim().length, `${lang}.${key}`).toBeGreaterThan(0);
      }
    }
    expect(LANGS.map((l) => l.id)).toEqual(["tr", "en"]);
  });
});
