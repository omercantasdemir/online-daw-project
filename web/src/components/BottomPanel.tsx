"use client";

import { type Panel, useDaw } from "@/store";
import { S } from "@/strings";
import { ClipPanel } from "./ClipPanel";
import { cx } from "./cx";
import { DrumEditor } from "./DrumEditor";
import { Effects } from "./Effects";
import { Mixer } from "./Mixer";
import { Setup } from "./Setup";
import s from "./ui.module.css";

// Read at render time, so a language switch shows at once.
const TABS: [Panel, () => string][] = [
  ["mixer", () => S.mixer],
  ["fx", () => S.effects],
  ["drums", () => S.drums],
  ["clip", () => S.clip],
  ["setup", () => S.setup],
];

export function BottomPanel() {
  const panel = useDaw((st) => st.panel);
  const setPanel = useDaw((st) => st.setPanel);
  return (
    <div className={s.bottom}>
      <div className={s.tabs}>
        {TABS.map(([id, label]) => (
          <button key={id} className={cx(s.tab, panel === id && s.tabOn)} onClick={() => setPanel(id)}>
            {label()}
          </button>
        ))}
      </div>
      <div className={s.panelBody}>
        {panel === "mixer" && <Mixer />}
        {panel === "fx" && <Effects />}
        {panel === "drums" && <DrumEditor />}
        {panel === "clip" && <ClipPanel />}
        {panel === "setup" && <Setup />}
      </div>
    </div>
  );
}
