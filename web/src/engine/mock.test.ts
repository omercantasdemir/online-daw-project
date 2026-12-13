import { describe, expect, it } from "vitest";
import { MockEngine } from "./mock";
import type { EngineEvent, Project } from "./protocol";

function setup() {
  const m = new MockEngine(false);
  let project: Project | null = null;
  const events: EngineEvent[] = [];
  m.onEvent((e) => {
    events.push(e);
    if (e.event === "project") project = e.project;
  });
  return { m, events, last: () => project! };
}

describe("mock engine", () => {
  it("splits, trims, undoes and redoes like the engine", async () => {
    const { m, last } = setup();
    await m.request("hello", { token: "mock" });
    const clip = m.project.tracks[0].clips[0]; // 96000 + 384000
    const { clip_id } = await m.request<{ clip_id: number }>("clip.split", { clip_id: clip.id, at: 200000 });
    const [a, b] = last().tracks[0].clips;
    expect([a.length, b.id, b.start, b.offset, b.length]).toEqual([104000, clip_id, 200000, 104000, 280000]);
    await expect(m.request("clip.trim", { clip_id: b.id, start: 200000, end: 999999 })).rejects.toThrow("past the recording");
    await m.request("edit.undo");
    expect(last().tracks[0].clips).toHaveLength(1);
    await m.request("edit.redo");
    expect(last().tracks[0].clips).toHaveLength(2);
  });

  it("runs the transport, loops and records a take", async () => {
    const { m, last, events } = setup();
    await m.request("transport.loop", { start: 0, end: 48000, enabled: true });
    await m.request("transport.play");
    m.tick(1.25);
    const st = events.filter((e) => e.event === "status").pop() as { position: number };
    expect(st.position).toBe(12000);
    await m.request("transport.stop");
    await expect(m.request("transport.record")).rejects.toThrow("arm a track");
    await m.request("track.set", { track_id: m.project.tracks[0].id, armed: true });
    await expect(m.request("transport.record")).rejects.toThrow("audio device");
    await m.request("devices.open", { buffer_frames: 64 });
    await m.request("transport.locate", { frame: 48000 * 20 });
    await m.request("transport.record");
    m.tick(2);
    await m.request("transport.stop");
    const take = last().tracks[0].clips.at(-1)!;
    expect([take.start, take.length]).toEqual([48000 * 20, 96000]);
  });

  it("edits drums and effects", async () => {
    const { m, last } = setup();
    const t = m.project.tracks[2].id;
    const { clip_id } = await m.request<{ clip_id: number }>("drums.add", { track_id: t, bars: 1 });
    await m.request("drums.set", { clip_id, bars: 2, steps_per_bar: 8 });
    expect(last().tracks[2].drums.find((d) => d.id === clip_id)!.lanes[0].steps).toHaveLength(16);
    await m.request("fx.add", { track_id: t, effect: { type: "reverb", size: 0.5, damping: 0.5, mix: 0.2 } });
    await m.request("fx.set", { track_id: t, index: 0, effect: { type: "reverb", size: 0.9, damping: 0.5, mix: 0.2, bypass: true } });
    expect(last().tracks[2].fx[0]).toMatchObject({ size: 0.9, bypass: true });
    const peaks = await m.request<{ peaks: number[] }>("media.peaks", { media: "demo-guitar.wav", frames_per_peak: 4096 });
    expect(peaks.peaks.length).toBe(Math.ceil((48000 * 8) / 4096) * 2);
  });
});
