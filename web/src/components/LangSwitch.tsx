"use client";

import { useDaw } from "@/store";
import { LANGS, S } from "@/strings";
import { cx } from "./cx";
import s from "./ui.module.css";

export function LangSwitch() {
  const lang = useDaw((st) => st.lang);
  const setLang = useDaw((st) => st.setLang);
  return (
    <div className={s.group} role="group" aria-label={S.language}>
      {LANGS.map((l) => (
        <button key={l.id} className={cx(s.btn, lang === l.id && s.on)} onClick={() => setLang(l.id)} aria-pressed={lang === l.id}>
          {l.label}
        </button>
      ))}
    </div>
  );
}
