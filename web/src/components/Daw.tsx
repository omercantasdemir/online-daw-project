"use client";

import { useEffect } from "react";
import { framesPerBar } from "@/engine/protocol";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { Arrange } from "./Arrange";
import { BottomPanel } from "./BottomPanel";
import { ConnectScreen } from "./ConnectScreen";
import { cx } from "./cx";
import { Deck } from "./Deck";
import { BusyCover, EngineDialog } from "./EngineDialog";
import { Notices } from "./Notices";
import { TopBar } from "./TopBar";
import { Transport } from "./Transport";
import { Tuner } from "./Tuner";
import s from "./ui.module.css";

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"]')) return;
      const el = e.target as HTMLElement;
      if (el && (el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA")) return;
      const st = useDaw.getState();
      const { project, status, run, selectedClip, view, setView } = st;
      if (!project || st.connState !== "ready") return;
      const mod = e.ctrlKey || e.metaKey;
      const findAudio = () => project.tracks.flatMap((t) => t.clips).find((c) => c.id === selectedClip);
      const isDrum = () => project.tracks.some((t) => t.drums.some((d) => d.id === selectedClip));
      let handled = true;
      if (e.code === "Space") st.playStop();
      else if (mod && e.key.toLowerCase() === "z") run(e.shiftKey ? "edit.redo" : "edit.undo");
      else if (mod && e.key.toLowerCase() === "y") run("edit.redo");
      else if (mod && e.key.toLowerCase() === "d") {
        const c = findAudio();
        if (c) run("clip.duplicate", { clip_id: c.id, start: c.start + c.length });
      } else if (mod) handled = false;
      else if (e.key === "r" || e.key === "R") st.record();
      else if (e.key === "a" || e.key === "A") st.setLineMode();
      else if (e.key === "k" || e.key === "K") run("transport.metronome", { on: !project.metronome });
      else if (e.key === "l" || e.key === "L") {
        if (project.loop_range) run("transport.loop", { ...project.loop_range, enabled: !project.loop_enabled });
        else {
          const bar = framesPerBar(project);
          const start = Math.round(Math.floor(status.position / bar) * bar);
          run("transport.loop", { start, end: Math.round(start + 4 * bar), enabled: true });
        }
      } else if (e.key === "s" || e.key === "S") {
        const c = findAudio();
        if (c && status.position > c.start && status.position < c.start + c.length) run("clip.split", { clip_id: c.id, at: status.position });
      } else if (e.key === "Delete" || e.key === "Backspace") {
        if (findAudio()) run("clip.delete", { clip_id: selectedClip });
        else if (isDrum()) run("drums.delete", { clip_id: selectedClip });
      } else if (e.key === "Home") run("transport.locate", { frame: 0 });
      else if (e.key === "+" || e.key === "=") setView({ fpp: Math.max(8, view.fpp / 1.5) });
      else if (e.key === "-") setView({ fpp: Math.min(20000, view.fpp * 1.5) });
      else handled = false;
      if (handled) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

export function Daw() {
  const connState = useDaw((st) => st.connState);
  const connect = useDaw((st) => st.connect);
  const edges = useDaw((st) => st.edges);
  // Every component below reads `S` while rendering: re-rendering from here switches them all.
  useDaw((st) => st.lang);
  useShortcuts();
  useEffect(() => {
    useDaw.getState().initLang();
  }, []);
  useEffect(() => {
    // ?demo opens the mock; ?engine=ws://… points at another engine address. Otherwise carry on
    // where the work was done last; a first visit gets to choose.
    const q = new URLSearchParams(window.location.search);
    if (window.location.hash === "#stems") {
      // Opened by a stem splitter page: a reload carries on normally.
      void useDaw.getState().openStems().finally(() => window.history.replaceState(null, "", window.location.pathname + window.location.search));
    } else if (q.has("demo")) connect("mock");
    else if (q.get("engine")) connect("engine", q.get("engine")!);
    else {
      const mode = q.has("browser") ? "browser" : useDaw.getState().lastMode();
      if (mode) connect(mode);
    }
  }, [connect]);
  if (connState !== "ready") {
    return (
      <>
        <ConnectScreen />
        <BusyCover />
        <Notices />
      </>
    );
  }
  return (
    <div className={cx(s.app, s[`edge_${edges}`])}>
      <Deck />
      <TopBar />
      <Arrange />
      <div className={s.console}>
        <BottomPanel />
        <Transport />
      </div>
      <div className={s.footer}>{S.shortcuts}</div>
      <EngineDialog />
      <Tuner />
      <BusyCover />
      <Notices />
    </div>
  );
}
