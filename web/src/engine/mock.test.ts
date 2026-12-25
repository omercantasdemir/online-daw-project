import { describe, expect, it, vi } from "vitest";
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

  it("counts in, then keeps every pass of a loop recording", async () => {
    const { m, last, events } = setup();
    await m.request("track.set", { track_id: m.project.tracks[1].id, armed: true });
    await m.request("devices.open", {});
    await m.request("transport.loop", { start: 48000, end: 96000, enabled: true });
    await m.request("transport.locate", { frame: 60000 });
    await m.request("transport.record", { count_in: 1 });
    m.tick(0.5);
    expect(events.filter((e) => e.event === "status").at(-1)).toMatchObject({ count_in: 3, recording: false });
    for (let i = 0; i < 3 + 5; i++) m.tick(0.5);
    await m.request("transport.stop");
    const c = last().tracks[1].clips.at(-1)!;
    expect(c).toMatchObject({ start: 48000, length: 48000, take: 1 });
    expect(c.takes?.map((t) => t.offset)).toEqual([0, 48000, 96000]);
    await m.request("clip.take", { clip_id: c.id, take: 0 });
    await m.request("clip.stretch", { clip_id: c.id, speed: 0.5 });
    expect(last().tracks[1].clips.at(-1)).toMatchObject({ offset: 0, length: 96000, take: 0, stretch: { speed: 0.5 } });
  });

  it("saves tones, moves tracks and keeps automation", async () => {
    const { m, last } = setup();
    const [g, b] = m.project.tracks.map((t) => t.id);
    const { id } = await m.request<{ id: string }>("preset.save", { track_id: g, name: "AJFA" });
    await m.request("preset.apply", { track_id: b, id });
    expect(last().tracks[1].fx).toEqual(last().tracks[0].fx);
    await m.request("track.automation", { track_id: g, volume: [{ at: 0, value: -6 }] });
    await m.request("track.move", { track_id: g, index: 2 });
    expect(last().tracks.map((t) => t.name)).toEqual(["Bass", "Drums", "Guitar"]);
    expect(last().tracks[2].automation).toEqual({ volume: [{ at: 0, value: -6 }], pan: [] });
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

  it("signs in to Drive, pushes, lists and pulls (answers come as drive events)", async () => {
    const { m, events } = await setup();
    const drive = () => events.filter((e) => e.event === "drive");
    const wait = () => new Promise((r) => setTimeout(r, 1));

    expect(await m.request("drive.status")).toMatchObject({ client: true, signed_in: false });
    await expect(m.request("drive.push")).rejects.toThrow(/not signed in/);
    expect(await m.request("drive.login")).toEqual({ started: "login" });
    await expect(m.request("drive.list")).rejects.toThrow(/busy|not signed in/);
    await wait();
    expect(drive().at(-1)).toMatchObject({ op: "login", ok: true, status: { signed_in: true, busy: null } });

    await m.request("drive.push");
    await wait();
    expect(drive().at(-1)).toMatchObject({ op: "push", ok: true, status: { linked: true } });

    await m.request("drive.list");
    await wait();
    const list = drive().at(-1);
    expect(list).toMatchObject({ op: "list" });
    expect(list?.event === "drive" && list.op === "list" && list.result?.map((f) => f.name)).toContain("Demo");

    await m.request("drive.pull", { id: "d1", path: "/demo/Old song" });
    await wait();
    expect(drive().at(-1)).toMatchObject({ op: "pull", ok: true, result: { path: "/demo/Old song" } });
  });

  it("logs audio file drops and imports via console.info", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const { m } = setup();
      const f1 = new File([new Uint8Array([1, 2])], "riff.wav", { type: "audio/wav" });
      const f2 = new File([new Uint8Array([3, 4])], "lead.mp3", { type: "audio/mpeg" });

      m.onAudioFiles([f1, f2], 1, 96000);
      expect(info).toHaveBeenCalledWith("[mock] onAudioFiles", {
        files: ["riff.wav", "lead.mp3"],
        trackId: 1,
        startFrame: 96000,
      });

      m.onAudioFiles([f1], null, 0);
      expect(info).toHaveBeenCalledWith("[mock] onAudioFiles", {
        files: ["riff.wav"],
        trackId: null,
        startFrame: 0,
      });
    } finally {
      info.mockRestore();
    }
  });
});
