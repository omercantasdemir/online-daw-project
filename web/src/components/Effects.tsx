"use client";

import { useRef, useState } from "react";
import { DEFAULT_EFFECTS, EFFECT_PARAMS, type EffectType, type Fx } from "@/engine/protocol";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { cx } from "./cx";
import { PathField } from "./FilePicker";
import s from "./ui.module.css";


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
        <span className={s.title}>{S.fxNames[fx.type]}</span>
        <span className={s.spacer} />
        <button className={cx(s.btn, s.small)} disabled={index === 0} onClick={() => run("fx.move", { track_id: trackId, from: index, to: index - 1 })} title={S.fxEarlier}>
          ←
        </button>
        <button className={cx(s.btn, s.small)} disabled={index === count - 1} onClick={() => run("fx.move", { track_id: trackId, from: index, to: index + 1 })} title={S.fxLater}>
          →
        </button>
        <button className={cx(s.btn, s.small, !fx.bypass && s.on)} onClick={() => send({ ...fx, bypass: !fx.bypass }, true)} title={S.bypass}>
          ⏻
        </button>
        <button className={cx(s.btn, s.small)} onClick={() => run("fx.remove", { track_id: trackId, index })} title={S.remove}>
          ✕
        </button>
      </div>
      {(fx.type === "cab" || fx.type === "nam") && <span className={s.muted}>{fx.media}</span>}
      {params.map((p) => (
        <label key={p.key} className={s.param}>
          <span>{S.fxLabels[p.key] ?? p.key}</span>
          <input type="range" min={p.min} max={p.max} step={p.step} value={v[p.key]} onChange={(e) => send({ ...fx, [p.key]: Number(e.target.value) } as Fx)} />
          <span className={s.muted}>
            {Number(v[p.key]).toFixed(p.step < 1 ? (p.step < 0.1 ? 2 : 1) : 0)} {p.unit}
          </span>
        </label>
      ))}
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
      <div className={s.section} style={{ width: 230 }}>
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
