# Web UI

The browser side of the DAW: a static Next.js app (TypeScript, Zustand, canvas timeline) that drives the local
engine over the WebSocket API in [../docs/protocol.md](../docs/protocol.md). It never touches audio.

## Run

```bash
cd web
npm ci
npm run dev          # http://localhost:3000
npm test             # unit tests (Vitest)
npm run build        # static site in out/
```

Live at https://online-daw-project.vercel.app (deployed by Vercel on every push to `main`; the project uses
Vercel's login protection, so it opens for the account owner). Start the engine (`daw-engine serve --open`, see
[../engine/README.md](../engine/README.md)), open the page and type the pairing code the engine's page shows.
Chrome may ask whether this site may reach devices on the local network: allow it, that's the engine on
127.0.0.1. `?demo` runs an in-page mock engine instead (no audio), `?engine=ws://host:port/ws` points
at another engine address.

## What's there

- Transport (play, record, loop from the ruler, click, tempo, time signature), bar/beat and clock displays.
- Timeline: tracks, clips with waveforms (peaks from the engine, cached per zoom level), drum clips; move (also to
  another track), trim, fades, split (double-click or S), snap to bar / beat / 1/8 / 1/16, zoom (Ctrl+wheel),
  scroll, follow playhead.
- Mixer: faders, pan, mute / solo, peak meters with hold and clip lights, master.
- Effects per track (EQ, gate, delay, reverb, gain, cab IR from a WAV path), live tweaking, bypass, reorder.
- Drum grid editor: lanes from the built-in kit, velocities (shift-click = accent), bars and steps per bar.
- Clip panel (gain, fades, reverse, split, duplicate, delete) and Setup (devices, latency measurement, project
  new / open / recent, import, bounce).

## Layout

| Path | What |
| --- | --- |
| `src/engine/` | Protocol types, the WebSocket client, the mock engine |
| `src/store.ts` | App state: connection, pairing, project, status, meters, view |
| `src/lib/` | Fader / meter / time / grid maths, waveform peaks cache |
| `src/timeline/` | Timeline geometry (hit-testing, drag maths) and canvas drawing |
| `src/components/` | React components |
| `src/strings.ts` | Every text shown |
