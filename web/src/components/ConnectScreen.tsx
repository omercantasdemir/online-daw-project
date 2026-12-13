"use client";

import { useState } from "react";
import { useDaw } from "@/store";
import { S } from "@/strings";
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
  const { connState, url, lastError, connect, pair } = useDaw();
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
          <div className={s.title}>{S.connectTitle}</div>
          <span className={s.spacer} />
          <LangSwitch />
        </div>
        <div className={s.muted}>{S.connectHelp}</div>
        <input className={s.input} value={u} onChange={(e) => setU(e.target.value)} spellCheck={false} />
        {connState === "offline" && <div className={s.error}>{lastError ?? S.offline}</div>}
        <button className={`${s.btn} ${s.on}`} disabled={connState === "connecting"}>
          {connState === "connecting" ? S.connecting : S.connect}
        </button>
        <button type="button" className={s.btn} onClick={() => connect("mock")}>
          {S.tryDemo}
        </button>
      </form>
    </div>
  );
}
