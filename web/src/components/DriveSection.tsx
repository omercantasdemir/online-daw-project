"use client";

import { useEffect, useState } from "react";
import type { DriveStatus } from "@/engine/protocol";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import { PathField } from "./FilePicker";
import s from "./ui.module.css";

/** Google Drive, through the engine or straight from the browser. */
export function DriveSection() {
  const drive = useDaw((st) => st.drive);
  const list = useDaw((st) => st.driveProjects);
  const project = useDaw((st) => st.project);
  const path = useDaw((st) => st.path);
  const run = useDaw((st) => st.run);
  const isBrowser = useDaw((st) => st.conn?.kind === "browser");
  const changed = useDaw((st) => st.driveChanged);
  const [target, setTarget] = useState<Record<string, string>>({});
  const [clientId, setClientId] = useState("");

  useEffect(() => {
    run<DriveStatus>("drive.status").then((d) => d && useDaw.setState({ drive: d }));
  }, [run, path]);

  if (!drive) return null;
  const busy = drive.busy != null;
  // Pull next to the open project by default (same parent folder), named after the Drive folder.
  const parent = path ? path.replace(/[\\/][^\\/]*$/, "") : "";
  const dest = (id: string, name: string) => target[id] ?? (parent ? `${parent}/${name}` : "");

  return (
    <div className={s.section}>
      <span className={s.title}>{S.drive}</span>
      {!drive.client && isBrowser ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run<DriveStatus>("drive.client", { client_id: clientId }).then((d) => d && useDaw.setState({ drive: d }));
          }}
        >
          <span className={s.muted}>
            {S.driveNoClientId} {S.driveClientHelp}
          </span>
          <div className={s.row}>
            <input className={s.input} value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="….apps.googleusercontent.com" aria-label={S.driveClientHelp} spellCheck={false} />
            <button className={s.btn} disabled={!clientId.trim()}>
              {S.driveClientSave}
            </button>
          </div>
        </form>
      ) : !drive.client ? (
        <span className={s.muted}>
          {S.driveNoClient} <code>{drive.config_dir}</code>
        </span>
      ) : !drive.signed_in ? (
        <div className={s.row}>
          <button className={cx(s.btn, s.on)} disabled={busy} onClick={() => run("drive.login")}>
            {S.driveSignIn}
          </button>
          {drive.busy === "login" && <span className={s.muted}>{S.driveWaiting}</span>}
        </div>
      ) : (
        <>
          <div className={s.row}>
            <button className={cx(s.btn, s.on)} disabled={!project || busy} onClick={() => run("drive.push")}>
              {drive.busy === "push" ? `… ${drive.progress ?? ""}` : S.drivePush}
            </button>
            <button className={s.btn} disabled={busy} onClick={() => run("drive.list")}>
              {drive.busy === "list" ? "…" : S.driveList}
            </button>
            <button className={s.btn} disabled={busy} onClick={() => run<DriveStatus>("drive.logout").then((d) => d && useDaw.setState({ drive: d, driveProjects: null }))}>
              {S.driveSignOut}
            </button>
          </div>
          <span className={s.muted}>
            {S.driveSignedIn}
            {drive.linked ? ` · ${isBrowser ? S.driveAuto : S.driveLinked}` : ""}
          </span>
          {changed && (
            <div className={s.row} role="alert">
              <span className={s.error} style={{ flex: 1 }}>
                {S.driveChangedText}
              </span>
              {isBrowser && (
                <button className={s.btn} disabled={busy} onClick={() => run("drive.pull")}>
                  {S.driveUseTheirs}
                </button>
              )}
              <button className={s.btn} disabled={busy} onClick={() => run("drive.push", { replace: true })}>
                {S.driveUseMine}
              </button>
            </div>
          )}
          {list && (
            <div className={s.list}>
              {list.length === 0 && <span className={s.muted}>—</span>}
              {list.map((f) => (
                <div key={f.id} className={s.row}>
                  <span style={{ minWidth: 120 }}>{f.name}</span>
                  {isBrowser ? (
                    <button className={s.btn} disabled={busy} onClick={() => run("drive.pull", { id: f.id })}>
                      {drive.busy === "pull" ? `… ${drive.progress ?? ""}` : S.driveOpen}
                    </button>
                  ) : (
                    <>
                      <PathField
                        value={dest(f.id, f.name)}
                        onChange={(v) => setTarget({ ...target, [f.id]: v })}
                        mode="save"
                        kind="project"
                        placeholder={S.drivePullTo}
                        title={S.drivePullTo}
                        defaultName={f.name}
                      />
                      <button className={s.btn} disabled={busy || !dest(f.id, f.name)} onClick={() => run("drive.pull", { id: f.id, path: dest(f.id, f.name) })}>
                        {drive.busy === "pull" ? "…" : S.drivePull}
                      </button>
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
