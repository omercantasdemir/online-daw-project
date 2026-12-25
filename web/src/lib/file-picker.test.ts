import { describe, expect, it, vi } from "vitest";
import { MockEngine } from "@/engine/mock";
import type { FsEntry, Listing } from "@/engine/protocol";
import {
  PICKER_DIR_PREFIX,
  PickerController,
  type PickerControllerOptions,
  type PickerKind,
  type StorageLike,
  baseName,
  crumbs,
  filterEntries,
  formatSize,
  initialCursor,
  joinPath,
  loadLastFolder,
  moveCursor,
  pickerDirKey,
  resolveEnterAction,
  resolveStartPath,
  saveLastFolder,
  selectedPath,
} from "./file-picker";

function fakeStorage(initial: Record<string, string> = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
  };
}

function mockList(engine: MockEngine) {
  return (path: string | null, exts: string[]) => engine.request<Listing>("fs.list", { path, exts });
}

function makeController(
  engine: MockEngine,
  opts: Omit<PickerControllerOptions, "list">,
) {
  return new PickerController({ ...opts, list: mockList(engine) });
}

describe("file-picker pure helpers", () => {
  it("joins paths without duplicating separators", () => {
    expect(joinPath("/", "demo", "/")).toBe("/demo");
    expect(joinPath("/demo", "Samples", "/")).toBe("/demo/Samples");
    expect(joinPath("C:\\", "Music", "\\")).toBe("C:\\Music");
    expect(joinPath("C:\\Music", "song.wav", "\\")).toBe("C:\\Music\\song.wav");
  });

  it("extracts baseName across POSIX and Windows paths", () => {
    expect(baseName("/demo/Samples")).toBe("Samples");
    expect(baseName("/demo/Samples/")).toBe("Samples");
    expect(baseName("/demo/Samples/clap.wav")).toBe("clap.wav");
    expect(baseName("/")).toBeNull();
    expect(baseName("")).toBeNull();
    expect(baseName("C:\\")).toBeNull();
    expect(baseName("C:\\Users\\Demo")).toBe("Demo");
    expect(baseName("C:\\Users\\Demo\\")).toBe("Demo");
  });

  it("formats file sizes and builds breadcrumbs", () => {
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(40_000)).toBe("39 KB");
    expect(formatSize(4_096_000)).toBe("3.9 MB");

    expect(crumbs("/demo/Samples", "/")).toEqual([
      { name: "/", path: "/" },
      { name: "demo", path: "/demo" },
      { name: "Samples", path: "/demo/Samples" },
    ]);
    expect(crumbs("C:\\Users\\Demo", "\\")).toEqual([
      { name: "C:", path: "C:\\" },
      { name: "Users", path: "C:\\Users" },
      { name: "Demo", path: "C:\\Users\\Demo" },
    ]);
  });

  it("filters entries by mode", () => {
    const entries: FsEntry[] = [
      { name: "Sub", dir: true },
      { name: "Song", dir: true, project: true },
      { name: "kick.wav", dir: false, size: 1000 },
    ];
    expect(filterEntries(entries, "file").map((e) => e.name)).toEqual(["Sub", "Song", "kick.wav"]);
    expect(filterEntries(entries, "save").map((e) => e.name)).toEqual(["Sub", "Song", "kick.wav"]);
    expect(filterEntries(entries, "dir").map((e) => e.name)).toEqual(["Sub", "Song"]);
    expect(filterEntries(entries, "project").map((e) => e.name)).toEqual(["Sub", "Song"]);
  });

  it("computes initial cursor, clamped movement, and derived selection", () => {
    const entries: FsEntry[] = [
      { name: "Samples", dir: true },
      { name: "clap.wav", dir: false },
      { name: "kick.wav", dir: false },
    ];
    expect(initialCursor([], null)).toBe(-1);
    expect(initialCursor(entries)).toBe(0);
    expect(initialCursor(entries, "kick.wav")).toBe(2);
    expect(initialCursor(entries, "missing.wav")).toBe(0);

    expect(moveCursor(-1, 0, "ArrowDown")).toBe(-1);
    expect(moveCursor(0, 3, "ArrowUp")).toBe(0);
    expect(moveCursor(0, 3, "ArrowDown")).toBe(1);
    expect(moveCursor(2, 3, "ArrowDown")).toBe(2);
    expect(moveCursor(1, 3, "End")).toBe(2);
    expect(moveCursor(2, 3, "Home")).toBe(0);

    const listing: Listing = { path: "/demo/Samples", parent: "/demo", sep: "/", entries, truncated: false, home: "/demo", roots: ["/"] };
    expect(selectedPath(listing, entries, 0, "file")).toBeNull();
    expect(selectedPath(listing, entries, 1, "file")).toBe("/demo/Samples/clap.wav");
    expect(selectedPath(listing, entries, 1, "save")).toBeNull();
  });

  it("resolves Enter actions for every mode", () => {
    const dir: FsEntry = { name: "Samples", dir: true };
    const proj: FsEntry = { name: "Old song", dir: true, project: true };
    const file: FsEntry = { name: "mix.wav", dir: false };
    const listing: Listing = { path: "/demo", parent: "/", sep: "/", entries: [dir, proj, file], truncated: false, home: "/demo", roots: ["/"] };

    expect(resolveEnterAction(undefined, listing, "file")).toEqual({ type: "none" });
    expect(resolveEnterAction(dir, listing, "file")).toEqual({ type: "open-dir", path: "/demo/Samples" });
    expect(resolveEnterAction(file, listing, "file")).toEqual({ type: "pick", path: "/demo/mix.wav" });
    expect(resolveEnterAction(proj, listing, "project")).toEqual({ type: "pick", path: "/demo/Old song" });
    expect(resolveEnterAction(dir, listing, "project")).toEqual({ type: "open-dir", path: "/demo/Samples" });
    expect(resolveEnterAction(dir, listing, "dir")).toEqual({ type: "open-dir", path: "/demo/Samples" });
    expect(resolveEnterAction(dir, listing, "save")).toEqual({ type: "open-dir", path: "/demo/Samples" });
    expect(resolveEnterAction(file, listing, "save")).toEqual({ type: "fill-name", name: "mix.wav" });
  });
});

describe("file-picker storage helpers", () => {
  it("uses daw.picker.dir.<kind> keys and prioritizes remembered over start", () => {
    const storage = fakeStorage();
    expect(PICKER_DIR_PREFIX).toBe("daw.picker.dir.");
    const kinds: PickerKind[] = ["project", "wav", "ir-nam", "bounce"];
    expect(kinds.map(pickerDirKey)).toEqual([
      "daw.picker.dir.project",
      "daw.picker.dir.wav",
      "daw.picker.dir.ir-nam",
      "daw.picker.dir.bounce",
    ]);

    expect(resolveStartPath("wav", "/demo/Samples/clap.wav", storage)).toBe("/demo/Samples/clap.wav");
    expect(resolveStartPath("wav", undefined, storage)).toBeNull();

    saveLastFolder("wav", "/demo/Samples", storage);
    expect(loadLastFolder("wav", storage)).toBe("/demo/Samples");
    expect(resolveStartPath("wav", "/demo/Demo/mix.wav", storage)).toBe("/demo/Samples");

    // No kind -> never reads or writes.
    saveLastFolder(undefined, "/demo/Samples", storage);
    expect(loadLastFolder(undefined, storage)).toBeNull();
    expect(resolveStartPath(undefined, "/demo/Tones", storage)).toBe("/demo/Tones");
  });

  it("handles failing storage gracefully", () => {
    const broken: StorageLike = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(loadLastFolder("wav", broken)).toBeNull();
    expect(() => saveLastFolder("wav", "/demo/Samples", broken)).not.toThrow();
    expect(resolveStartPath("wav", "/demo", broken)).toBe("/demo");
  });
});

describe("PickerController keyboard navigation (mock disk)", () => {
  it("navigates folders with arrows/Home/End, opens with Enter, and picks a WAV", async () => {
    const engine = new MockEngine(false);
    const storage = fakeStorage();
    const picked: string[] = [];
    const ctrl = makeController(engine, {
      mode: "file",
      kind: "wav",
      exts: ["wav"],
      storage,
      onPick: (p) => picked.push(p),
    });

    await ctrl.open();
    // /demo entries: Demo, Old song, Samples, Tones
    expect(ctrl.state.list?.path).toBe("/demo");
    expect(ctrl.state.shown.map((e) => e.name)).toEqual(["Demo", "Old song", "Samples", "Tones"]);
    expect(ctrl.state.activeIndex).toBe(0);
    expect(ctrl.state.selected).toBeNull();
    expect(ctrl.state.canPick).toBe(false);

    // Clamp at top
    ctrl.handleKey({ key: "ArrowUp" });
    expect(ctrl.state.activeIndex).toBe(0);

    // Move to Samples (index 2)
    ctrl.handleKey({ key: "ArrowDown" });
    ctrl.handleKey({ key: "ArrowDown" });
    expect(ctrl.state.shown[ctrl.state.activeIndex].name).toBe("Samples");

    // End / Home
    ctrl.handleKey({ key: "End" });
    expect(ctrl.state.activeIndex).toBe(3);
    ctrl.handleKey({ key: "ArrowDown" });
    expect(ctrl.state.activeIndex).toBe(3);
    ctrl.handleKey({ key: "Home" });
    expect(ctrl.state.activeIndex).toBe(0);

    // Move back to Samples and press Enter to open
    ctrl.handleKey({ key: "ArrowDown" });
    ctrl.handleKey({ key: "ArrowDown" });
    const enterDir = ctrl.handleKey({ key: "Enter" });
    expect(enterDir.handled).toBe(true);
    expect(enterDir.handled && enterDir.action).toBe("open-dir");
    await enterDir.done;

    expect(ctrl.state.list?.path).toBe("/demo/Samples");
    expect(ctrl.state.shown.map((e) => e.name)).toEqual(["backing.wav", "clap.wav", "kick.wav"]);
    expect(ctrl.state.activeIndex).toBe(0);
    expect(ctrl.state.selected).toBe("/demo/Samples/backing.wav");
    expect(ctrl.state.canPick).toBe(true);

    // Move to clap.wav and pick with Enter
    ctrl.handleKey({ key: "ArrowDown" });
    expect(ctrl.state.selected).toBe("/demo/Samples/clap.wav");
    const enterFile = ctrl.handleKey({ key: "Enter" });
    expect(enterFile).toEqual({ handled: true, action: "pick", path: "/demo/Samples/clap.wav" });
    expect(picked).toEqual(["/demo/Samples/clap.wav"]);
    expect(storage.getItem("daw.picker.dir.wav")).toBe("/demo/Samples");
  });

  it("goes up with Backspace, highlights the exited folder, and stops safely at root", async () => {
    const engine = new MockEngine(false);
    const storage = fakeStorage({ "daw.picker.dir.wav": "/demo/Samples" });
    const ctrl = makeController(engine, { mode: "file", kind: "wav", exts: ["wav"], storage });

    await ctrl.open();
    expect(ctrl.state.list?.path).toBe("/demo/Samples");

    const up1 = ctrl.handleKey({ key: "Backspace" });
    expect(up1.handled && up1.action).toBe("up");
    await up1.done;
    expect(ctrl.state.list?.path).toBe("/demo");
    expect(ctrl.state.shown[ctrl.state.activeIndex]?.name).toBe("Samples");
    expect(storage.getItem("daw.picker.dir.wav")).toBe("/demo");

    const up2 = ctrl.handleKey({ key: "Backspace" });
    await up2.done;
    expect(ctrl.state.list?.path).toBe("/");
    expect(ctrl.state.shown[ctrl.state.activeIndex]?.name).toBe("demo");

    const atRoot = ctrl.handleKey({ key: "Backspace" });
    expect(atRoot).toEqual({ handled: true, action: "up", navigated: false, focusList: true });
    expect(ctrl.state.list?.path).toBe("/");
  });

  it("handles empty folders safely and restores cursor when backing out", async () => {
    const engine = new MockEngine(false);
    const storage = fakeStorage();
    const ctrl = makeController(engine, { mode: "file", start: "/demo/Demo/media", storage });

    await ctrl.open();
    expect(ctrl.state.list?.path).toBe("/demo/Demo/media");
    expect(ctrl.state.shown).toEqual([]);
    expect(ctrl.state.activeIndex).toBe(-1);

    ctrl.handleKey({ key: "ArrowDown" });
    ctrl.handleKey({ key: "ArrowUp" });
    ctrl.handleKey({ key: "Home" });
    ctrl.handleKey({ key: "End" });
    expect(ctrl.state.activeIndex).toBe(-1);
    expect(ctrl.handleKey({ key: "Enter" })).toEqual({ handled: true, action: "noop" });

    const up = ctrl.handleKey({ key: "Backspace" });
    await up.done;
    expect(ctrl.state.list?.path).toBe("/demo/Demo");
    expect(ctrl.state.shown[ctrl.state.activeIndex]?.name).toBe("media");
  });

  it("supports project, dir, and save mode Enter semantics", async () => {
    const engine = new MockEngine(false);
    const storage = fakeStorage();

    // project mode: Enter on project folder picks it and saves parent /demo
    const projPicked: string[] = [];
    const projCtrl = makeController(engine, {
      mode: "project",
      kind: "project",
      storage,
      onPick: (p) => projPicked.push(p),
    });
    await projCtrl.open();
    projCtrl.handleKey({ key: "ArrowDown" }); // Old song (project: true)
    expect(projCtrl.state.shown[projCtrl.state.activeIndex].name).toBe("Old song");
    const pickProj = projCtrl.handleKey({ key: "Enter" });
    expect(pickProj).toEqual({ handled: true, action: "pick", path: "/demo/Old song" });
    expect(projPicked).toEqual(["/demo/Old song"]);
    expect(storage.getItem("daw.picker.dir.project")).toBe("/demo");

    // project mode: Enter on regular folder opens it
    projCtrl.handleKey({ key: "ArrowDown" }); // Samples (not a project)
    const openRegular = projCtrl.handleKey({ key: "Enter" });
    expect(openRegular.handled && openRegular.action).toBe("open-dir");
    await openRegular.done;
    expect(projCtrl.state.list?.path).toBe("/demo/Samples");
    expect(projCtrl.state.shown).toEqual([]); // files hidden in project mode

    // dir mode: Enter opens folder; pick() picks current folder
    const dirPicked: string[] = [];
    const dirCtrl = makeController(engine, { mode: "dir", storage, onPick: (p) => dirPicked.push(p) });
    await dirCtrl.open();
    const enterDir = dirCtrl.handleKey({ key: "Enter" }); // Demo
    await enterDir.done;
    expect(dirCtrl.state.list?.path).toBe("/demo/Demo");
    expect(dirCtrl.state.shown.map((e) => e.name)).toEqual(["media"]); // mix.wav filtered out
    expect(dirCtrl.pick()).toBe("/demo/Demo");
    expect(dirPicked).toEqual(["/demo/Demo"]);

    // save mode: Enter on folder opens it; Enter on file fills name and requests focus on Name input
    const savePicked: string[] = [];
    const saveCtrl = makeController(engine, {
      mode: "save",
      kind: "bounce",
      exts: ["wav", "mp3"],
      start: "/demo/Demo",
      defaultName: "out.wav",
      storage,
      onPick: (p) => savePicked.push(p),
    });
    await saveCtrl.open();
    expect(saveCtrl.state.shown.map((e) => e.name)).toEqual(["media", "mix.wav"]);
    saveCtrl.handleKey({ key: "ArrowDown" }); // mix.wav
    const fill = saveCtrl.handleKey({ key: "Enter" });
    expect(fill).toEqual({ handled: true, action: "fill-name", name: "mix.wav", focusName: true });
    expect(saveCtrl.state.name).toBe("mix.wav");
    expect(saveCtrl.state.savePath).toBe("/demo/Demo/mix.wav");
    expect(savePicked).toEqual([]);

    // Confirming from Name input (second Enter -> pick())
    expect(saveCtrl.pick()).toBe("/demo/Demo/mix.wav");
    expect(savePicked).toEqual(["/demo/Demo/mix.wav"]);
    expect(storage.getItem("daw.picker.dir.bounce")).toBe("/demo/Demo");
  });

  it("isolates inputs, buttons, and modifier keys, while Escape always closes", async () => {
    const engine = new MockEngine(false);
    const closed = vi.fn();
    const picked = vi.fn();
    const ctrl = makeController(engine, {
      mode: "file",
      exts: ["wav"],
      start: "/demo/Samples",
      storage: fakeStorage(),
      onPick: picked,
      onClose: closed,
    });
    await ctrl.open();

    // Modifier keys ignored
    expect(ctrl.handleKey({ key: "ArrowDown", ctrlKey: true })).toEqual({ handled: false });
    expect(ctrl.handleKey({ key: "Backspace", metaKey: true })).toEqual({ handled: false });
    expect(ctrl.handleKey({ key: "Enter", altKey: true })).toEqual({ handled: false });
    expect(ctrl.state.activeIndex).toBe(0);

    // Inside text input: only Escape is handled
    expect(ctrl.handleKey({ key: "ArrowDown", inInput: true })).toEqual({ handled: false });
    expect(ctrl.handleKey({ key: "Backspace", inInput: true })).toEqual({ handled: false });
    expect(ctrl.handleKey({ key: "Enter", inInput: true })).toEqual({ handled: false });
    expect(ctrl.handleKey({ key: "Escape", inInput: true })).toEqual({ handled: true, action: "close" });
    expect(closed).toHaveBeenCalledTimes(1);

    // Focused on a non-list modal button: Enter passes through to the button; arrows still move the list
    expect(ctrl.handleKey({ key: "Enter", onButton: true })).toEqual({ handled: false });
    expect(picked).not.toHaveBeenCalled();
    const moved = ctrl.handleKey({ key: "ArrowDown", onButton: true });
    expect(moved).toEqual({ handled: true, action: "move", activeIndex: 1, focusList: true });
  });

  it("highlights the target file when opened from a start file path", async () => {
    const engine = new MockEngine(false);
    const ctrl = makeController(engine, {
      mode: "file",
      exts: ["wav"],
      start: "/demo/Samples/clap.wav",
      storage: fakeStorage(),
    });
    await ctrl.open();
    expect(ctrl.state.list?.path).toBe("/demo/Samples");
    expect(ctrl.state.activeIndex).toBe(1);
    expect(ctrl.state.selected).toBe("/demo/Samples/clap.wav");
  });
});

describe("PickerController per-kind folder memory", () => {
  it("remembers each kind separately and shares ir-nam across Cab IR and NAM", async () => {
    const engine = new MockEngine(false);
    const storage = fakeStorage();

    // 1. Import WAV navigates to /demo/Samples and picks clap.wav
    const wav1 = makeController(engine, { mode: "file", kind: "wav", exts: ["wav"], storage });
    await wav1.open();
    await wav1.go("/demo/Samples");
    wav1.handleKey({ key: "ArrowDown" });
    wav1.handleKey({ key: "Enter" });
    expect(storage.getItem("daw.picker.dir.wav")).toBe("/demo/Samples");

    // Reopening wav starts in /demo/Samples even if a different `start` was passed
    const wav2 = makeController(engine, { mode: "file", kind: "wav", exts: ["wav"], start: "/demo/Demo/mix.wav", storage });
    await wav2.open();
    expect(wav2.state.list?.path).toBe("/demo/Samples");

    // 2. Cab IR (ir-nam) is unaffected by wav and starts in /demo
    const cab = makeController(engine, { mode: "file", kind: "ir-nam", exts: ["wav"], storage });
    await cab.open();
    expect(cab.state.list?.path).toBe("/demo");
    await cab.go("/demo/Tones");
    expect(cab.state.shown.map((e) => e.name)).toEqual(["4x12 V30.wav"]);
    cab.handleKey({ key: "Enter" });
    expect(storage.getItem("daw.picker.dir.ir-nam")).toBe("/demo/Tones");

    // 3. NAM (same kind ir-nam) reopens directly in /demo/Tones showing Plexi crunch.nam
    const nam = makeController(engine, { mode: "file", kind: "ir-nam", exts: ["nam"], storage });
    await nam.open();
    expect(nam.state.list?.path).toBe("/demo/Tones");
    expect(nam.state.shown.map((e) => e.name)).toEqual(["Plexi crunch.nam"]);

    // 4. Bounce has its own key and overrides pre-populated start path on reopen
    const bounce1 = makeController(engine, { mode: "save", kind: "bounce", exts: ["wav", "mp3"], start: "/demo/Demo/mix.wav", defaultName: "mix.wav", storage });
    await bounce1.open();
    expect(bounce1.state.list?.path).toBe("/demo/Demo");
    await bounce1.go("/demo/Samples");
    bounce1.pick();
    expect(storage.getItem("daw.picker.dir.bounce")).toBe("/demo/Samples");

    const bounce2 = makeController(engine, { mode: "save", kind: "bounce", exts: ["wav", "mp3"], start: "/demo/Demo/mix.wav", defaultName: "mix.wav", storage });
    await bounce2.open();
    expect(bounce2.state.list?.path).toBe("/demo/Samples");

    // 5. Project saves parent folder /demo, not the picked /demo/Old song subfolder
    const proj1 = makeController(engine, { mode: "project", kind: "project", storage });
    await proj1.open();
    proj1.click(1); // Old song
    expect(storage.getItem("daw.picker.dir.project")).toBe("/demo");

    const proj2 = makeController(engine, { mode: "project", kind: "project", start: "/demo/Old song", storage });
    await proj2.open();
    expect(proj2.state.list?.path).toBe("/demo");
  });

  it("does not overwrite storage when opened and dismissed with Escape", async () => {
    const engine = new MockEngine(false);
    const storage = fakeStorage();
    const closed = vi.fn();

    const ctrl1 = makeController(engine, { mode: "file", kind: "wav", exts: ["wav"], storage, onClose: closed });
    await ctrl1.open();
    ctrl1.handleKey({ key: "Escape" });
    expect(closed).toHaveBeenCalledTimes(1);
    expect(storage.data.size).toBe(0);

    // Also preserves an existing stale remembered path on immediate Escape
    storage.setItem("daw.picker.dir.wav", "/demo/Missing/Deep");
    const ctrl2 = makeController(engine, { mode: "file", kind: "wav", exts: ["wav"], storage });
    await ctrl2.open();
    expect(ctrl2.state.list?.path).toBe("/demo"); // fell back to nearest existing ancestor
    ctrl2.handleKey({ key: "Escape" });
    expect(storage.getItem("daw.picker.dir.wav")).toBe("/demo/Missing/Deep");

    // Navigating updates the stale path
    await ctrl2.go("/demo/Samples");
    expect(storage.getItem("daw.picker.dir.wav")).toBe("/demo/Samples");
  });

  it("ignores out-of-order async listings and replies after dispose", async () => {
    const storage = fakeStorage();
    const pending: Array<(l: Listing) => void> = [];
    const listFn = () =>
      new Promise<Listing>((resolve) => {
        pending.push(resolve);
      });

    const mkListing = (path: string): Listing => ({
      path,
      parent: "/demo",
      sep: "/",
      entries: [{ name: "a.wav", dir: false }],
      truncated: false,
      home: "/demo",
      roots: ["/"],
    });

    const ctrl = new PickerController({ list: listFn, mode: "file", kind: "wav", storage });
    const p1 = ctrl.go("/demo/First");
    const p2 = ctrl.go("/demo/Second");

    // Second resolves first, first resolves late -> first must be ignored
    pending[1](mkListing("/demo/Second"));
    expect(await p2).toBe(true);
    expect(ctrl.state.list?.path).toBe("/demo/Second");
    expect(storage.getItem("daw.picker.dir.wav")).toBe("/demo/Second");

    pending[0](mkListing("/demo/First"));
    expect(await p1).toBe(false);
    expect(ctrl.state.list?.path).toBe("/demo/Second");
    expect(storage.getItem("daw.picker.dir.wav")).toBe("/demo/Second");

    // Dispose cancels in-flight updates
    const p3 = ctrl.go("/demo/Third");
    ctrl.dispose();
    pending[2](mkListing("/demo/Third"));
    expect(await p3).toBe(false);
    expect(ctrl.state.list?.path).toBe("/demo/Second");
    expect(storage.getItem("daw.picker.dir.wav")).toBe("/demo/Second");
  });

  it("handles mouse click and doubleClick consistently with keyboard state", async () => {
    const engine = new MockEngine(false);
    const storage = fakeStorage();
    const picked: string[] = [];
    const ctrl = makeController(engine, {
      mode: "file",
      kind: "wav",
      exts: ["wav"],
      start: "/demo/Samples",
      storage,
      onPick: (p) => picked.push(p),
    });

    await ctrl.open();
    expect(ctrl.click(2)).toEqual({ action: "select", path: "/demo/Samples/kick.wav" });
    expect(ctrl.state.activeIndex).toBe(2);
    expect(ctrl.state.selected).toBe("/demo/Samples/kick.wav");
    expect(picked).toEqual([]);

    expect(ctrl.doubleClick(2)).toBe(true);
    expect(picked).toEqual(["/demo/Samples/kick.wav"]);
    expect(storage.getItem("daw.picker.dir.wav")).toBe("/demo/Samples");

    // Double-click does not pick in save mode
    const savePicked: string[] = [];
    const saveCtrl = makeController(engine, {
      mode: "save",
      start: "/demo/Demo",
      storage,
      onPick: (p) => savePicked.push(p),
    });
    await saveCtrl.open();
    expect(saveCtrl.doubleClick(1)).toBe(false);
    expect(savePicked).toEqual([]);
  });
});
