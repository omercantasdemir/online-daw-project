"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { Listing } from "@/engine/protocol";
import {
  PickerController,
  type PickerKind,
  type PickerState,
  type PickMode,
  crumbs,
  formatSize,
  joinPath,
} from "@/lib/file-picker";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import s from "./ui.module.css";

export { crumbs, formatSize, joinPath, type PickerKind, type PickMode };

interface Props {
  mode: PickMode;
  kind?: PickerKind;
  exts?: string[];
  /** Where to start (a file or folder; missing ones open the nearest folder above). */
  start?: string;
  /** For `save`: the name typed in at first. */
  defaultName?: string;
  title?: string;
  onPick(path: string): void;
  onClose(): void;
}

export function FilePicker({ mode, kind, exts = [], start, defaultName = "", title, onPick, onClose }: Props) {
  const run = useDaw((st) => st.run);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const ctrlRef = useRef<PickerController | null>(null);
  const onPickRef = useRef(onPick);
  const onCloseRef = useRef(onClose);
  onPickRef.current = onPick;
  onCloseRef.current = onClose;
  const startRef = useRef(start);
  const defaultNameRef = useRef(defaultName);
  const extsKey = exts.join(",");

  const [state, setState] = useState<PickerState>(() => ({
    list: null,
    shown: [],
    activeIndex: -1,
    selected: null,
    typed: "",
    name: defaultName,
    savePath: "",
    canPick: false,
  }));

  useEffect(() => {
    const ctrl = new PickerController({
      list: (path, extList) => run<Listing>("fs.list", { path, exts: extList }),
      mode,
      exts: extsKey ? extsKey.split(",") : [],
      kind,
      start: startRef.current,
      defaultName: defaultNameRef.current,
      onPick: (p) => onPickRef.current(p),
      onClose: () => onCloseRef.current(),
      onChange: setState,
    });
    ctrlRef.current = ctrl;
    void ctrl.open();
    return () => {
      ctrl.dispose();
      if (ctrlRef.current === ctrl) ctrlRef.current = null;
    };
  }, [run, mode, kind, extsKey]);

  useEffect(() => {
    if (mode !== "save") listRef.current?.focus();
  }, [mode]);

  useEffect(() => {
    if (state.activeIndex >= 0) {
      itemRefs.current[state.activeIndex]?.scrollIntoView?.({ block: "nearest" });
    }
  }, [state.activeIndex, state.list]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const ctrl = ctrlRef.current;
      if (!ctrl) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      const inList = Boolean(target && listRef.current?.contains(target));
      const onButton = !inList && Boolean(target?.closest("button, a"));
      const fx = ctrl.handleKey({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        inInput,
        onButton,
      });
      if (!fx.handled) return;
      e.preventDefault();
      if ("focusList" in fx && fx.focusList) listRef.current?.focus();
      if (fx.action === "fill-name") {
        nameRef.current?.focus();
        nameRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const { list, shown, activeIndex, selected, typed, name, savePath, canPick } = state;
  const sep = list?.sep ?? "/";
  const here = list?.path ?? "";
  const optionId = (i: number) => `${listId}-opt-${i}`;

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
          <button className={s.btn} disabled={!list?.parent} onClick={() => void ctrlRef.current?.goUp()} title={S.up}>
            ↑
          </button>
          <button className={s.btn} onClick={() => list && void ctrlRef.current?.go(list.home)}>
            {S.homeFolder}
          </button>
          {(list?.roots.length ?? 0) > 1 &&
            list!.roots.map((r) => (
              <button key={r} className={s.btn} onClick={() => void ctrlRef.current?.go(r)}>
                {r}
              </button>
            ))}
          <input
            className={s.input}
            style={{ flex: 1 }}
            value={typed}
            onChange={(e) => ctrlRef.current?.setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void ctrlRef.current?.go(typed);
              }
            }}
            aria-label={S.path}
          />
        </div>
        <div className={s.crumbs}>
          {crumbs(here, sep).map((c, i, all) => (
            <span key={c.path}>
              <button className={s.link} onClick={() => void ctrlRef.current?.go(c.path)}>
                {c.name}
              </button>
              {i < all.length - 1 && c.name !== "/" && <span className={s.muted}> {sep} </span>}
            </span>
          ))}
        </div>
        <div
          ref={listRef}
          className={s.pickerList}
          tabIndex={0}
          role="listbox"
          aria-label={title ?? S.browse}
          aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
        >
          {shown.length === 0 && <span className={s.muted}>{S.emptyFolder}</span>}
          {shown.map((e, i) => {
            const p = joinPath(here, e.name, sep);
            const active = i === activeIndex;
            return (
              <button
                key={e.name}
                ref={(el) => {
                  itemRefs.current[i] = el;
                }}
                id={optionId(i)}
                role="option"
                tabIndex={-1}
                aria-selected={active}
                className={cx(s.pickerItem, active && s.pickerSel)}
                onClick={() => {
                  const res = ctrlRef.current?.click(i);
                  if (res && res.action !== "pick") listRef.current?.focus();
                }}
                onDoubleClick={() => ctrlRef.current?.doubleClick(i)}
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
            <input
              ref={nameRef}
              className={s.input}
              style={{ flex: 1 }}
              value={name}
              autoFocus
              onChange={(e) => ctrlRef.current?.setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  ctrlRef.current?.pick();
                }
              }}
            />
          </div>
        )}
        <div className={s.row}>
          <span className={s.muted} style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {mode === "file" ? selected ?? (exts.length ? exts.map((x) => `.${x}`).join(" ") : "") : mode === "save" ? savePath : mode === "project" ? S.pickProjectHelp : here}
          </span>
          {mode !== "project" && (
            <button className={cx(s.btn, s.on)} disabled={!canPick} onClick={() => ctrlRef.current?.pick()}>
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
  kind,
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
  kind?: PickerKind;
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
          kind={kind}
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
