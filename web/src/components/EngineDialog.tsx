"use client";

import { useEffect } from "react";
import { ENGINE_DOWNLOAD, useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import s from "./ui.module.css";

export function EngineDownloadLink() {
  return (
    <a href={ENGINE_DOWNLOAD} target="_blank" rel="noopener noreferrer" className={s.linkAccent}>
      {S.engineDownload}
    </a>
  );
}

/** Shown when something that needs the installed engine is pressed in the browser. */
export function EngineDialog() {
  const open = useDaw((st) => st.needEngine);
  const setOpen = useDaw((st) => st.setNeedEngine);
  const go = useDaw((st) => st.continueInEngine);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);
  if (!open) return null;
  return (
    <div className={s.overlay} onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
      <div className={s.modal} role="dialog" aria-modal="true" aria-label={S.needEngineTitle} style={{ width: "min(460px, calc(100vw - 24px))", padding: 18 }}>
        <span className={s.title}>{S.needEngineTitle}</span>
        <span className={s.muted}>{S.needEngineHelp}</span>
        <EngineDownloadLink />
        <div className={s.row}>
          <button className={cx(s.btn, s.on)} onClick={() => void go()} autoFocus>
            {S.haveEngine}
          </button>
          <button className={s.btn} onClick={() => setOpen(false)}>
            {S.cancel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Covers the page while a project moves between the browser and the engine. */
export function BusyCover() {
  const text = useDaw((st) => st.busyText);
  if (!text) return null;
  return (
    <div className={s.overlay} role="status">
      <div className={s.modal} style={{ width: "auto", padding: "16px 24px" }}>
        {text}
      </div>
    </div>
  );
}
