"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useDaw } from "@/store";
import type { MenuAction, MenuItem, MenuRow } from "@/timeline/clip-menu";
import { placeMenu } from "@/timeline/clip-menu";
import { cx } from "./cx";
import s from "./ui.module.css";

/** Runs a menu entry's commands (the engine answers with a `project` event as usual). */
export async function runMenuAction(a: MenuAction) {
  const { run, select, setPanel } = useDaw.getState();
  if (a.kind === "cmds") {
    for (const [cmd, args] of a.cmds) if ((await run(cmd, args)) === undefined) return;
    a.then?.();
  } else if (a.kind === "call") {
    a.run();
  } else if (a.kind === "copy-drums") {
    const r = await run<{ clip_id: number }>("drums.add", a.add);
    if (r) {
      await run("drums.set", { clip_id: r.clip_id, ...a.set });
      select(r.clip_id);
    }
  } else {
    select(a.clipId);
    setPanel("drums");
  }
}

export function ClipMenu({ x, y, rows, onClose }: { x: number; y: number; rows: MenuRow[]; onClose(): void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const el = ref.current;
    if (el) setPos(placeMenu(x, y, el.offsetWidth, el.offsetHeight, window.innerWidth, window.innerHeight));
  }, [x, y, rows]);

  useEffect(() => {
    const away = (e: Event) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("wheel", onClose, { passive: true });
    window.addEventListener("blur", onClose);
    window.addEventListener("keydown", key);
    ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("wheel", onClose);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("keydown", key);
    };
  }, [onClose]);

  const pick = (it: MenuItem) => {
    onClose();
    void runMenuAction(it.action);
  };

  // Up / down move between entries.
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const all = [...(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    if (all.length === 0) return;
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    const next = i < 0 ? (e.key === "ArrowDown" ? 0 : all.length - 1) : (i + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length;
    all[next].focus();
  };

  return (
    <div ref={ref} className={s.menu} style={pos} role="menu" onKeyDown={onKeyDown} onContextMenu={(e) => e.preventDefault()}>
      {rows.map((r, i) =>
        r.kind === "sep" ? (
          <div key={i} className={s.menuSep} role="separator" />
        ) : r.kind === "item" ? (
          <button
            key={r.item.id}
            role="menuitemcheckbox"
            aria-checked={r.item.checked ?? false}
            className={cx(s.menuItem, r.item.danger && s.menuDanger)}
            disabled={r.item.disabled}
            onClick={() => pick(r.item)}
          >
            <span className={s.menuCheck}>{r.item.checked ? "✓" : ""}</span>
            {r.item.label}
          </button>
        ) : (
          <div key={i} className={s.menuChoices}>
            <span className={s.menuLabel}>{r.label}</span>
            {r.items.map((it) => (
              <button key={it.id} role="menuitemradio" aria-checked={it.checked ?? false} className={cx(s.chip, it.checked && s.on)} disabled={it.disabled} onClick={() => pick(it)}>
                {it.label}
              </button>
            ))}
          </div>
        ),
      )}
    </div>
  );
}
