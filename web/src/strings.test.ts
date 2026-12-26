import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_EFFECTS, EFFECT_PARAMS, type EffectType } from "@/engine/protocol";
import { SNAPS } from "@/lib/audio-math";
import { DICTS, type Lang, S, type Strings, applyLang, initialLang } from "@/strings";

const LANG_IDS: Lang[] = ["en", "tr"];

afterEach(() => {
  applyLang("en");
});

describe("strings dictionary", () => {
  it("keeps top-level and nested keys identical across English and Turkish", () => {
    expect(Object.keys(DICTS.tr).sort()).toEqual(Object.keys(DICTS.en).sort());
    expect(Object.keys(DICTS.tr.fxNames).sort()).toEqual(Object.keys(DICTS.en.fxNames).sort());
    expect(Object.keys(DICTS.tr.fxLabels).sort()).toEqual(Object.keys(DICTS.en.fxLabels).sort());
    expect(Object.keys(DICTS.tr.kit).sort()).toEqual(Object.keys(DICTS.en.kit).sort());
    expect(Object.keys(DICTS.tr.snaps).sort()).toEqual(Object.keys(DICTS.en.snaps).sort());
  });

  it("covers every Snap, EffectType, and EFFECT_PARAMS key in both languages", () => {
    const effectTypes = Object.keys(DEFAULT_EFFECTS) as EffectType[];
    const paramKeys = Object.values(EFFECT_PARAMS).flatMap((params) => params.map((p) => p.key));

    for (const lang of LANG_IDS) {
      const dict = DICTS[lang];
      for (const snap of SNAPS) {
        expect(dict.snaps[snap]?.trim().length).toBeGreaterThan(0);
      }
      for (const fx of effectTypes) {
        expect(dict.fxNames[fx]?.trim().length).toBeGreaterThan(0);
      }
      for (const key of paramKeys) {
        expect(dict.fxLabels[key]?.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("has non-empty values for every string, nested record entry, and formatter", () => {
    const formatSamples: Record<string, (d: Strings) => string> = {
      audioStatus: (d) => d.audioStatus(48, "128", 0),
      trackName: (d) => d.trackName(2),
      fxCount: (d) => d.fxCount(3),
      drumClipLabel: (d) => d.drumClipLabel(2),
      panHelp: (d) => d.panHelp("C"),
      step: (d) => d.step(1),
      clipRange: (d) => d.clipRange("1.000", "3.000"),
      deviceSummary: (d) => d.deviceSummary("In", "Out", 2, 2, "128", "2.7"),
      inCh: (d) => d.inCh(2),
      outCh: (d) => d.outCh(2),
      inN: (d) => d.inN(1),
      roundTrip: (d) => d.roundTrip("6.50", 312, "0.97"),
      wrote: (d) => d.wrote("mix.wav", "10.0"),
      drivePushed: (d) => d.drivePushed(2, 1),
      browserFailed: (d) => d.browserFailed("no storage"),
      nowInEngine: (d) => d.nowInEngine("/home/me/Song"),
      storageUsed: (d) => d.storageUsed("3 MB"),
      stemsComing: (d) => d.stemsComing("Song", 2, 6),
      stemsHere: (d) => d.stemsHere(6),
      stemsFailed: (d) => d.stemsFailed("no room"),
      mediaLost: (d) => d.mediaLost(2),
      saveFailed: (d) => d.saveFailed("full"),
      drivePulledHere: (d) => d.drivePulledHere(4),
      deleted: (d) => d.deleted("Guitar"),
      countIn: (d) => d.countIn(1),
      countInShort: (d) => d.countInShort(0),
      takeOf: (d) => d.takeOf(1, 3),
      toneSaved: (d) => d.toneSaved("AJFA"),
      drivePulled: (d) => d.drivePulled("/demo/Demo", 3),
    };

    for (const lang of LANG_IDS) {
      const dict = DICTS[lang];
      for (const [key, val] of Object.entries(dict)) {
        if (typeof val === "string") {
          expect(val.trim().length, `${lang}.${key}`).toBeGreaterThan(0);
        } else if (typeof val === "function") {
          expect(formatSamples[key], `missing sample for formatter ${key}`).toBeDefined();
          expect(formatSamples[key](dict).trim().length, `${lang}.${key}()`).toBeGreaterThan(0);
        } else if (typeof val === "object" && val !== null) {
          for (const [subKey, subVal] of Object.entries(val)) {
            expect(typeof subVal, `${lang}.${key}.${subKey}`).toBe("string");
            expect(String(subVal).trim().length, `${lang}.${key}.${subKey}`).toBeGreaterThan(0);
          }
        }
      }
    }
  });

  it("switches S in place with applyLang and round-trips cleanly", () => {
    applyLang("tr");
    expect(S.play).toBe("Çal");
    expect(S.spaceKey).toBe("Boşluk");
    expect(S.snaps.bar).toBe("ölçü");
    expect(S.snaps.off).toBe("kapalı");
    expect(S.audioStatus(48, "128", 2)).toBe("48 kHz · 128 · kesinti 2");
    expect(S.fxCount(2)).toBe("2 efekt");
    expect(S.revTag).toBe("◀ ters");
    expect(S.clipRange("2.000", "10.000")).toBe("2.000 sn → 10.000 sn");
    expect(S.inCh(2)).toBe("2 giriş");
    expect(S.outCh(4)).toBe("4 çıkış");
    expect(S.mp3Bitrate).toBe("MP3 bit hızı");
    expect(S.drumTrackName).toBe("Davul");

    applyLang("en");
    expect(S.play).toBe("Play");
    expect(S.spaceKey).toBe("Space");
    expect(S.snaps.bar).toBe("bar");
    expect(S.snaps.off).toBe("off");
    expect(S.audioStatus(48, "128", 2)).toBe("48 kHz · 128 · xruns 2");
    expect(S.fxCount(2)).toBe("2 fx");
    expect(S.revTag).toBe("◀ rev");
    expect(S.clipRange("2.000", "10.000")).toBe("2.000 s → 10.000 s");
    expect(S.inCh(2)).toBe("2 in");
    expect(S.outCh(4)).toBe("4 out");
    expect(S.mp3Bitrate).toBe("MP3 bitrate");
    expect(S.drumTrackName).toBe("Drums");
  });

  it("detects initialLang from saved preference or browser locale", () => {
    expect(initialLang("tr", "en-US")).toBe("tr");
    expect(initialLang("en", "tr-TR")).toBe("en");
    expect(initialLang(null, "tr-TR")).toBe("tr");
    expect(initialLang(null, "TR")).toBe("tr");
    expect(initialLang("fr", "tr-TR")).toBe("tr");
    expect(initialLang(null, "en-US")).toBe("en");
    expect(initialLang(null, undefined)).toBe("en");
  });
});
