"use client";

import { EDGES, type Edges, useDaw } from "@/store";
import { S } from "@/strings";
import s from "./ui.module.css";

/** Setup: what the machine's sides are made of. */
export function EdgesSection() {
  const edges = useDaw((st) => st.edges);
  const setEdges = useDaw((st) => st.setEdges);
  return (
    <div className={s.section}>
      <span className={s.title}>{S.look}</span>
      <label className={s.row}>
        <span className={s.muted}>{S.edges}</span>
        <select className={s.select} value={edges} onChange={(e) => setEdges(e.target.value as Edges)}>
          {EDGES.map((x) => (
            <option key={x} value={x}>
              {S.edgeNames[x]}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
