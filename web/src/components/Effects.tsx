"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULT_EFFECTS, EFFECT_PARAMS, type EffectType, type Fx, type Preset } from "@/engine/protocol";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import { Knob } from "./Knob";
import { PathField } from "./FilePicker";
import s from "./ui.module.css";

/** Chains to start from; they need no files. */
export const BUILT_IN_TONES: Record<string, Fx[]> = {
  clean: [
    { type: "gate", threshold_db: -60, release_ms: 120, bypass: false },
    { type: "eq", low_db: -2, mid_db: -1.5, mid_hz: 500, high_db: 2.5, bypass: false },
    { type: "reverb", size: 0.4, damping: 0.5, mix: 0.14, bypass: false },
  ],
  ambient: [
    { type: "gate", threshold_db: -60, release_ms: 300, bypass: false },
    { type: "eq", low_db: -4, mid_db: 0, mid_hz: 900, high_db: 1.5, bypass: false },
    { type: "delay", ms: 420, feedback: 0.45, mix: 0.3, bypass: false },
    { type: "reverb", size: 0.9, damping: 0.35, mix: 0.4, bypass: false },
  ],
  vocal: [
    { type: "gate", threshold_db: -52, release_ms: 200, bypass: false },
    { type: "eq", low_db: -6, mid_db: -1.5, mid_hz: 350, high_db: 3, bypass: false },
    { type: "delay", ms: 110, feedback: 0.1, mix: 0.1, bypass: false },
    { type: "reverb", size: 0.5, damping: 0.5, mix: 0.16, bypass: false },
  ],
};

/** Saved tones: pick one for this track, or save its chain. */
export function Tones({ trackId, hasFx }: { trackId: number; hasFx: boolean }) {
  const { run, notify } = useDaw.getState();
  const conn = useDaw((st) => st.conn);
  const [list, setList] = useState<Preset[]>([]);
  const [name, setName] = useState("");
  const load = useCallback(async () => setList((await run<Preset[]>("preset.list")) ?? []), [run]);
  useEffect(() => {
    if (conn) void load();
  }, [conn, load]);
  const save = async () => {
    if (!name.trim() || !(await run("preset.save", { track_id: trackId, name: name.trim() }))) return;
    notify("info", S.toneSaved(name.trim()));
    setName("");
    await load();
  };
  return (
    <>
      <span className={s.title}>{S.tones}</span>
      <select
        className={s.select}
        value=""
        aria-label={S.tones}
        onChange={(e) => {
          const [kind, id] = e.target.value.split(":");
          if (kind === "own") void run("preset.apply", { track_id: trackId, id });
          else if (kind === "start") void run("fx.replace", { track_id: trackId, effects: BUILT_IN_TONES[id] });
          else if (kind === "del") void run("preset.delete", { id }).then(load);
        }}
      >
        <option value="">{S.chooseTone}</option>
        {list.length > 0 && (
          <optgroup label={S.yourTones}>
            {list.map((p) => (
              <option key={p.id} value={`own:${p.id}`}>
                {p.name}
              </option>
            ))}
          </optgroup>
        )}
        <optgroup label={S.builtInTones}>
          {Object.keys(BUILT_IN_TONES).map((k) => (
            <option key={k} value={`start:${k}`}>
              {S.toneNames[k]}
            </option>
          ))}
        </optgroup>
        {list.length > 0 && (
          <optgroup label={S.deleteTone}>
            {list.map((p) => (
              <option key={p.id} value={`del:${p.id}`}>
                ✕ {p.name}
              </option>
            ))}
          </optgroup>
        )}
      </select>
      <div className={s.row}>
        <input className={s.input} value={name} maxLength={80} placeholder={S.toneName} disabled={!hasFx} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void save()} />
        <button className={s.btn} disabled={!hasFx || !name.trim()} title={S.saveTone} onClick={() => void save()}>
          {S.driveClientSave}
        </button>
      </div>
    </>
  );
}

function FxCard({ trackId, index, fx, count }: { trackId: number; index: number; fx: Fx; count: number }) {
  const run = useDaw((st) => st.run);
  // Slider moves are sent at most ~30 times a second.
  const last = useRef(0);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const send = (next: Fx, now = false) => {
    if (pending.current) clearTimeout(pending.current);
    const go = () => {
      last.current = Date.now();
      run("fx.set", { track_id: trackId, index, effect: next });
    };
    if (now || Date.now() - last.current > 33) go();
    else pending.current = setTimeout(go, 33);
  };
  const params = EFFECT_PARAMS[fx.type];
  const v = fx as unknown as Record<string, number>;
  return (
    <div className={cx(s.fxCard, fx.bypass && s.fxOff)}>
      <div className={s.fxHead}>
        <button className={cx(s.power, !fx.bypass && s.lampLit)} onClick={() => send({ ...fx, bypass: !fx.bypass }, true)} title={S.bypass} aria-pressed={!fx.bypass}>
          <i />
          {S.fxNames[fx.type]}
        </button>
        <span className={s.spacer} />
        <button className={cx(s.btn, s.small)} disabled={index === 0} onClick={() => run("fx.move", { track_id: trackId, from: index, to: index - 1 })} title={S.fxEarlier}>
          ←
        </button>
        <button className={cx(s.btn, s.small)} disabled={index === count - 1} onClick={() => run("fx.move", { track_id: trackId, from: index, to: index + 1 })} title={S.fxLater}>
          →
        </button>
        <button className={cx(s.btn, s.small)} onClick={() => run("fx.remove", { track_id: trackId, index })} title={S.remove}>
          ✕
        </button>
      </div>
      {(fx.type === "cab" || fx.type === "nam") && <span className={s.fxFile} title={fx.media}>{fx.media}</span>}
      <div className={s.fxKnobs}>
        {params.map((p) => (
          <Knob
            key={p.key}
            label={S.fxLabels[p.key] ?? p.key}
            text={`${Number(v[p.key]).toFixed(p.step < 1 ? (p.step < 0.1 ? 2 : 1) : 0)}${p.unit ? ` ${p.unit}` : ""}`}
            value={v[p.key]}
            min={p.min}
            max={p.max}
            step={p.step}
            home={(DEFAULT_EFFECTS[fx.type] as unknown as Record<string, number>)[p.key]}
            log={p.unit === "Hz" || p.unit === "ms"}
            onChange={(x) => send({ ...fx, [p.key]: x } as Fx)}
          />
        ))}
      </div>
    </div>
  );
}

export function Effects() {
  const project = useDaw((st) => st.project);
  const selected = useDaw((st) => st.selectedTrack);
  const run = useDaw((st) => st.run);
  const conn = useDaw((st) => st.conn);
  const picker = useRef<HTMLInputElement>(null);
  const [fileFx, setFileFx] = useState<{ type: "cab" | "nam"; path: string } | null>(null);
  const t = project?.tracks.find((t) => t.id === selected);
  if (!t) return <div className={s.muted}>{S.selectTrack}</div>;
  const addFile = async (path = fileFx?.path ?? "") => {
    if (!fileFx || !path.trim()) return;
    const m = await run<{ media: string }>("media.add", { path: path.trim() });
    if (m) {
      await run("fx.add", { track_id: t.id, effect: { ...DEFAULT_EFFECTS[fileFx.type], media: m.media, bypass: false } });
      setFileFx(null);
    }
  };
  const addPicked = async (file: File) => {
    if (!fileFx || !conn?.addMediaFile) return;
    try {
      const m = await conn.addMediaFile(file);
      await run("fx.add", { track_id: t.id, effect: { ...DEFAULT_EFFECTS[fileFx.type], media: m.media, bypass: false } });
      setFileFx(null);
    } catch (e) {
      useDaw.getState().notify("error", e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div className={s.fxChain}>
      {t.fx.map((fx, i) => (
        <FxCard key={`${i}-${fx.type}`} trackId={t.id} index={i} fx={fx} count={t.fx.length} />
      ))}
      <div className={cx(s.section, s.fxSide)}>
        <span className={s.title}>{t.name}</span>
        <select
          className={s.select}
          value=""
          onChange={(e) => {
            const type = e.target.value as EffectType;
            if (type === "cab" || type === "nam") setFileFx({ type, path: "" });
            else if (type) run("fx.add", { track_id: t.id, effect: { ...DEFAULT_EFFECTS[type], bypass: false } });
          }}
        >
          <option value="">{S.addEffect}</option>
          {(Object.keys(S.fxNames) as EffectType[]).map((k) => (
            <option key={k} value={k}>
              {S.fxNames[k]}
            </option>
          ))}
        </select>
        <Tones trackId={t.id} hasFx={t.fx.length > 0} />
        {fileFx !== null && conn?.addMediaFile && (
          <div className={s.row}>
            <input
              ref={picker}
              type="file"
              accept={fileFx.type === "cab" ? "audio/*,.wav" : ".nam"}
              className={s.hidden}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void addPicked(f);
              }}
            />
            <button className={cx(s.btn, s.on)} onClick={() => picker.current?.click()}>
              {fileFx.type === "cab" ? S.chooseIr : S.chooseNam}
            </button>
            <button className={s.btn} onClick={() => setFileFx(null)}>
              ✕
            </button>
          </div>
        )}
        {fileFx !== null && !conn?.addMediaFile && (
          <>
            <div className={s.row}>
              <PathField
                value={fileFx.path}
                onChange={(path) => setFileFx({ ...fileFx, path })}
                mode="file"
                kind="ir-nam"
                exts={fileFx.type === "cab" ? ["wav"] : ["nam"]}
                placeholder={fileFx.type === "cab" ? S.cabPath : S.namPath}
                title={fileFx.type === "cab" ? S.loadIr : S.loadNam}
                onPick={(p) => addFile(p)}
              />
            </div>
            <div className={s.row}>
              <button className={cx(s.btn, s.on)} onClick={() => addFile()}>
                {fileFx.type === "cab" ? S.loadIr : S.loadNam}
              </button>
              <button className={s.btn} onClick={() => setFileFx(null)}>
                ✕
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
