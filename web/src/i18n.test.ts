import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Import all UI modules while the default language is English to verify no labels are frozen at import time.
import { Arrange } from "@/components/Arrange";
import { BottomPanel } from "@/components/BottomPanel";
import { ClipMenu } from "@/components/ClipMenu";
import { ClipPanel } from "@/components/ClipPanel";
import { ConnectScreen } from "@/components/ConnectScreen";
import { Daw } from "@/components/Daw";
import { DrumEditor } from "@/components/DrumEditor";
import { Effects } from "@/components/Effects";
import { FilePicker, type PickMode } from "@/components/FilePicker";
import { LangSwitch } from "@/components/LangSwitch";
import { Mixer } from "@/components/Mixer";
import { Setup } from "@/components/Setup";
import { Deck } from "@/components/Deck";
import { TopBar } from "@/components/TopBar";
import { Transport } from "@/components/Transport";
import { ERR_NOT_REACHABLE } from "@/engine/conn";
import { useDaw } from "@/store";
import { S } from "@/strings";
import { audioClipMenu, drumClipMenu } from "@/timeline/clip-menu";
import { drawTimeline } from "@/timeline/draw";

const flush = () => new Promise((r) => setTimeout(r, 0));

function render(node: React.ReactElement): string {
  return renderToStaticMarkup(node);
}

/** Captures every text label drawn onto the timeline canvas. */
function captureTimelineText(): string[] {
  const texts: string[] = [];
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textBaseline: "",
    globalAlpha: 1,
    fillRect() {},
    strokeRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    rect() {},
    clip() {},
    closePath() {},
    fill() {},
    createLinearGradient: () => ({ addColorStop() {} }),
    save() {},
    restore() {},
    translate() {},
    fillText(text: string) {
      texts.push(text);
    },
  } as unknown as CanvasRenderingContext2D;

  const st = useDaw.getState();
  drawTimeline(ctx, {
    project: st.project!,
    view: st.view,
    width: 1200,
    height: 400,
    scrollY: 0,
    position: st.status.position,
    peaks: null,
    selectedClip: st.selectedClip,
    preview: null,
  });
  return texts;
}

beforeEach(() => {
  // In renderToStaticMarkup, React's useSyncExternalStore calls getServerSnapshot (Zustand's
  // initial state). Forward to getSnapshot so SSR tests render live Zustand store transitions.
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_subscribe, getSnapshot) => getSnapshot());
});

afterEach(() => {
  vi.restoreAllMocks();
  useDaw.getState().disconnect();
  useDaw.getState().setLang("en");
  useDaw.setState({ connState: "idle", lastError: null, selectedClip: null, selectedTrack: null, panel: "mixer", drive: null, driveProjects: null });
});

describe("Turkish ?demo rendering and reactive i18n", () => {
  it("maps ERR_NOT_REACHABLE to localized offline copy on ConnectScreen while keeping engine errors intact", () => {
    useDaw.getState().setLang("tr");

    useDaw.setState({ connState: "connecting", lastError: null });
    expect(render(createElement(ConnectScreen))).toContain("Bağlanıyor…");

    useDaw.setState({ connState: "offline", lastError: ERR_NOT_REACHABLE });
    const offlineTr = render(createElement(ConnectScreen));
    expect(offlineTr).toContain("Motorla kayıt yap");
    expect(offlineTr).toContain("Motora ulaşılamıyor");
    expect(offlineTr).toContain("Demoyu dene (motorsuz)");
    expect(offlineTr).not.toContain("engine not reachable");

    useDaw.setState({ connState: "offline", lastError: "connection reset by engine" });
    const customErr = render(createElement(ConnectScreen));
    expect(customErr).toContain("connection reset by engine");

    useDaw.setState({ connState: "pairing", lastError: "wrong code" });
    const pairTr = render(createElement(ConnectScreen));
    expect(pairTr).toContain("Bu tarayıcıyı eşle");
    expect(pairTr).toContain("Eşle");
    expect(pairTr).toContain("wrong code");

    useDaw.getState().setLang("en");
    useDaw.setState({ connState: "connecting", lastError: null });
    expect(render(createElement(ConnectScreen))).toContain("Connecting…");

    useDaw.setState({ connState: "offline", lastError: ERR_NOT_REACHABLE });
    const offlineEn = render(createElement(ConnectScreen));
    expect(offlineEn).toContain("Engine not reachable");
    expect(offlineEn).not.toContain("Motora ulaşılamıyor");
  });

  it("renders every tab, dialog, menu, and canvas in Turkish in ?demo mode and switches back to English", async () => {
    const st = useDaw.getState();
    await st.connect("mock");
    await flush();
    await useDaw.getState().run("devices.open");
    // Reverse the first audio clip so the canvas reverse badge is drawn too.
    const guitarTrack = useDaw.getState().project!.tracks[0];
    const guitarClip = guitarTrack.clips[0];
    const drumTrack = useDaw.getState().project!.tracks[2];
    const drumClip = drumTrack.drums[0];
    await useDaw.getState().run("clip.set", { clip_id: guitarClip.id, reverse: true });
    await flush();

    // Switch to Turkish after all components were imported under English.
    useDaw.getState().setLang("tr");

    // TopBar & Arrange & Daw shell
    const topHtml = [Deck, TopBar, Transport].map((c) => render(createElement(c as React.FC))).join("\n");
    expect(topHtml).toContain("Çal / Durdur (Boşluk)");
    expect(topHtml).toContain("48 kHz · 128 · kesinti 0");
    expect(topHtml).toContain('<option value="bar">ölçü</option>');
    expect(topHtml).toContain('<option value="beat" selected="">vuruş</option>');
    expect(topHtml).toContain('<option value="1/8">1/8</option>');
    expect(topHtml).toContain('<option value="1/16">1/16</option>');
    expect(topHtml).toContain('<option value="off">kapalı</option>');

    const arrangeHtml = render(createElement(Arrange));
    expect(topHtml).toContain("+ Ses kanalı");
    expect(topHtml).toContain("+ Davul kanalı");
    expect(topHtml).toContain("Kayıt");
    expect(arrangeHtml).toContain('title="Yeniden adlandırmak için çift tıkla"');
    expect(arrangeHtml).toContain('title="Kayıt için hazırla"');
    expect(arrangeHtml).toContain('title="Girişi bu kanaldan dinle"');
    expect(arrangeHtml).toContain("<option value=\"0\" selected=\"\">giriş 1</option>");
    expect(arrangeHtml).toContain("<option value=\"1\">giriş 2</option>");
    expect(arrangeHtml).toContain("2 efekt");

    // Timeline canvas text (reversed clip tag + drum clip label)
    const canvasTr = captureTimelineText().join(" | ");
    expect(canvasTr).toContain("◀ ters");
    expect(canvasTr).toContain("Davul · 2 ölçü");

    // BottomPanel tabs + Mixer
    useDaw.getState().setPanel("mixer");
    const dawHtml = render(createElement(Daw));
    expect(dawHtml).toContain("Mikser");
    expect(dawHtml).toContain("Efektler");
    expect(dawHtml).toContain("Davul");
    expect(dawHtml).toContain("Klip");
    expect(dawHtml).toContain("Kurulum");
    expect(dawHtml).toContain("Boşluk çal/durdur");

    const mixerHtml = render(createElement(Mixer));
    expect(mixerHtml).toContain('title="Tepe seviyesi (kırpma ışığını temizlemek için tıkla)"');
    expect(mixerHtml).toContain('title="Çift tık: 0 dB"');
    expect(mixerHtml).toContain('title="Pan C (çift tık: orta)"');

    // Effects tab (selected track + unselected track)
    useDaw.getState().select(null, guitarTrack.id);
    const fxHtml = render(createElement(Effects));
    expect(fxHtml).toContain('title="Öne al"');
    expect(fxHtml).toContain('title="Arkaya al"');
    expect(fxHtml).toContain('title="Devre dışı"');
    expect(fxHtml).toContain('title="Kaldır"');
    expect(fxHtml).toContain("Efekt ekle…");
    expect(fxHtml).toContain("Gürültü kapısı");
    expect(fxHtml).toContain("Eşik");
    expect(fxHtml).toContain("Bırakma");

    useDaw.getState().select(null, null);
    expect(render(createElement(Effects))).toContain("Efektlerini görmek için bir kanal seç.");

    // Drums tab (selected drum clip + unselected state)
    useDaw.getState().select(drumClip.id, drumTrack.id);
    const drumsHtml = render(createElement(DrumEditor));
    expect(drumsHtml).toContain("Ölçü");
    expect(drumsHtml).toContain("Adım / ölçü");
    expect(drumsHtml).toContain("Satır ekle");
    expect(drumsHtml).toContain("Sil");
    expect(drumsHtml).toContain("tık = aç/kapat · shift+tık = vurgu");
    expect(drumsHtml).toContain("Trampet");
    expect(drumsHtml).toContain('title="adım 1');

    useDaw.getState().select(null, drumTrack.id);
    const drumsEmptyHtml = render(createElement(DrumEditor));
    expect(drumsEmptyHtml).toContain("Desenini düzenlemek için zaman çizelgesinde bir davul klibi seç (ya da ekle).");
    expect(drumsEmptyHtml).toContain("Çalma imlecine 1 ölçülük desen ekle");

    // Clip tab (selected audio clip + unselected state)
    useDaw.getState().select(guitarClip.id, guitarTrack.id);
    const clipHtml = render(createElement(ClipPanel));
    expect(clipHtml).toContain("Kazanç");
    expect(clipHtml).toContain("Ters çevir");
    expect(clipHtml).toContain("İmleçten böl");
    expect(clipHtml).toContain("Arkasına kopyala");
    expect(clipHtml).toContain("Sil");
    expect(clipHtml).toContain("2.000 sn → 10.000 sn");

    useDaw.getState().select(null, guitarTrack.id);
    expect(render(createElement(ClipPanel))).toContain("Zaman çizelgesinde bir ses klibi seç.");

    // Setup tab (including Drive no-client, signed-out, and signed-in + list states)
    useDaw.setState({
      drive: { client: false, signed_in: false, busy: null, linked: false, config_dir: "/demo/.config/daw-engine" },
      driveProjects: null,
    });
    expect(render(createElement(Setup))).toContain("Drive senkronu için bir Google OAuth istemcisi");

    useDaw.setState({
      drive: { client: true, signed_in: false, busy: "login", linked: false, config_dir: "/demo/.config/daw-engine" },
      driveProjects: null,
    });
    const setupSignedOutHtml = render(createElement(Setup));
    expect(setupSignedOutHtml).toContain("Google ile giriş yap");
    expect(setupSignedOutHtml).toContain("Açılan tarayıcı sekmesinde girişi tamamla…");

    useDaw.setState({
      drive: { client: true, signed_in: true, busy: null, linked: true, config_dir: "/demo/.config/daw-engine" },
      driveProjects: [{ id: "d1", name: "Old song" }],
    });
    const setupHtml = render(createElement(Setup));
    expect(setupHtml).toContain("Ses cihazı");
    expect(setupHtml).toContain("Varsayılan");
    expect(setupHtml).toContain("Tampon");
    expect(setupHtml).toContain("Cihazı aç");
    expect(setupHtml).toContain("2 giriş / 2 çıkış · 128 örnek");
    expect(setupHtml).toContain("Gecikmeyi ölç");
    expect(setupHtml).toContain("Kayıt kaydırması");
    expect(setupHtml).toContain("Yeni proje…");
    expect(setupHtml).toContain("WAV içe aktar");
    expect(setupHtml).toContain("WAV ya da MP3 olarak dışa aktar");
    expect(setupHtml).toContain("Bu projeyi gönder");
    expect(setupHtml).toContain("Drive&#x27;daki projeler");
    expect(setupHtml).toContain("bu proje Drive&#x27;da");

    // Right-click clip menus (audio + drum)
    expect(setupHtml).toContain("Makinenin kenarları");
    const project = useDaw.getState().project!;
    const audioMenuHtml = render(
      createElement(ClipMenu, {
        x: 10,
        y: 10,
        rows: audioClipMenu(project, project.tracks[0].clips[0], guitarClip.start + 48000, 24000, S),
        onClose() {},
      }),
    );
    expect(audioMenuHtml).toContain("Buradan böl");
    expect(audioMenuHtml).toContain("Arkasına kopyala");
    expect(audioMenuHtml).toContain("Ters çevir");
    expect(audioMenuHtml).toContain("1 vuruş");
    expect(audioMenuHtml).toContain("yok");
    expect(audioMenuHtml).toContain("Sil");

    const drumMenuHtml = render(
      createElement(ClipMenu, {
        x: 10,
        y: 10,
        rows: drumClipMenu(project, drumTrack.id, drumClip, S),
        onClose() {},
      }),
    );
    expect(drumMenuHtml).toContain("Deseni düzenle");
    expect(drumMenuHtml).toContain("Arkasına kopyala");
    expect(drumMenuHtml).toContain("Sil");

    // FilePicker dialog across all 4 modes
    const pickerHtmlByMode: Record<PickMode, string> = {
      file: render(createElement(FilePicker, { mode: "file", exts: ["wav"], onPick() {}, onClose() {} })),
      dir: render(createElement(FilePicker, { mode: "dir", onPick() {}, onClose() {} })),
      project: render(createElement(FilePicker, { mode: "project", onPick() {}, onClose() {} })),
      save: render(createElement(FilePicker, { mode: "save", defaultName: S.newSongName, onPick() {}, onClose() {} })),
    };
    expect(pickerHtmlByMode.file).toContain("Dosya seç");
    expect(pickerHtmlByMode.file).toContain("Ana klasör");
    expect(pickerHtmlByMode.file).toContain("Burada bir şey yok.");
    expect(pickerHtmlByMode.file).toContain("Aç");
    expect(pickerHtmlByMode.dir).toContain("Bu klasörü kullan");
    expect(pickerHtmlByMode.project).toContain("Açmak için bir projeye (♪) tıkla.");
    expect(pickerHtmlByMode.save).toContain("Seç");
    expect(pickerHtmlByMode.save).toContain("Yeni şarkı");

    // LangSwitch accessibility label and active Turkish button
    const langHtml = render(createElement(LangSwitch));
    expect(langHtml).toContain('aria-label="Dil"');
    expect(langHtml).toContain('aria-pressed="true">TR</button>');

    // No previously hardcoded English UI strings leak into Turkish output
    const allTurkishOutput = [
      topHtml,
      arrangeHtml,
      canvasTr,
      dawHtml,
      mixerHtml,
      fxHtml,
      drumsHtml,
      drumsEmptyHtml,
      clipHtml,
      setupHtml,
      audioMenuHtml,
      drumMenuHtml,
      ...Object.values(pickerHtmlByMode),
    ].join("\n");

    for (const leaked of [
      "(Space)",
      "xruns",
      "Double-click to rename",
      "Arm for recording",
      "Hear the input through this track",
      ">in 1<",
      ">2 fx<",
      "◀ rev",
      "Peak (click clears the clip light)",
      'title="Earlier"',
      'title="Later"',
      "click = on/off",
      "shift+click = accent",
      "2.000 s → 10.000 s",
      "MP3 bitrate",
      "engine not reachable",
    ]) {
      expect(allTurkishOutput, `leaked English UI string: ${leaked}`).not.toContain(leaked);
    }

    // Switching back to English updates all already-imported components and canvas cleanly
    useDaw.getState().setLang("en");
    useDaw.getState().setPanel("mixer");
    const topEn = [Deck, TopBar, Transport].map((c) => render(createElement(c as React.FC))).join("\n");
    expect(topEn).toContain("Play / Stop (Space)");
    expect(topEn).toContain("48 kHz · 128 · xruns 0");
    expect(topEn).toContain('<option value="bar">bar</option>');
    expect(topEn).toContain('<option value="off">off</option>');

    const arrangeEn = render(createElement(Arrange));
    expect(arrangeEn).toContain('title="Double-click to rename"');
    expect(arrangeEn).toContain('title="Arm for recording"');
    expect(arrangeEn).toContain('title="Hear the input through this track"');
    expect(arrangeEn).toContain("<option value=\"0\" selected=\"\">in 1</option>");
    expect(arrangeEn).toContain("2 fx");

    const canvasEn = captureTimelineText().join(" | ");
    expect(canvasEn).toContain("◀ rev");
    expect(canvasEn).toContain("Drums · 2 bars");

    expect(render(createElement(BottomPanel))).toContain("Effects");
    expect(render(createElement(Mixer))).toContain('title="Peak (click clears the clip light)"');

    useDaw.getState().select(null, guitarTrack.id);
    const fxEn = render(createElement(Effects));
    expect(fxEn).toContain('title="Earlier"');
    expect(fxEn).toContain('title="Later"');

    useDaw.getState().select(drumClip.id, drumTrack.id);
    expect(render(createElement(DrumEditor))).toContain("click = on/off · shift+click = accent");

    useDaw.getState().select(guitarClip.id, guitarTrack.id);
    expect(render(createElement(ClipPanel))).toContain("2.000 s → 10.000 s");
  });
});
