import { describe, expect, it } from "vitest";
import { MockEngine, demoProject } from "@/engine/mock";
import { type Clip, type DrumClip, type Project, drumLength } from "@/engine/protocol";
import { snapFrames } from "@/lib/audio-math";
import { S, applyLang } from "@/strings";
import {
  type MenuAction,
  type MenuItem,
  type MenuRow,
  type MenuText,
  audioClipMenu,
  drumClipMenu,
  fadePresets,
  placeMenu,
} from "./clip-menu";
import { RULER, type View, hitTest, xToFrame } from "./geometry";

const EN_TEXT: MenuText = {
  splitHere: S.splitHere,
  duplicate: S.duplicate,
  reverse: S.reverse,
  fadeIn: S.fadeIn,
  fadeOut: S.fadeOut,
  fadeNone: S.fadeNone,
  fadeBeat: S.fadeBeat,
  gainDown: S.gainDown,
  gainUp: S.gainUp,
  delete: S.delete,
  editPattern: S.editPattern,
  takes: S.takes,
};

function makeProject(overrides: Partial<Project> = {}): Project {
  return { ...demoProject(), ...overrides };
}

function makeClip(overrides: Partial<Clip> = {}): Clip {
  return {
    id: 10,
    media: "take.wav",
    start: 96000,
    offset: 0,
    length: 384000,
    gain_db: 0,
    reverse: false,
    fade_in: 0,
    fade_out: 0,
    ...overrides,
  };
}

function makeDrum(overrides: Partial<DrumClip> = {}): DrumClip {
  return {
    id: 20,
    start: 96000,
    bars: 2,
    steps_per_bar: 16,
    gain_db: -2.5,
    lanes: [
      { sound: "kick", gain_db: 0, steps: Array.from({ length: 32 }, (_, i) => (i % 8 === 0 ? 120 : 0)) },
      { sound: "snare", gain_db: -1, steps: Array.from({ length: 32 }, (_, i) => (i % 8 === 4 ? 100 : 0)) },
    ],
    ...overrides,
  };
}

function findItem(rows: MenuRow[], id: string): MenuItem {
  for (const r of rows) {
    if (r.kind === "item" && r.item.id === id) return r.item;
    if (r.kind === "choices") {
      const hit = r.items.find((it) => it.id === id);
      if (hit) return hit;
    }
  }
  throw new Error(`menu item "${id}" not found`);
}

function choicesRows(rows: MenuRow[]) {
  return rows.filter((r): r is Extract<MenuRow, { kind: "choices" }> => r.kind === "choices");
}

async function execAction(engine: MockEngine, action: MenuAction): Promise<number | undefined> {
  if (action.kind === "cmds") {
    let lastId: number | undefined;
    for (const [cmd, args] of action.cmds) {
      const res = await engine.request<{ clip_id?: number } | null>(cmd, args);
      if (res && typeof res.clip_id === "number") lastId = res.clip_id;
    }
    return lastId;
  }
  if (action.kind === "copy-drums") {
    const added = await engine.request<{ clip_id: number }>("drums.add", action.add);
    await engine.request("drums.set", { clip_id: added.clip_id, ...action.set });
    return added.clip_id;
  }
  return action.kind === "edit-drums" ? action.clipId : undefined;
}

describe("fadePresets", () => {
  it("computes 0, 10 ms, 100 ms, and 1 beat in integer frames across sample rates", () => {
    expect(fadePresets(makeProject({ sample_rate: 48000, tempo_bpm: 120, time_signature: [4, 4] }))).toEqual([
      { label: "none", frames: 0 },
      { label: "10 ms", frames: 480 },
      { label: "100 ms", frames: 4800 },
      { label: "beat", frames: 24000 },
    ]);

    expect(fadePresets(makeProject({ sample_rate: 44100, tempo_bpm: 120, time_signature: [4, 4] }))).toEqual([
      { label: "none", frames: 0 },
      { label: "10 ms", frames: 441 },
      { label: "100 ms", frames: 4410 },
      { label: "beat", frames: 22050 },
    ]);

    expect(fadePresets(makeProject({ sample_rate: 22050, tempo_bpm: 120, time_signature: [4, 4] }))).toEqual([
      { label: "none", frames: 0 },
      { label: "10 ms", frames: 221 },
      { label: "100 ms", frames: 2205 },
      { label: "beat", frames: 11025 },
    ]);
  });

  it("rounds beat length for non-integer tempos and non-4/4 time signatures", () => {
    const p130 = makeProject({ sample_rate: 48000, tempo_bpm: 130, time_signature: [4, 4] });
    expect(fadePresets(p130).map((f) => f.label)).toEqual(["none", "10 ms", "100 ms", "beat"]);
    expect(fadePresets(p130)[3].frames).toBe(Math.round((48000 * 60) / 130)); // 22154

    const p68 = makeProject({ sample_rate: 48000, tempo_bpm: 120, time_signature: [6, 8] });
    expect(fadePresets(p68)[3].frames).toBe(12000); // eighth-note beat
  });
});

describe("audioClipMenu", () => {
  const p = makeProject(); // 48 kHz, 120 BPM, 4/4 -> beat = 24000 frames

  describe("Split here", () => {
    const c = makeClip({ start: 96000, length: 384000 }); // [96000, 480000)

    it("snaps down and up to the grid inside the clip", () => {
      const down = findItem(audioClipMenu(p, c, 124000, 24000, EN_TEXT), "split");
      expect(down.disabled).toBe(false);
      expect(down.action).toEqual({ kind: "cmds", cmds: [["clip.split", { clip_id: c.id, at: 120000 }]] });

      const up = findItem(audioClipMenu(p, c, 138000, 24000, EN_TEXT), "split");
      expect(up.disabled).toBe(false);
      expect(up.action).toEqual({ kind: "cmds", cmds: [["clip.split", { clip_id: c.id, at: 144000 }]] });
    });

    it("rounds to the nearest integer frame when snap is off (snapStep = 0)", () => {
      const roundedDown = findItem(audioClipMenu(p, c, 123456.4, 0, EN_TEXT), "split");
      expect(roundedDown.disabled).toBe(false);
      expect(roundedDown.action).toEqual({ kind: "cmds", cmds: [["clip.split", { clip_id: c.id, at: 123456 }]] });

      const roundedUp = findItem(audioClipMenu(p, c, 123456.6, 0, EN_TEXT), "split");
      expect(roundedUp.disabled).toBe(false);
      expect(roundedUp.action).toEqual({ kind: "cmds", cmds: [["clip.split", { clip_id: c.id, at: 123457 }]] });
    });

    it("disables split when the snapped point lands on clip start or end", () => {
      const snapsToStart = findItem(audioClipMenu(p, c, 100000, 24000, EN_TEXT), "split");
      expect(snapsToStart.disabled).toBe(true);
      expect(snapsToStart.action).toEqual({ kind: "cmds", cmds: [["clip.split", { clip_id: c.id, at: 96000 }]] });

      const snapsToEnd = findItem(audioClipMenu(p, c, 475000, 24000, EN_TEXT), "split");
      expect(snapsToEnd.disabled).toBe(true);
      expect(snapsToEnd.action).toEqual({ kind: "cmds", cmds: [["clip.split", { clip_id: c.id, at: 480000 }]] });
    });

    it("disables split for mouse frames outside, negative, or on exact clip boundaries", () => {
      for (const frame of [-5000, 0, 50000, c.start, c.start + c.length, 600000]) {
        expect(findItem(audioClipMenu(p, c, frame, 0, EN_TEXT), "split").disabled).toBe(true);
        expect(findItem(audioClipMenu(p, c, frame, 24000, EN_TEXT), "split").disabled).toBe(true);
      }
    });

    it("disables split when no interior grid point or integer frame exists", () => {
      const shortClip = makeClip({ start: 96000, length: 10000 }); // strictly between 96000 and 120000
      expect(findItem(audioClipMenu(p, shortClip, 101000, 24000, EN_TEXT), "split").disabled).toBe(true);

      const oneFrame = makeClip({ start: 96000, length: 1 });
      expect(findItem(audioClipMenu(p, oneFrame, 96000.4, 0, EN_TEXT), "split").disabled).toBe(true);
      expect(findItem(audioClipMenu(p, oneFrame, 96000.6, 0, EN_TEXT), "split").disabled).toBe(true);
    });
  });

  describe("Fade in / Fade out presets", () => {
    it("emits frame payloads, uses MenuText labels, and checks only the matching preset", () => {
      const presets = fadePresets(p);
      for (const [idx, preset] of presets.entries()) {
        const c = makeClip({ fade_in: preset.frames, fade_out: 0 });
        const [fadeInRow, fadeOutRow] = choicesRows(audioClipMenu(p, c, 200000, 24000, EN_TEXT));

        expect(fadeInRow.label).toBe(EN_TEXT.fadeIn);
        expect(fadeInRow.items.map((it) => it.label)).toEqual([EN_TEXT.fadeNone, "10 ms", "100 ms", EN_TEXT.fadeBeat]);
        expect(fadeInRow.items.map((it) => it.checked)).toEqual(presets.map((_, i) => i === idx));
        expect(fadeInRow.items[idx].action).toEqual({
          kind: "cmds",
          cmds: [["clip.set", { clip_id: c.id, fade_in: preset.frames }]],
        });

        expect(fadeOutRow.label).toBe(EN_TEXT.fadeOut);
        expect(fadeOutRow.items.map((it) => it.checked)).toEqual([true, false, false, false]);
      }
    });

    it("leaves all fade choices unchecked for custom lengths and tracks fade_in / fade_out independently", () => {
      const custom = makeClip({ fade_in: 1234, fade_out: 9999 });
      const [fadeInCustom, fadeOutCustom] = choicesRows(audioClipMenu(p, custom, 200000, 24000, EN_TEXT));
      expect(fadeInCustom.items.every((it) => it.checked === false)).toBe(true);
      expect(fadeOutCustom.items.every((it) => it.checked === false)).toBe(true);

      const mixed = makeClip({ fade_in: 480, fade_out: 24000 });
      const [fadeInMixed, fadeOutMixed] = choicesRows(audioClipMenu(p, mixed, 200000, 24000, EN_TEXT));
      expect(fadeInMixed.items.map((it) => it.checked)).toEqual([false, true, false, false]);
      expect(fadeOutMixed.items.map((it) => it.checked)).toEqual([false, false, false, true]);
      expect(fadeOutMixed.items[3].action).toEqual({
        kind: "cmds",
        cmds: [["clip.set", { clip_id: mixed.id, fade_out: 24000 }]],
      });
    });

    it("recalculates fade preset frames for non-default sample rate, tempo, and time signature", () => {
      const customProject = makeProject({ sample_rate: 44100, tempo_bpm: 130, time_signature: [6, 8] });
      const beatFrames = Math.round(((44100 * 60) / 130) * (4 / 8)); // 10177
      const c = makeClip({ fade_in: 441, fade_out: beatFrames });
      const [fadeInRow, fadeOutRow] = choicesRows(audioClipMenu(customProject, c, 200000, 0, EN_TEXT));

      expect(fadeInRow.items.map((it) => it.action)).toEqual([
        { kind: "cmds", cmds: [["clip.set", { clip_id: c.id, fade_in: 0 }]] },
        { kind: "cmds", cmds: [["clip.set", { clip_id: c.id, fade_in: 441 }]] },
        { kind: "cmds", cmds: [["clip.set", { clip_id: c.id, fade_in: 4410 }]] },
        { kind: "cmds", cmds: [["clip.set", { clip_id: c.id, fade_in: beatFrames }]] },
      ]);
      expect(fadeInRow.items.map((it) => it.checked)).toEqual([false, true, false, false]);
      expect(fadeOutRow.items.map((it) => it.checked)).toEqual([false, false, false, true]);
    });
  });

  describe("Reverse, Duplicate after, Delete, layout, and i18n", () => {
    it("toggles reverse both ways and reflects checked state", () => {
      const forward = findItem(audioClipMenu(p, makeClip({ reverse: false }), 200000, 24000, EN_TEXT), "reverse");
      expect(forward.checked).toBe(false);
      expect(forward.action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, reverse: true }]] });

      const reversed = findItem(audioClipMenu(p, makeClip({ reverse: true }), 200000, 24000, EN_TEXT), "reverse");
      expect(reversed.checked).toBe(true);
      expect(reversed.action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, reverse: false }]] });
    });

    it("duplicates immediately after the clip and marks delete as danger", () => {
      const c = makeClip({ start: 120000, length: 72000 });
      const rows = audioClipMenu(p, c, 150000, 24000, EN_TEXT);

      const dup = findItem(rows, "duplicate");
      expect(dup.action).toEqual({ kind: "cmds", cmds: [["clip.duplicate", { clip_id: c.id, start: 192000 }]] });

      const del = findItem(rows, "delete");
      expect(del.danger).toBe(true);
      expect(del.action).toEqual({ kind: "cmds", cmds: [["clip.delete", { clip_id: c.id }]] });
    });

    it("produces the expected row and separator order and passes MenuText through (EN & TR)", () => {
      const c = makeClip();
      const rows = audioClipMenu(p, c, 200000, 24000, EN_TEXT);
      expect(rows.map((r) => (r.kind === "item" ? `item:${r.item.id}` : r.kind))).toEqual([
        "item:split",
        "item:duplicate",
        "item:reverse",
        "sep",
        "choices",
        "choices",
        "sep",
        "choices",
        "sep",
        "item:delete",
      ]);

      try {
        applyLang("tr");
        const trRows = audioClipMenu(p, c, 200000, 24000, S);
        expect(findItem(trRows, "split").label).toBe("Buradan böl");
        expect(findItem(trRows, "duplicate").label).toBe("Arkasına kopyala");
        expect(findItem(trRows, "reverse").label).toBe("Ters çevir");
        expect(findItem(trRows, "delete").label).toBe("Sil");
        const [fadeIn, fadeOut, gain] = choicesRows(trRows);
        expect(fadeIn.label).toBe("Fade in");
        expect(fadeOut.label).toBe("Fade out");
        expect(fadeIn.items[0].label).toBe("yok");
        expect(fadeIn.items[3].label).toBe("1 vuruş");
        expect(gain.items.map((it) => it.label)).toEqual(["−3 dB", "+3 dB"]);
      } finally {
        applyLang("en");
      }
    });
  });

  describe("Gain −3 / +3", () => {
    const gainRow = (gain_db: number) => choicesRows(audioClipMenu(p, makeClip({ gain_db }), 200000, 24000, EN_TEXT))[2];

    it("formats positive, zero (including -0.01), and negative gain labels", () => {
      expect(gainRow(0).label).toBe("0.0 dB");
      expect(gainRow(-0).label).toBe("0.0 dB");
      expect(gainRow(-0.01).label).toBe("0.0 dB");
      expect(gainRow(0.01).label).toBe("0.0 dB");
      expect(gainRow(3.5).label).toBe("+3.5 dB");
      expect(gainRow(-6.25).label).toBe("-6.3 dB");
      expect(gainRow(-0.05).label).toBe("-0.1 dB");
      expect(gainRow(-96).label).toBe("-96.0 dB");
      expect(gainRow(24).label).toBe("+24.0 dB");
    });

    it("steps by ±3 dB and clamps to [-96, 24] while keeping buttons enabled", () => {
      const mid = gainRow(0);
      expect(mid.items[0].action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, gain_db: -3 }]] });
      expect(mid.items[1].action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, gain_db: 3 }]] });

      const nearMin = gainRow(-94);
      expect(nearMin.items[0].action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, gain_db: -96 }]] });
      expect(nearMin.items[1].action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, gain_db: -91 }]] });

      const atMin = gainRow(-96);
      expect(atMin.items[0].disabled).toBeUndefined();
      expect(atMin.items[0].action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, gain_db: -96 }]] });
      expect(atMin.items[1].action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, gain_db: -93 }]] });

      const nearMax = gainRow(22);
      expect(nearMax.items[0].action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, gain_db: 19 }]] });
      expect(nearMax.items[1].action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, gain_db: 24 }]] });

      const atMax = gainRow(24);
      expect(atMax.items[1].disabled).toBeUndefined();
      expect(atMax.items[0].action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, gain_db: 21 }]] });
      expect(atMax.items[1].action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, gain_db: 24 }]] });
    });

    it("clamps out-of-range initial gain_db values back into [-96, 24]", () => {
      const tooLow = gainRow(-120);
      expect(tooLow.items[0].action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, gain_db: -96 }]] });
      expect(tooLow.items[1].action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, gain_db: -96 }]] });

      const tooHigh = gainRow(100);
      expect(tooHigh.items[0].action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, gain_db: 24 }]] });
      expect(tooHigh.items[1].action).toEqual({ kind: "cmds", cmds: [["clip.set", { clip_id: 10, gain_db: 24 }]] });
    });
  });
});

describe("drumClipMenu", () => {
  it("builds edit, duplicate, separator, and danger delete rows", () => {
    const p = makeProject();
    const d = makeDrum();
    const rows = drumClipMenu(p, 5, d, EN_TEXT);

    expect(rows.map((r) => (r.kind === "item" ? `item:${r.item.id}` : r.kind))).toEqual([
      "item:edit",
      "item:duplicate",
      "sep",
      "item:delete",
    ]);

    expect(findItem(rows, "edit")).toEqual({
      id: "edit",
      label: EN_TEXT.editPattern,
      action: { kind: "edit-drums", clipId: d.id },
    });

    expect(findItem(rows, "delete")).toEqual({
      id: "delete",
      label: EN_TEXT.delete,
      action: { kind: "cmds", cmds: [["drums.delete", { clip_id: d.id }]] },
      danger: true,
    });
  });

  it("places duplicate right after the clip across tempos, time signatures, and bar counts", () => {
    const cases: { project: Project; bars: number; steps_per_bar: number; start: number }[] = [
      { project: makeProject({ sample_rate: 48000, tempo_bpm: 120, time_signature: [4, 4] }), bars: 2, steps_per_bar: 16, start: 96000 },
      { project: makeProject({ sample_rate: 48000, tempo_bpm: 130, time_signature: [4, 4] }), bars: 1, steps_per_bar: 16, start: 0 },
      { project: makeProject({ sample_rate: 44100, tempo_bpm: 95, time_signature: [3, 4] }), bars: 4, steps_per_bar: 12, start: 44100 },
      { project: makeProject({ sample_rate: 48000, tempo_bpm: 120, time_signature: [6, 8] }), bars: 3, steps_per_bar: 12, start: 72000 },
    ];

    for (const tc of cases) {
      const d = makeDrum({
        start: tc.start,
        bars: tc.bars,
        steps_per_bar: tc.steps_per_bar,
        gain_db: -3.5,
        lanes: [{ sound: "kick", gain_db: 1.5, steps: Array.from({ length: tc.bars * tc.steps_per_bar }, (_, i) => (i === 0 ? 127 : 0)) }],
      });
      const dup = findItem(drumClipMenu(tc.project, 7, d, EN_TEXT), "duplicate");
      expect(dup.action).toEqual({
        kind: "copy-drums",
        add: {
          track_id: 7,
          start: tc.start + drumLength(tc.project, d),
          bars: tc.bars,
          steps_per_bar: tc.steps_per_bar,
        },
        set: {
          lanes: d.lanes,
          gain_db: -3.5,
        },
      });
    }
  });

  it("deep-clones lanes so mutating the source clip does not affect the menu action", () => {
    const p = makeProject();
    const d = makeDrum();
    const dup = findItem(drumClipMenu(p, 5, d, EN_TEXT), "duplicate");
    expect(dup.action.kind).toBe("copy-drums");
    if (dup.action.kind !== "copy-drums") return;

    const actionLanes = dup.action.set.lanes as DrumClip["lanes"];
    expect(actionLanes).not.toBe(d.lanes);
    expect(actionLanes[0]).not.toBe(d.lanes[0]);
    expect(actionLanes[0].steps).not.toBe(d.lanes[0].steps);

    d.lanes[0].steps[0] = 0;
    d.lanes[0].gain_db = -12;
    d.lanes.push({ sound: "clap", gain_db: 0, steps: new Array(32).fill(0) });

    expect(actionLanes).toHaveLength(2);
    expect(actionLanes[0].steps[0]).toBe(120);
    expect(actionLanes[0].gain_db).toBe(0);
  });
});

describe("placeMenu", () => {
  it("keeps interior positions unchanged", () => {
    expect(placeMenu(100, 120, 200, 160, 1280, 720)).toEqual({ left: 100, top: 120 });
  });

  it("preserves exact 4 px margin boundaries", () => {
    expect(placeMenu(4, 4, 200, 160, 1280, 720)).toEqual({ left: 4, top: 4 });
    expect(placeMenu(1076, 556, 200, 160, 1280, 720)).toEqual({ left: 1076, top: 556 });
  });

  it("clamps right, bottom, and bottom-right corner overflow to keep 4 px margin", () => {
    expect(placeMenu(1150, 120, 200, 160, 1280, 720)).toEqual({ left: 1076, top: 120 });
    expect(placeMenu(100, 650, 200, 160, 1280, 720)).toEqual({ left: 100, top: 556 });
    expect(placeMenu(1279, 719, 200, 160, 1280, 720)).toEqual({ left: 1076, top: 556 });
  });

  it("clamps top, left, and negative coordinates to (4, 4)", () => {
    expect(placeMenu(0, 0, 200, 160, 1280, 720)).toEqual({ left: 4, top: 4 });
    expect(placeMenu(-50, -10, 200, 160, 1280, 720)).toEqual({ left: 4, top: 4 });
    expect(placeMenu(2, 3, 200, 160, 1280, 720)).toEqual({ left: 4, top: 4 });
  });

  it("pins top-left to (4, 4) when the viewport is smaller than the menu", () => {
    expect(placeMenu(50, 50, 300, 400, 200, 200)).toEqual({ left: 4, top: 4 });
    expect(placeMenu(0, 0, 300, 400, 200, 200)).toEqual({ left: 4, top: 4 });
  });
});

describe("?demo right-click integration against MockEngine", () => {
  const defaultView: View = { start: 0, fpp: 400, trackHeight: 84 }; // matches web/src/store.ts

  it("misses clips in bar 1 and hits Guitar and Drums clips in bar 2+", () => {
    const p = demoProject();
    const guitarY = RULER + 42;
    const drumsY = RULER + 2 * defaultView.trackHeight + 42;

    // Bar 1 is [0, 96000) frames = [0, 240) px at fpp = 400.
    expect(hitTest(p, defaultView, 120, guitarY)).toEqual({ kind: "lane", track: 0 });
    expect(hitTest(p, defaultView, 120, drumsY)).toEqual({ kind: "lane", track: 2 });

    // Bar 2 starts at x = 240 px; x = 360 px is frame 144000 (bar 2, beat 3).
    expect(hitTest(p, defaultView, 360, guitarY)).toEqual({ kind: "clip", track: 0, clipId: p.tracks[0].clips[0].id });
    expect(hitTest(p, defaultView, 360, drumsY)).toEqual({ kind: "drum", track: 2, clipId: p.tracks[2].drums[0].id });
    expect(xToFrame(360, defaultView)).toBe(144000);
  });

  it("executes every audio clip context menu action cleanly on MockEngine", async () => {
    const engine = new MockEngine(false);
    const step = snapFrames("beat", engine.project); // 24000
    const guitarY = RULER + 42;

    const openGuitarMenu = (x: number) => {
      const hit = hitTest(engine.project, defaultView, x, guitarY);
      expect(hit.kind).toBe("clip");
      if (hit.kind !== "clip") throw new Error("expected clip hit");
      const clip = engine.project.tracks[hit.track].clips.find((c) => c.id === hit.clipId)!;
      return { clip, rows: audioClipMenu(engine.project, clip, xToFrame(x, defaultView), step, EN_TEXT) };
    };

    // Fade in & fade out presets
    for (const label of ["10 ms", "100 ms", "beat", "none"] as const) {
      const { rows } = openGuitarMenu(360);
      await execAction(engine, findItem(rows, `fade_in-${label}`).action);
      await execAction(engine, findItem(rows, `fade_out-${label}`).action);
      const expected = fadePresets(engine.project).find((f) => f.label === label)!.frames;
      expect(engine.project.tracks[0].clips[0].fade_in).toBe(expected);
      expect(engine.project.tracks[0].clips[0].fade_out).toBe(expected);
    }

    // Reverse toggle on and back off
    await execAction(engine, findItem(openGuitarMenu(360).rows, "reverse").action);
    expect(engine.project.tracks[0].clips[0].reverse).toBe(true);
    expect(findItem(openGuitarMenu(360).rows, "reverse").checked).toBe(true);
    await execAction(engine, findItem(openGuitarMenu(360).rows, "reverse").action);
    expect(engine.project.tracks[0].clips[0].reverse).toBe(false);

    // Gain -3 dB and +3 dB
    await execAction(engine, findItem(openGuitarMenu(360).rows, "gain-down").action);
    expect(engine.project.tracks[0].clips[0].gain_db).toBe(-3);
    await execAction(engine, findItem(openGuitarMenu(360).rows, "gain-up").action);
    expect(engine.project.tracks[0].clips[0].gain_db).toBe(0);

    // Duplicate after
    const orig = { ...engine.project.tracks[0].clips[0] };
    const dupId = await execAction(engine, findItem(openGuitarMenu(360).rows, "duplicate").action);
    expect(engine.project.tracks[0].clips).toHaveLength(2);
    const dupClip = engine.project.tracks[0].clips.find((c) => c.id === dupId)!;
    expect(dupClip.start).toBe(orig.start + orig.length);
    expect(dupClip.length).toBe(orig.length);

    // Split here at x = 365 px (frame 146000 -> snaps to 144000)
    const rightId = await execAction(engine, findItem(openGuitarMenu(365).rows, "split").action);
    expect(engine.project.tracks[0].clips).toHaveLength(3);
    const leftClip = engine.project.tracks[0].clips.find((c) => c.id === orig.id)!;
    const rightClip = engine.project.tracks[0].clips.find((c) => c.id === rightId)!;
    expect(leftClip.length).toBe(144000 - orig.start);
    expect(rightClip.start).toBe(144000);
    expect(rightClip.length).toBe(orig.start + orig.length - 144000);

    // Delete the split right half
    const rightMenu = audioClipMenu(engine.project, rightClip, rightClip.start + 24000, step, EN_TEXT);
    await execAction(engine, findItem(rightMenu, "delete").action);
    expect(engine.project.tracks[0].clips.some((c) => c.id === rightId)).toBe(false);
    expect(engine.project.tracks[0].clips).toHaveLength(2);
  });

  it("executes drum clip context menu actions cleanly on MockEngine", async () => {
    const engine = new MockEngine(false);
    const drumsY = RULER + 2 * defaultView.trackHeight + 42;

    const hit = hitTest(engine.project, defaultView, 360, drumsY);
    expect(hit.kind).toBe("drum");
    if (hit.kind !== "drum") return;

    const track = engine.project.tracks[hit.track];
    const orig = track.drums.find((d) => d.id === hit.clipId)!;
    await engine.request("drums.set", { clip_id: orig.id, gain_db: -4.5 });
    const updatedOrig = engine.project.tracks[hit.track].drums.find((d) => d.id === orig.id)!;
    const rows = drumClipMenu(engine.project, track.id, updatedOrig, EN_TEXT);

    expect(findItem(rows, "edit").action).toEqual({ kind: "edit-drums", clipId: orig.id });

    // Duplicate after (drums.add + drums.set)
    const copyId = await execAction(engine, findItem(rows, "duplicate").action);
    const drums = engine.project.tracks[hit.track].drums;
    expect(drums).toHaveLength(2);
    const copy = drums.find((d) => d.id === copyId)!;
    expect(copy.start).toBe(updatedOrig.start + drumLength(engine.project, updatedOrig)); // 288000
    expect(copy.bars).toBe(updatedOrig.bars);
    expect(copy.steps_per_bar).toBe(updatedOrig.steps_per_bar);
    expect(copy.gain_db).toBe(-4.5);
    expect(copy.lanes).toEqual(updatedOrig.lanes);

    // Delete the duplicated drum clip
    const copyRows = drumClipMenu(engine.project, track.id, copy, EN_TEXT);
    await execAction(engine, findItem(copyRows, "delete").action);
    expect(engine.project.tracks[hit.track].drums).toHaveLength(1);
    expect(engine.project.tracks[hit.track].drums[0].id).toBe(orig.id);
  });
});
