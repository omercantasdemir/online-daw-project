// What the right-click menu on a timeline clip offers. Pure, so it can be tested without a page:
// the component only draws these items and runs their commands.

import { type Clip, type DrumClip, type Project, drumLength, framesPerBeat } from "@/engine/protocol";
import { snapTo } from "@/lib/audio-math";

export type Cmd = [cmd: string, args: Record<string, unknown>];

export type MenuAction =
  /** Commands sent one after the other. */
  | { kind: "cmds"; cmds: Cmd[]; then?: () => void }
  /** Copy a drum clip: `drums.add` gives the new id, then `drums.set` copies the pattern. */
  | { kind: "copy-drums"; add: Record<string, unknown>; set: Record<string, unknown> }
  /** Select the clip and show the Drums tab. */
  | { kind: "edit-drums"; clipId: number }
  /** Something the page does itself. */
  | { kind: "call"; run: () => void };

export interface MenuItem {
  id: string;
  label: string;
  action: MenuAction;
  disabled?: boolean;
  /** A setting that's on now (reverse, the current fade). */
  checked?: boolean;
  danger?: boolean;
}

/** A row of small choices (fade presets) or a single entry. */
export type MenuRow = { kind: "item"; item: MenuItem } | { kind: "choices"; label: string; items: MenuItem[] } | { kind: "sep" };

export interface MenuText {
  splitHere: string;
  duplicate: string;
  reverse: string;
  fadeIn: string;
  fadeOut: string;
  fadeNone: string;
  fadeBeat: string;
  gainDown: string;
  gainUp: string;
  delete: string;
  editPattern: string;
  takes: string;
}

/** Fade lengths offered: none, 10 ms, 100 ms, one beat. */
export function fadePresets(p: Project): { label: "none" | "10 ms" | "100 ms" | "beat"; frames: number }[] {
  return [
    { label: "none", frames: 0 },
    { label: "10 ms", frames: Math.round(p.sample_rate * 0.01) },
    { label: "100 ms", frames: Math.round(p.sample_rate * 0.1) },
    { label: "beat", frames: Math.round(framesPerBeat(p)) },
  ];
}

const MIN_GAIN_DB = -96;
const MAX_GAIN_DB = 24;

function clampGain(db: number): number {
  return Math.max(MIN_GAIN_DB, Math.min(MAX_GAIN_DB, db));
}

function formatGain(db: number): string {
  const s = db.toFixed(1);
  if (s === "0.0" || s === "-0.0") return "0.0 dB";
  return `${db > 0 ? "+" : ""}${s} dB`;
}

export function audioClipMenu(p: Project, c: Clip, mouseFrame: number, snapStep: number, t: MenuText): MenuRow[] {
  const at = snapTo(mouseFrame, snapStep);
  const canSplit = at > c.start && at < c.start + c.length;
  const set = (id: string, label: string, args: Record<string, unknown>, extra: Partial<MenuItem> = {}): MenuItem => ({
    id,
    label,
    action: { kind: "cmds", cmds: [["clip.set", { clip_id: c.id, ...args }]] },
    ...extra,
  });
  const fades = (which: "fade_in" | "fade_out"): MenuItem[] =>
    fadePresets(p).map((f) => ({
      ...set(`${which}-${f.label}`, f.label === "none" ? t.fadeNone : f.label === "beat" ? t.fadeBeat : f.label, { [which]: f.frames }),
      checked: c[which] === f.frames,
    }));
  const takes = c.takes ?? [];
  return [
    ...(takes.length > 1
      ? ([
          {
            kind: "choices",
            label: t.takes,
            items: takes.map((_, i) => ({ id: `take-${i}`, label: String(i + 1), action: { kind: "cmds", cmds: [["clip.take", { clip_id: c.id, take: i }]] }, checked: (c.take ?? 0) === i })),
          },
          { kind: "sep" },
        ] satisfies MenuRow[])
      : []),
    { kind: "item", item: { id: "split", label: t.splitHere, action: { kind: "cmds", cmds: [["clip.split", { clip_id: c.id, at }]] }, disabled: !canSplit } },
    { kind: "item", item: { id: "duplicate", label: t.duplicate, action: { kind: "cmds", cmds: [["clip.duplicate", { clip_id: c.id, start: c.start + c.length }]] } } },
    { kind: "item", item: set("reverse", t.reverse, { reverse: !c.reverse }, { checked: c.reverse }) },
    { kind: "sep" },
    { kind: "choices", label: t.fadeIn, items: fades("fade_in") },
    { kind: "choices", label: t.fadeOut, items: fades("fade_out") },
    { kind: "sep" },
    {
      kind: "choices",
      label: formatGain(c.gain_db),
      items: [set("gain-down", t.gainDown, { gain_db: clampGain(c.gain_db - 3) }), set("gain-up", t.gainUp, { gain_db: clampGain(c.gain_db + 3) })],
    },
    { kind: "sep" },
    { kind: "item", item: { id: "delete", label: t.delete, action: { kind: "cmds", cmds: [["clip.delete", { clip_id: c.id }]] }, danger: true } },
  ];
}

export interface TrackMenuText {
  rename: string;
  moveUp: string;
  moveDown: string;
  deleteTrack: string;
  clearLine: { volume: string; pan: string };
}

/** The track header's ⋯ menu. */
export function trackMenu(p: Project, index: number, t: TrackMenuText, rename: () => void, deleted: (name: string) => void): MenuRow[] {
  const track = p.tracks[index];
  const item = (id: string, label: string, cmd: Cmd, extra: Partial<MenuItem> = {}): MenuRow => ({ kind: "item", item: { id, label, action: { kind: "cmds", cmds: [cmd] }, ...extra } });
  const lines = (["volume", "pan"] as const).filter((k) => (track.automation?.[k].length ?? 0) > 0);
  return [
    { kind: "item", item: { id: "rename", label: t.rename, action: { kind: "call", run: rename } } },
    item("up", t.moveUp, ["track.move", { track_id: track.id, index: index - 1 }], { disabled: index === 0 }),
    item("down", t.moveDown, ["track.move", { track_id: track.id, index: index + 1 }], { disabled: index === p.tracks.length - 1 }),
    ...lines.map((k) => item(`clear-${k}`, t.clearLine[k], ["track.automation", { track_id: track.id, [k]: [] }])),
    { kind: "sep" },
    {
      kind: "item",
      item: { id: "delete", label: t.deleteTrack, action: { kind: "cmds", cmds: [["track.delete", { track_id: track.id }]], then: () => deleted(track.name) }, danger: true },
    },
  ];
}

export function drumClipMenu(p: Project, trackId: number, d: DrumClip, t: MenuText): MenuRow[] {
  return [
    { kind: "item", item: { id: "edit", label: t.editPattern, action: { kind: "edit-drums", clipId: d.id } } },
    {
      kind: "item",
      item: {
        id: "duplicate",
        label: t.duplicate,
        action: {
          kind: "copy-drums",
          add: { track_id: trackId, start: d.start + drumLength(p, d), bars: d.bars, steps_per_bar: d.steps_per_bar },
          set: { lanes: d.lanes.map((l) => ({ ...l, steps: [...l.steps] })), gain_db: d.gain_db },
        },
      },
    },
    { kind: "sep" },
    { kind: "item", item: { id: "delete", label: t.delete, action: { kind: "cmds", cmds: [["drums.delete", { clip_id: d.id }]] }, danger: true } },
  ];
}

/** Keeps a menu of `w`×`h` inside the window when opened at (x, y). */
export function placeMenu(x: number, y: number, w: number, h: number, vw: number, vh: number): { left: number; top: number } {
  return {
    left: Math.max(4, Math.min(x, vw - w - 4)),
    top: Math.max(4, Math.min(y, vh - h - 4)),
  };
}
