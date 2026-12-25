"use client";

import { useState } from "react";
import { ERR_NOT_REACHABLE } from "@/engine/conn";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import { EngineDownloadLink } from "./EngineDialog";
import { LangSwitch } from "./LangSwitch";
import s from "./ui.module.css";

/** The engine's own page (pairing code, status): same host and port as the WebSocket. */
function pageUrl(ws: string): string {
  try {
    const u = new URL(ws);
    return `http://${u.host}/`;
  } catch {
    return "http://127.0.0.1:47800/";
  }
}

export function ConnectScreen() {
  const { connState, url, lastError, connect, pair, moving } = useDaw();
  const [u, setU] = useState(url);
  const [code, setCode] = useState("");
  if (connState === "pairing") {
    return (
      <div className={s.connect}>
        <form
          className={s.card}
          onSubmit={(e) => {
            e.preventDefault();
            pair(code);
          }}
        >
          <div className={s.title}>{S.pairTitle}</div>
          {moving && <div className={s.muted}>{S.movingWaits}</div>}
          <div className={s.muted}>
            {S.pairHelp}{" "}
            <a href={pageUrl(url)} target="_blank" rel="noopener noreferrer" style={{ color: "var(--accent)" }}>
              {pageUrl(url)}
            </a>
          </div>
          <input className={`${s.input} ${s.code}`} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" autoFocus placeholder="000000" />
          {lastError && <div className={s.error}>{lastError}</div>}
          <button className={`${s.btn} ${s.on}`} disabled={code.length !== 6}>
            {S.pair}
          </button>
          <button type="button" className={s.btn} onClick={() => connect("browser", moving ?? undefined)}>
            {moving ? S.backToBrowser : S.openBrowser}
          </button>
        </form>
      </div>
    );
  }
  return (
    <div className={s.connect}>
      <form
        className={s.card}
        onSubmit={(e) => {
          e.preventDefault();
          connect("engine", u);
        }}
      >
        <div className={s.row}>
          <div className={s.title}>{S.browserTitle}</div>
          <span className={s.spacer} />
          <LangSwitch />
        </div>
        <div className={s.muted}>{S.browserHelp}</div>
        <button type="button" className={cx(s.btn, !moving && s.on)} disabled={connState === "connecting"} onClick={() => connect("browser", moving ?? undefined)}>
          {moving ? S.backToBrowser : S.openBrowser}
        </button>
        <div className={s.divider} />
        <div className={s.title}>{S.engineTitle}</div>
        {moving && <div className={s.muted}>{S.movingWaits}</div>}
        <div className={s.muted}>{S.connectHelp}</div>
        <EngineDownloadLink />
        <input className={s.input} value={u} onChange={(e) => setU(e.target.value)} spellCheck={false} />
        {connState === "offline" && <div className={s.error}>{!lastError || lastError === ERR_NOT_REACHABLE ? S.offline : lastError}</div>}
        <button className={cx(s.btn, moving && s.on)} disabled={connState === "connecting"}>
          {connState === "connecting" ? S.connecting : S.connect}
        </button>
        <button type="button" className={s.btn} onClick={() => connect("mock")}>
          {S.tryDemo}
        </button>
      </form>
    </div>
  );
}
