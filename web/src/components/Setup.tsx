"use client";

import { useCallback, useEffect, useState } from "react";
import type { DeviceInfo, DriveStatus } from "@/engine/protocol";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import { FilePicker, PathField } from "./FilePicker";
import s from "./ui.module.css";

export function Setup() {
  const project = useDaw((st) => st.project);
  const path = useDaw((st) => st.path);
  const audio = useDaw((st) => st.status.audio);
  const run = useDaw((st) => st.run);
  const notify = useDaw((st) => st.notify);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [buffer, setBuffer] = useState("128");
  const [calIn, setCalIn] = useState("0");
  const [projPath, setProjPath] = useState("");
  const [recent, setRecent] = useState<{ path: string; name: string }[]>([]);
  const [importPath, setImportPath] = useState("");
  const [bouncePath, setBouncePath] = useState("");
  const [kbps, setKbps] = useState("256");
  const [newOpen, setNewOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const d = await run<DeviceInfo[]>("devices.list");
    if (d) setDevices(d);
    const r = await run<{ path: string; name: string }[]>("project.recent");
    if (Array.isArray(r)) setRecent(r);
  }, [run]);
  useEffect(() => {
    refresh();
  }, [refresh]);
  useEffect(() => {
    if (path && !bouncePath) setBouncePath(`${path}/mix.wav`);
  }, [path, bouncePath]);

  const ins = devices.filter((d) => d.input_channels > 0);
  const outs = devices.filter((d) => d.output_channels > 0);
  const hosts = [...new Set(devices.map((d) => d.host))];

  return (
    <div className={s.form}>
      <div className={s.section}>
        <span className={s.title}>{S.audioDevice}</span>
        <div className={s.row}>
          <span className={s.muted} style={{ width: 50 }}>
            {S.inputDevice}
          </span>
          <select className={s.select} style={{ flex: 1 }} value={input} onChange={(e) => setInput(e.target.value)}>
            <option value="">{S.defaultDevice}</option>
            {ins.map((d) => (
              <option key={d.id} value={d.id}>
                {hosts.length > 1 ? `[${d.host}] ` : ""}
                {d.name} ({d.input_channels} in)
              </option>
            ))}
          </select>
        </div>
        <div className={s.row}>
          <span className={s.muted} style={{ width: 50 }}>
            {S.outputDevice}
          </span>
          <select className={s.select} style={{ flex: 1 }} value={output} onChange={(e) => setOutput(e.target.value)}>
            <option value="">{S.defaultDevice}</option>
            {outs.map((d) => (
              <option key={d.id} value={d.id}>
                {hosts.length > 1 ? `[${d.host}] ` : ""}
                {d.name} ({d.output_channels} out)
              </option>
            ))}
          </select>
        </div>
        <div className={s.row}>
          <span className={s.muted} style={{ width: 50 }}>
            {S.buffer}
          </span>
          <select className={s.select} value={buffer} onChange={(e) => setBuffer(e.target.value)}>
            {["32", "64", "128", "256", "512", "1024"].map((b) => (
              <option key={b}>{b}</option>
            ))}
          </select>
          <button className={cx(s.btn, s.on)} disabled={!project} onClick={() => run("devices.open", { input: input || null, output: output || null, buffer_frames: Number(buffer) })}>
            {S.openDevice}
          </button>
          <button className={s.btn} disabled={!audio} onClick={() => run("devices.close")}>
            {S.closeDevice}
          </button>
          <button className={s.btn} onClick={refresh}>
            {S.refresh}
          </button>
        </div>
        <span className={s.muted}>
          {audio
            ? S.deviceSummary(
                audio.input ?? S.noInput,
                audio.output,
                audio.in_channels,
                audio.out_channels,
                String(audio.buffer_frames ?? "?"),
                audio.buffer_frames ? ((audio.buffer_frames / audio.sample_rate) * 1000).toFixed(1) : "?",
              )
            : S.noDevice}
        </span>
      </div>

      <div className={s.section}>
        <span className={s.title}>{S.calibrate}</span>
        <span className={s.muted}>{S.calibrateHelp}</span>
        <div className={s.row}>
          <span className={s.muted}>{S.inputDevice}</span>
          <select className={s.select} value={calIn} onChange={(e) => setCalIn(e.target.value)}>
            {Array.from({ length: audio?.in_channels ?? 2 }, (_, i) => (
              <option key={i} value={i}>
                {S.inN(i + 1)}
              </option>
            ))}
          </select>
          <button
            className={s.btn}
            disabled={!audio || busy}
            onClick={async () => {
              setBusy(true);
              const r = await run<{ frames: number; ms: number; confidence: number }>("devices.calibrate", { input: Number(calIn) });
              setBusy(false);
              if (r) notify("info", S.roundTrip(r.ms.toFixed(2), r.frames, r.confidence.toFixed(2)));
            }}
          >
            {busy ? "…" : S.calibrate}
          </button>
        </div>
        {project && (
          <span className={s.muted}>
            {S.recordOffset}: {project.record_offset_frames} {S.frames} ({((project.record_offset_frames / project.sample_rate) * 1000).toFixed(2)} ms)
          </span>
        )}
      </div>

      <div className={s.section}>
        <span className={s.title}>{S.project}</span>
        <span className={s.muted}>{path ?? "—"}</span>
        <div className={s.row}>
          <PathField
            value={projPath}
            onChange={setProjPath}
            mode="project"
            placeholder={S.projectPath}
            title={S.openProject}
            onPick={(p) => run("project.open", { path: p }).then(refresh)}
          />
          <button className={s.btn} disabled={!projPath} onClick={() => run("project.open", { path: projPath }).then(refresh)}>
            {S.openProject}
          </button>
          <button className={cx(s.btn, s.on)} onClick={() => setNewOpen(true)}>
            {S.newProject}
          </button>
        </div>
        {newOpen && (
          <FilePicker
            mode="save"
            title={S.newProjectTitle}
            start={path ?? undefined}
            defaultName={S.newSongName}
            onClose={() => setNewOpen(false)}
            onPick={(p) => {
              setNewOpen(false);
              run("project.new", { path: p, sample_rate: 48000 }).then(refresh);
            }}
          />
        )}
        {recent.length > 0 && (
          <div className={s.list}>
            {recent.map((r) => (
              <button key={r.path} className={s.link} onClick={() => run("project.open", { path: r.path })} title={r.path}>
                {r.name || r.path} <span className={s.muted}>{r.path}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <DriveSection />

      <div className={s.section}>
        <span className={s.title}>{S.importWav}</span>
        <div className={s.row}>
          <PathField
            value={importPath}
            onChange={setImportPath}
            mode="file"
            exts={["wav"]}
            placeholder={S.wavPath}
            title={S.importWav}
            disabled={!project}
            onPick={(p) => run("media.import", { path: p, start: 0 })}
          />
          <button className={s.btn} disabled={!project || !importPath} onClick={() => run("media.import", { path: importPath, start: 0 })}>
            {S.importBtn}
          </button>
        </div>
        <span className={s.title}>{S.bounce}</span>
        <div className={s.row}>
          <PathField value={bouncePath} onChange={setBouncePath} mode="save" exts={["wav", "mp3"]} placeholder={S.bouncePath} title={S.bounce} defaultName="mix.wav" disabled={!project} />
          {/\.mp3$/i.test(bouncePath) && (
            <select className={s.select} value={kbps} onChange={(e) => setKbps(e.target.value)} title="MP3 bitrate">
              {["128", "160", "192", "224", "256", "320"].map((k) => (
                <option key={k} value={k}>
                  {k} kbps
                </option>
              ))}
            </select>
          )}
          <button
            className={s.btn}
            disabled={!project || !bouncePath}
            onClick={async () => {
              const r = await run<{ path: string; frames: number }>("render.bounce", { path: bouncePath, tail_seconds: 1, mp3_kbps: Number(kbps) });
              if (r && project) notify("info", S.wrote(r.path, (r.frames / project.sample_rate).toFixed(1)));
            }}
          >
            {S.bounceBtn}
          </button>
        </div>
      </div>
    </div>
  );
}

function DriveSection() {
  const drive = useDaw((st) => st.drive);
  const list = useDaw((st) => st.driveProjects);
  const project = useDaw((st) => st.project);
  const path = useDaw((st) => st.path);
  const run = useDaw((st) => st.run);
  const [target, setTarget] = useState<Record<string, string>>({});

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
      {!drive.client ? (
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
              {drive.busy === "push" ? "…" : S.drivePush}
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
            {drive.linked ? ` · ${S.driveLinked}` : ""}
          </span>
          {list && (
            <div className={s.list}>
              {list.length === 0 && <span className={s.muted}>—</span>}
              {list.map((f) => (
                <div key={f.id} className={s.row}>
                  <span style={{ minWidth: 120 }}>{f.name}</span>
                  <PathField
                    value={dest(f.id, f.name)}
                    onChange={(v) => setTarget({ ...target, [f.id]: v })}
                    mode="save"
                    placeholder={S.drivePullTo}
                    title={S.drivePullTo}
                    defaultName={f.name}
                  />
                  <button className={s.btn} disabled={busy || !dest(f.id, f.name)} onClick={() => run("drive.pull", { id: f.id, path: dest(f.id, f.name) })}>
                    {drive.busy === "pull" ? "…" : S.drivePull}
                  </button>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
