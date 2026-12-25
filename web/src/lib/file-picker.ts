import type { FsEntry, Listing } from "@/engine/protocol";

/**
 * - `file`: pick an existing file (with one of `exts`)
 * - `dir`: pick a folder
 * - `project`: pick a project folder (one with a project.json; clicking or pressing Enter picks it)
 * - `save`: pick a folder and type a name (a new file or a new folder)
 */
export type PickMode = "file" | "dir" | "project" | "save";

/** Persistence bucket for remembering the last visited folder per kind of file picker. */
export type PickerKind = "project" | "wav" | "ir-nam" | "bounce";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const PICKER_DIR_PREFIX = "daw.picker.dir.";

export function pickerDirKey(kind: PickerKind): string {
  return `${PICKER_DIR_PREFIX}${kind}`;
}

export function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function loadLastFolder(kind: PickerKind | undefined, storage: StorageLike | null = defaultStorage()): string | null {
  if (!kind || !storage) return null;
  try {
    const v = storage.getItem(pickerDirKey(kind));
    return v && v.trim() ? v : null;
  } catch {
    return null;
  }
}

export function saveLastFolder(kind: PickerKind | undefined, dir: string, storage: StorageLike | null = defaultStorage()): void {
  if (!kind || !storage || !dir.trim()) return;
  try {
    storage.setItem(pickerDirKey(kind), dir);
  } catch {
    // Ignore storage errors (private mode, quota, restricted environments).
  }
}

/** Remembered folder takes precedence over `start`, then falls back to engine default (`null`). */
export function resolveStartPath(kind: PickerKind | undefined, start: string | undefined, storage: StorageLike | null = defaultStorage()): string | null {
  const remembered = loadLastFolder(kind, storage);
  if (remembered) return remembered;
  return start && start.trim() ? start : null;
}

export function joinPath(dir: string, name: string, sep: string): string {
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}

/** Last path segment, or `null` for empty paths and filesystem roots (`/` or `C:\`). */
export function baseName(path: string): string | null {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed || /^[A-Za-z]:$/.test(trimmed)) return null;
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || null;
}

function normalizePath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed) return path.startsWith("/") ? "/" : "";
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed}\\`;
  return trimmed;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Splits a path into the folders leading to it, for the clickable path bar. */
export function crumbs(path: string, sep: string): { name: string; path: string }[] {
  const out: { name: string; path: string }[] = [];
  if (sep === "/") {
    out.push({ name: "/", path: "/" });
    let acc = "";
    for (const part of path.split("/").filter(Boolean)) {
      acc += `/${part}`;
      out.push({ name: part, path: acc });
    }
    return out;
  }
  const parts = path.split("\\").filter(Boolean);
  let acc = "";
  parts.forEach((part, i) => {
    acc = i === 0 ? `${part}\\` : joinPath(acc, part, "\\");
    out.push({ name: part, path: acc });
  });
  return out;
}

export function filterEntries(entries: readonly FsEntry[], mode: PickMode): FsEntry[] {
  return entries.filter((e) => e.dir || (mode !== "dir" && mode !== "project"));
}

export function initialCursor(entries: readonly FsEntry[], preferName?: string | null): number {
  if (entries.length === 0) return -1;
  if (preferName) {
    const idx = entries.findIndex((e) => e.name === preferName);
    if (idx >= 0) return idx;
  }
  return 0;
}

export type CursorMoveKey = "ArrowUp" | "ArrowDown" | "Home" | "End";

export function moveCursor(current: number, length: number, key: CursorMoveKey): number {
  if (length <= 0) return -1;
  switch (key) {
    case "Home":
      return 0;
    case "End":
      return length - 1;
    case "ArrowDown":
      return Math.min(length - 1, Math.max(0, current + 1));
    case "ArrowUp":
      return Math.min(length - 1, Math.max(0, current - 1));
  }
}

/** Derived selected file path in `file` mode (`null` on folders or other modes). */
export function selectedPath(list: Listing | null, shown: readonly FsEntry[], activeIndex: number, mode: PickMode): string | null {
  if (mode !== "file" || !list) return null;
  const entry = shown[activeIndex];
  if (!entry || entry.dir) return null;
  return joinPath(list.path, entry.name, list.sep);
}

export type EnterAction =
  | { type: "none" }
  | { type: "open-dir"; path: string }
  | { type: "pick"; path: string }
  | { type: "fill-name"; name: string };

export function resolveEnterAction(entry: FsEntry | undefined, list: Listing | null, mode: PickMode): EnterAction {
  if (!entry || !list) return { type: "none" };
  const p = joinPath(list.path, entry.name, list.sep);
  if (entry.dir) {
    if (mode === "project" && entry.project) return { type: "pick", path: p };
    return { type: "open-dir", path: p };
  }
  if (mode === "file") return { type: "pick", path: p };
  if (mode === "save") return { type: "fill-name", name: entry.name };
  return { type: "none" };
}

export interface PickerState {
  list: Listing | null;
  shown: FsEntry[];
  activeIndex: number;
  selected: string | null;
  typed: string;
  name: string;
  savePath: string;
  canPick: boolean;
}

export interface PickerKeyEvent {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  /** True when focus is inside an input, textarea, or select element. */
  inInput?: boolean;
  /** True when focus is on a button or link outside the file list. */
  onButton?: boolean;
}

export type KeyEffect =
  | { handled: false; done?: undefined }
  | { handled: true; action: "close"; done?: undefined }
  | { handled: true; action: "move"; activeIndex: number; focusList: true; done?: undefined }
  | { handled: true; action: "up"; navigated: boolean; focusList: true; done?: Promise<boolean> }
  | { handled: true; action: "open-dir"; path: string; done: Promise<boolean> }
  | { handled: true; action: "pick"; path: string; done?: undefined }
  | { handled: true; action: "fill-name"; name: string; focusName: true; done?: undefined }
  | { handled: true; action: "noop"; done?: undefined };

export type ClickResult =
  | { action: "none"; done?: undefined }
  | { action: "select"; path: string; done?: undefined }
  | { action: "fill-name"; name: string; done?: undefined }
  | { action: "open-dir"; path: string; done: Promise<boolean> }
  | { action: "pick"; path: string; done?: undefined };

export type ListFn = (path: string | null, exts: string[]) => Promise<Listing | undefined>;

export interface PickerControllerOptions {
  list: ListFn;
  mode: PickMode;
  exts?: string[];
  kind?: PickerKind;
  start?: string;
  defaultName?: string;
  storage?: StorageLike | null;
  onPick?: (path: string) => void;
  onClose?: () => void;
  onChange?: (state: PickerState) => void;
}

function buildState(list: Listing | null, shown: FsEntry[], activeIndex: number, typed: string, name: string, mode: PickMode): PickerState {
  const sep = list?.sep ?? "/";
  const here = list?.path ?? "";
  const selected = selectedPath(list, shown, activeIndex, mode);
  const savePath = here && name.trim() ? joinPath(here, name.trim(), sep) : "";
  const canPick = mode === "file" ? selected != null : mode === "save" ? savePath !== "" : mode === "dir" ? here !== "" : false;
  return { list, shown, activeIndex, selected, typed, name, savePath, canPick };
}

/**
 * Drives `fs.list`, keyboard cursor navigation, and per-kind folder persistence.
 * Sequence-guards concurrent listings so out-of-order replies are ignored.
 */
export class PickerController {
  state: PickerState;
  private readonly listFn: ListFn;
  private readonly mode: PickMode;
  private readonly exts: string[];
  private readonly kind: PickerKind | undefined;
  private readonly start: string | undefined;
  private readonly storage: StorageLike | null;
  private readonly onPick?: (path: string) => void;
  private readonly onClose?: () => void;
  private readonly onChange?: (state: PickerState) => void;
  private seq = 0;
  private disposed = false;

  constructor(opts: PickerControllerOptions) {
    this.listFn = opts.list;
    this.mode = opts.mode;
    this.exts = opts.exts ? [...opts.exts] : [];
    this.kind = opts.kind;
    this.start = opts.start;
    this.storage = opts.storage === undefined ? defaultStorage() : opts.storage;
    this.onPick = opts.onPick;
    this.onClose = opts.onClose;
    this.onChange = opts.onChange;
    this.state = buildState(null, [], -1, "", opts.defaultName ?? "", this.mode);
  }

  dispose(): void {
    this.disposed = true;
    this.seq++;
  }

  private update(next: PickerState): void {
    this.state = next;
    this.onChange?.(next);
  }

  private load(
    path: string | null,
    opts: { remember: boolean; preferName?: string | null; inferPreferFromPath: boolean },
  ): Promise<boolean> {
    const id = ++this.seq;
    return this.listFn(path, this.exts).then((listing) => {
      if (this.disposed || id !== this.seq || !listing) return false;
      const shown = filterEntries(listing.entries, this.mode);
      let prefer: string | null = null;
      if (opts.preferName !== undefined) {
        prefer = opts.preferName;
      } else if (opts.inferPreferFromPath && path && normalizePath(path) !== normalizePath(listing.path)) {
        prefer = baseName(path);
      }
      const activeIndex = initialCursor(shown, prefer);
      if (opts.remember) {
        saveLastFolder(this.kind, listing.path, this.storage);
      }
      this.update(buildState(listing, shown, activeIndex, listing.path, this.state.name, this.mode));
      return true;
    });
  }

  /** Initial load using remembered folder → `start` → engine default (`null`). Does not write storage. */
  open(): Promise<boolean> {
    const target = resolveStartPath(this.kind, this.start, this.storage);
    return this.load(target, { remember: false, inferPreferFromPath: true });
  }

  /** User-initiated navigation to a directory (saves `listing.path` to storage by default). */
  go(path: string | null, opts?: { preferName?: string | null; remember?: boolean }): Promise<boolean> {
    return this.load(path, {
      remember: opts?.remember ?? true,
      preferName: opts?.preferName,
      inferPreferFromPath: opts?.preferName === undefined,
    });
  }

  /** Navigate to `list.parent`, highlighting the exited child folder. No-op at root. */
  goUp(): Promise<boolean> {
    const cur = this.state.list;
    if (!cur?.parent) return Promise.resolve(false);
    return this.load(cur.parent, {
      remember: true,
      preferName: baseName(cur.path),
      inferPreferFromPath: false,
    });
  }

  setTyped(typed: string): void {
    if (typed === this.state.typed) return;
    this.update({ ...this.state, typed });
  }

  setName(name: string): void {
    if (name === this.state.name) return;
    this.update(buildState(this.state.list, this.state.shown, this.state.activeIndex, this.state.typed, name, this.mode));
  }

  private commitPick(target: string): void {
    if (this.state.list) {
      saveLastFolder(this.kind, this.state.list.path, this.storage);
    }
    this.onPick?.(target);
  }

  /** Confirms the current selection / save path / folder (footer button or Enter in Save Name). */
  pick(): string | null {
    const { list, selected, savePath } = this.state;
    if (!list) return null;
    const target = this.mode === "file" ? selected : this.mode === "save" ? savePath || null : this.mode === "dir" ? list.path || null : null;
    if (!target) return null;
    this.commitPick(target);
    return target;
  }

  click(index: number): ClickResult {
    const { list, shown } = this.state;
    const entry = shown[index];
    if (!list || !entry) return { action: "none" };
    const p = joinPath(list.path, entry.name, list.sep);
    if (entry.dir) {
      if (index !== this.state.activeIndex) {
        this.update(buildState(list, shown, index, this.state.typed, this.state.name, this.mode));
      }
      if (this.mode === "project" && entry.project) {
        this.commitPick(p);
        return { action: "pick", path: p };
      }
      const done = this.go(p, { remember: true });
      return { action: "open-dir", path: p, done };
    }
    if (this.mode === "save") {
      this.update(buildState(list, shown, index, this.state.typed, entry.name, this.mode));
      return { action: "fill-name", name: entry.name };
    }
    this.update(buildState(list, shown, index, this.state.typed, this.state.name, this.mode));
    return { action: "select", path: p };
  }

  doubleClick(index: number): boolean {
    const { list, shown } = this.state;
    const entry = shown[index];
    if (!list || !entry || entry.dir || this.mode !== "file") return false;
    const p = joinPath(list.path, entry.name, list.sep);
    if (index !== this.state.activeIndex) {
      this.update(buildState(list, shown, index, this.state.typed, this.state.name, this.mode));
    }
    this.commitPick(p);
    return true;
  }

  handleKey(ev: PickerKeyEvent): KeyEffect {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return { handled: false };
    if (ev.key === "Escape") {
      this.onClose?.();
      return { handled: true, action: "close" };
    }
    if (ev.inInput) return { handled: false };

    if (ev.key === "ArrowUp" || ev.key === "ArrowDown" || ev.key === "Home" || ev.key === "End") {
      const next = moveCursor(this.state.activeIndex, this.state.shown.length, ev.key);
      if (next !== this.state.activeIndex) {
        this.update(buildState(this.state.list, this.state.shown, next, this.state.typed, this.state.name, this.mode));
      }
      return { handled: true, action: "move", activeIndex: next, focusList: true };
    }

    if (ev.key === "Backspace") {
      if (!this.state.list?.parent) {
        return { handled: true, action: "up", navigated: false, focusList: true };
      }
      const done = this.goUp();
      return { handled: true, action: "up", navigated: true, focusList: true, done };
    }

    if (ev.key === "Enter") {
      if (ev.onButton) return { handled: false };
      const entry = this.state.shown[this.state.activeIndex];
      const act = resolveEnterAction(entry, this.state.list, this.mode);
      if (act.type === "none") return { handled: true, action: "noop" };
      if (act.type === "open-dir") {
        const done = this.go(act.path, { remember: true });
        return { handled: true, action: "open-dir", path: act.path, done };
      }
      if (act.type === "pick") {
        this.commitPick(act.path);
        return { handled: true, action: "pick", path: act.path };
      }
      this.update(buildState(this.state.list, this.state.shown, this.state.activeIndex, this.state.typed, act.name, this.mode));
      return { handled: true, action: "fill-name", name: act.name, focusName: true };
    }

    return { handled: false };
  }
}
