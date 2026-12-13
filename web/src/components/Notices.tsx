"use client";

import { useDaw } from "@/store";
import s from "./ui.module.css";

export function Notices() {
  const notices = useDaw((st) => st.notices);
  const dismiss = useDaw((st) => st.dismiss);
  return (
    <div className={s.notices}>
      {notices.map((n) => (
        <div key={n.id} className={`${s.notice} ${s["notice" + n.level] ?? ""}`} onClick={() => dismiss(n.id)}>
          {n.text}
        </div>
      ))}
    </div>
  );
}
