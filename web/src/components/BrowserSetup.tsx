"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AUDIO_ACCEPT } from "@/browser/decode";
import type { WavFormat } from "@/browser/wav";
import type { AudioFilesHandler } from "@/engine/conn";
import { formatSize } from "@/lib/file-picker";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import { DriveSection } from "./DriveSection";
import { EdgesSection } from "./Edges";
import { EngineDownloadLink } from "./EngineDialog";
import s from "./ui.module.css";

interface Recent {
  path: string;
  name: string;
}

/** The Setup tab in browser mode: projects, Drive, import / export, moving to the engine. */
export function BrowserSetup({ onAudioFiles }: { onAudioFiles: AudioFilesHandler }) {
  const project = useDaw((st) => st.project);
  const path = useDaw((st) => st.path);
  const run = useDaw((st) => st.run);
  const notify = useDaw((st) => st.notify);
  const goToEngine = useDaw((st) => st.continueInEngine);
  const files = useRef<HTMLInputElement>(null);
  const [list, setList] = useState<Recent[]>([]);
  const [used, setUsed] = useState<number | null>(null);
  const [newName, setNewName] = useState("");
  const [sure, setSure] = useState<string | null>(null);
  const [format, setFormat] = useState<WavFormat>("pcm24");
  const [name, setName] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const r = await run<Recent[]>("project.recent");
    if (Array.isArray(r)) setList(r);
    const e = await navigator.storage?.estimate?.().catch(() => null);
    if (e?.usage) setUsed(e.usage);
  }, [run]);
  useEffect(() => {
    void refresh();
  }, [refresh, path, project?.name]);

  const create = async () => {
    await run("project.new", { name: newName.trim() || S.newSongName });
    setNewName("");
  };
  const rename = () => {
    const n = name?.trim();
    if (n && n !== project?.name) void run("project.set", { name: n });
    setName(null);
  };

  return (
    <div className={s.form}>
      <div className={s.section}>
        <span className={s.title}>{S.project}</span>
        <div className={s.row}>
          <input
            className={s.input}
            aria-label={S.projectName}
            title={S.projectName}
            value={name ?? project?.name ?? ""}
            onChange={(e) => setName(e.target.value)}
            onBlur={rename}
            onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          />
        </div>
        <form
          className={s.row}
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <input className={s.input} value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={S.newSongName} aria-label={S.newProject} />
          <button className={cx(s.btn, s.on)}>{S.create}</button>
        </form>
        <span className={s.muted}>{S.browserProjects}</span>
        <div className={s.list}>
          {list.map((r) => (
            <div key={r.path} className={s.row}>
              <button className={s.link} style={{ flex: 1, textAlign: "left", fontWeight: r.path === path ? 600 : 400 }} disabled={r.path === path} onClick={() => run("project.open", { path: r.path })}>
                {r.name}
              </button>
              {r.path !== path && (
                <button
                  className={cx(s.btn, s.small, sure === r.path && s.rec)}
                  title={S.deleteProject}
                  aria-label={S.deleteProject}
                  onBlur={() => setSure(null)}
                  onClick={async () => {
                    if (sure !== r.path) return setSure(r.path);
                    setSure(null);
                    await run("project.delete", { path: r.path });
                    await refresh();
                  }}
                >
                  {sure === r.path ? S.deleteSure : "✕"}
                </button>
              )}
            </div>
          ))}
        </div>
        {used != null && <span className={s.muted}>{S.storageUsed(formatSize(used))}</span>}
      </div>

      <DriveSection />

      <div className={s.section}>
        <span className={s.title}>{S.importAudio}</span>
        <input
          ref={files}
          type="file"
          accept={AUDIO_ACCEPT}
          multiple
          className={s.hidden}
          onChange={(e) => {
            const picked = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (picked.length > 0) void onAudioFiles(picked, null, 0);
          }}
        />
        <div className={s.row}>
          <button type="button" className={cx(s.btn, s.on)} disabled={!project} onClick={() => files.current?.click()}>
            {S.importAudioBtn}
          </button>
        </div>
        <span className={s.muted}>{S.importAudioHint}</span>
        <span className={s.title}>{S.exportWav}</span>
        <div className={s.row}>
          <select className={s.select} value={format} onChange={(e) => setFormat(e.target.value as WavFormat)} aria-label={S.exportWav}>
            <option value="pcm16">WAV 16 bit</option>
            <option value="pcm24">WAV 24 bit</option>
            <option value="f32">WAV 32 bit float</option>
          </select>
          <button
            className={s.btn}
            disabled={!project}
            onClick={async () => {
              const r = await run<{ path: string; frames: number }>("render.bounce", { format, tail_seconds: 1 });
              if (r && project) notify("info", S.wrote(r.path, (r.frames / project.sample_rate).toFixed(1)));
            }}
          >
            {S.exportBtn}
          </button>
        </div>
        <span className={s.muted}>{S.exportHelp}</span>
      </div>

      <div className={s.section}>
        <span className={s.title}>{S.engineSection}</span>
        <span className={s.muted}>{S.needEngineHelp}</span>
        <EngineDownloadLink />
        <div className={s.row}>
          <button className={s.btn} disabled={!project} onClick={() => void goToEngine()}>
            {S.haveEngine}
          </button>
        </div>
      </div>
      <EdgesSection />
    </div>
  );
}
