# Web UI

The browser side of the DAW: a static Next.js app (TypeScript, Zustand, canvas timeline). It speaks
[../docs/protocol.md](../docs/protocol.md) to the local engine over a WebSocket, or, in **browser mode**, to the same
audio core running in the page (`../wasm`) with projects in the browser's own storage.

## Run

```bash
cd web
npm ci
npm run dev          # http://localhost:3000
npm run build:wasm   # the audio core for browser mode (needs Rust; also used by the tests)
npm test             # unit tests (Vitest)
npm run build        # static site in out/
```

Live at https://online-daw-project.vercel.app (deployed by Vercel on every push to `main`; the project uses
Vercel's login protection, so it opens for the account owner). Start the engine (`daw-engine serve --open`, see
[../engine/README.md](../engine/README.md)), open the page and type the pairing code the engine's page shows.
Chrome may ask whether this site may reach devices on the local network: allow it, that's the engine on
127.0.0.1. `?browser` opens browser mode directly (the page otherwise carries on where you last worked). `?demo` runs an in-page mock engine instead (no audio), `?engine=ws://host:port/ws` points
at another engine address.

## Stems from another page

A page on the home network can hand a song over: it opens this site at `/#stems` and answers its `postMessage`s with
the song's name, tempo, first beat and one audio file per stem (`src/browser/stems-in.ts` has the messages). They
open as a new browser project, a track each, moved so the beats fall on the grid. Only the page that opened the tab
is heard, and only from a private address (LAN, localhost, `.local`, a tailnet).

## Google Drive in browser mode

Needs an OAuth client id of type "Web application", in the same Google Cloud project as the engine's desktop client,
with the site's address (`https://online-daw-project.vercel.app`) under "Authorized JavaScript origins". Set it as
`NEXT_PUBLIC_GOOGLE_CLIENT_ID` when building, or paste it once in Setup → Google Drive. It isn't a secret; the sign-in
itself lasts an hour and is only kept in memory.

## What's there

- Transport (play, record, loop from the ruler, click, tempo, time signature), bar/beat and clock displays.
- Timeline: tracks, clips with waveforms (peaks from the engine, cached per zoom level), drum clips; move (also to
  another track), trim, fades, split (double-click or S), snap to bar / beat / 1/8 / 1/16, zoom (Ctrl+wheel),
  scroll, follow playhead.
- Mixer: faders, pan, mute / solo, peak meters with hold and clip lights, master.
- Effects per track (EQ, gate, delay, reverb, gain, cab IR from a WAV path), live tweaking, bypass, reorder.
- Recording with a count-in, round a loop with every pass kept (pick one per clip, split to mix them), tuner.
- Volume / pan automation lines over the tracks (A), saved tones, speed and pitch per clip, track menu (order, delete).
- Drum grid editor: lanes from the built-in kit, velocities (shift-click = accent), bars and steps per bar.
- Clip panel (gain, fades, reverse, split, duplicate, delete) and Setup (devices, latency measurement, project
  new / open / recent, import, bounce).

## Layout

| Path | What |
| --- | --- |
| `src/engine/` | Protocol types, the WebSocket client, browser mode, moving projects between them, the mock engine |
| `src/browser/` | What browser mode stands on: storage, player, decoding, WAV, Drive |
| `src/store.ts` | App state: connection, pairing, project, status, meters, view |
| `src/lib/` | Fader / meter / time / grid maths, waveform peaks cache |
| `src/timeline/` | Timeline geometry (hit-testing, drag maths) and canvas drawing |
| `src/components/` | React components |
| `src/strings.ts` | Every text shown |
