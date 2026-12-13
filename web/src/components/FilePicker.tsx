"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { FsEntry, Listing } from "@/engine/protocol";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import s from "./ui.module.css";

/**
 * - `file`: pick an existing file (with one of `exts`)
 * - `dir`: pick a folder
 * - `project`: pick a project folder (one with a project.json; clicking one picks it)
 * - `save`: pick a folder and type a name (a new file or a new folder)
 */
export type PickMode = "file" | "dir" | "project" | "save";

export function joinPath(dir: string, name: string, sep: string) {
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}

export function formatSize(bytes: number) {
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

interface Props {
  mode: PickMode;
  exts?: string[];
  /** Where to start (a file or folder; missing ones open the nearest folder above). */
  start?: string;
  /** For `save`: the name typed in at first. */
  defaultName?: string;
  title?: string;
  onPick(path: string): void;
  onClose(): void;
}

export function FilePicker({ mode, exts = [], start, defaultName = "", title, onPick, onClose }: Props) {
  const run = useDaw((st) => st.run);
  const [list, setList] = useState<Listing | null>(null);
  const [typed, setTyped] = useState("");
  const [name, setName] = useState(defaultName);
  const [selected, setSelected] = useState<string | null>(null);
  const extsKey = exts.join(",");
  const first = useRef(start);

  const go = useCallback(
    async (path?: string) => {
      const l = await run<Listing>("fs.list", { path: path ?? null, exts: extsKey ? extsKey.split(",") : [] });
      if (!l) return;
      setList(l);
      setTyped(l.path);
      setSelected(null);
    },
    [run, extsKey],
  );

  useEffect(() => {
    go(first.current);
  }, [go]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const sep = list?.sep ?? "/";
  const here = list?.path ?? "";
  const shown = (list?.entries ?? []).filter((e) => e.dir || (mode !== "dir" && mode !== "project"));

  const click = (e: FsEntry) => {
    const p = joinPath(here, e.name, sep);
    if (e.dir) {
      if (mode === "project" && e.project) onPick(p);
      else go(p);
    } else if (mode === "save") {
      setName(e.name);
    } else {
      setSelected(p);
    }
  };

  const savePath = name.trim() ? joinPath(here, name.trim(), sep) : "";
  const canPick = mode === "file" ? selected != null : mode === "save" ? savePath !== "" : mode === "dir" ? here !== "" : false;
  const pick = () => {
    if (mode === "file" && selected) onPick(selected);
    else if (mode === "save" && savePath) onPick(savePath);
    else if (mode === "dir" && here) onPick(here);
  };

  return (
    <div className={s.overlay} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={s.modal} role="dialog" aria-label={title ?? S.browse}>
        <div className={s.row}>
          <span className={s.title}>{title ?? S.browse}</span>
          <span className={s.spacer} />
          <button className={s.btn} onClick={onClose} aria-label={S.close}>
            ✕
          </button>
        </div>
        <div className={s.row}>
          <button className={s.btn} disabled={!list?.parent} onClick={() => list?.parent && go(list.parent)} title={S.up}>
            ↑
          </button>
          <button className={s.btn} onClick={() => list && go(list.home)}>
            {S.homeFolder}
          </button>
          {(list?.roots.length ?? 0) > 1 &&
            list!.roots.map((r) => (
              <button key={r} className={s.btn} onClick={() => go(r)}>
                {r}
              </button>
            ))}
          <input
            className={s.input}
            style={{ flex: 1 }}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && go(typed)}
            aria-label={S.path}
          />
        </div>
        <div className={s.crumbs}>
          {crumbs(here, sep).map((c, i, all) => (
            <span key={c.path}>
              <button className={s.link} onClick={() => go(c.path)}>
                {c.name}
              </button>
              {i < all.length - 1 && c.name !== "/" && <span className={s.muted}> {sep} </span>}
            </span>
          ))}
        </div>
        <div className={s.pickerList}>
          {shown.length === 0 && <span className={s.muted}>{S.emptyFolder}</span>}
          {shown.map((e) => {
            const p = joinPath(here, e.name, sep);
            return (
              <button
                key={e.name}
                className={cx(s.pickerItem, selected === p && s.pickerSel)}
                onClick={() => click(e)}
                onDoubleClick={() => !e.dir && mode === "file" && onPick(p)}
                title={p}
              >
                <span className={s.pickerIcon}>{e.dir ? (e.project ? "♪" : "▸") : "·"}</span>
                <span className={s.pickerName}>{e.name}</span>
                {e.project && <span className={s.badge}>{S.projectBadge}</span>}
                {e.size != null && <span className={s.muted}>{formatSize(e.size)}</span>}
              </button>
            );
          })}
          {list?.truncated && <span className={s.muted}>{S.tooManyFiles}</span>}
        </div>
        {mode === "save" && (
          <div className={s.row}>
            <span className={s.muted}>{S.name}</span>
            <input className={s.input} style={{ flex: 1 }} value={name} autoFocus onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && pick()} />
          </div>
        )}
        <div className={s.row}>
          <span className={s.muted} style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {mode === "file" ? selected ?? (exts.length ? exts.map((x) => `.${x}`).join(" ") : "") : mode === "save" ? savePath : mode === "project" ? S.pickProjectHelp : here}
          </span>
          {mode !== "project" && (
            <button className={cx(s.btn, s.on)} disabled={!canPick} onClick={pick}>
              {mode === "dir" ? S.useFolder : mode === "save" ? S.choose : S.open}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** A text field with a browse button next to it. With `onPick`, picking also acts at once. */
export function PathField({
  value,
  onChange,
  mode,
  exts,
  placeholder,
  defaultName,
  title,
  onPick,
  disabled,
}: {
  value: string;
  onChange(v: string): void;
  mode: PickMode;
  exts?: string[];
  placeholder?: string;
  defaultName?: string;
  title?: string;
  onPick?(path: string): void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <input className={s.input} style={{ flex: 1, minWidth: 120 }} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} disabled={disabled} />
      <button className={s.btn} disabled={disabled} onClick={() => setOpen(true)} title={S.browse}>
        {S.browseShort}
      </button>
      {open && (
        <FilePicker
          mode={mode}
          exts={exts}
          start={value || undefined}
          defaultName={defaultName ?? (value ? value.split(/[\\/]/).pop() : undefined)}
          title={title}
          onClose={() => setOpen(false)}
          onPick={(p) => {
            setOpen(false);
            onChange(p);
            onPick?.(p);
          }}
        />
      )}
    </>
  );
}
