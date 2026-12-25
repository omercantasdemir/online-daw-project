# Architecture

## Components

- **Web UI** (`web/`): Next.js static export + TypeScript, Zustand state, canvas timeline. Mirrors project state and sends
  every change as a command, to the engine or to the audio core in the page.
- **Local engine**: Rust (`engine/`). Threads: real-time audio (no allocation, no locks), recording disk writer,
  control (WebSocket), sync (Google Drive).
- **Link**: WebSocket on `127.0.0.1`, origin-checked, paired with a one-time code. See [protocol.md](protocol.md).

## Engine modules

| Module | Job | State |
| --- | --- | --- |
| `device` | Enumerate interfaces, open streams, buffer size | done (cpal 0.18) |
| `renderer` | Transport, loop, mixer, mute/solo, monitoring, metronome, meters | done |
| `recorder` | Input capture to take files | done |
| `project` / `edit` | JSON load/save, clip edits, undo history | done |
| `media` | WAV in/out, content-hash names | done |
| `render` | Offline bounce to WAV | done, MP3 too |
| `server` | WebSocket API, pairing, auth | done |
| `fx` | Gain, EQ, reverb, delay, gate, cab IR | done |
| `nam` | Neural Amp Modeler models | done |
| `stretch` | Speed and pitch, offline into a new media file | done |
| `pitch` | The tuner's note detection (YIN) | done |
| `presets` | Saved tones: effect chains with their files, outside projects | done |
| `drums` | Grid sequencer, synth kit and samples | done |
| `calib` | Round-trip latency measurement | done |
| `drive` | Google Drive (`drive.file` scope) | done |
| `transfer` | Projects to and from the browser | done |

## Audio path

```
input callback ──► lock-free queue (≈1 buffer) ──► output callback
                                                     │
                                                     ├─ renderer.process(): clips + live input
                                                     │    per track: effects, then volume and pan
                                                     │      (fader + automation), mute/solo
                                                     │    metronome, master, meters
                                                     ├─ recording tap ──► queue ──► disk thread ──► media/<hash>.wav
                                                     └─► interface output
```

Input and output are separate streams (cpal has no duplex stream). The output callback drives everything, so
the timeline, playback and recording share one clock. When the two devices drift (different interfaces), the
queue drops or pads to stay near one buffer and counts an xrun.

**Loop recording:** the recording tap never stops while the timeline goes round, so all passes land in one file. The
clip is a window onto one pass and lists where each starts; the interface's latency sits at the front of every window, so
the last note of a pass isn't lost to the next one.

**Speed and pitch** are worked out once, when they're set (WSOLA time stretching, then resampling for pitch), into a new
media file. Playback costs nothing extra, and the clip remembers the original.

## Principles

- Clip edits are non-destructive: recordings are never modified; clips hold settings (reverse, fades, gain,
  offsets).
- The engine is the source of truth; undo lives there.
- Recordings are immutable and named by content hash, so each uploads to Drive once.
- The project is compiled into a `Session` on the control thread and swapped into the audio thread whole; the old
  one is freed back on the control thread.

## Browser first, engine when needed

The browser does what it can on its own: open, edit, play, mix, effects, export WAV, on the `wasm/` core (the same Rust
code as the engine). Where it can't, or starts to struggle, the same project goes on in the engine:

- **Needs the engine:** recording, monitoring through the DAW, ASIO, MP3. Pressing record in the browser offers it
  (download, or connect when it's running). Repeated playback underruns suggest it too.
- **Handing over** (`transfer.*`): the project and the media the other side doesn't have (names are content hashes) go
  over the paired connection, both ways. Each side remembers the version last exchanged; if both changed since, both
  are kept as separate projects.
- **Google Drive** works from both: the engine with a "Desktop app" OAuth client, the page with a "Web application"
  one. Both must be in the same Google Cloud project, because `drive.file` only shows files made by the same project.
  A push stops when Drive's copy was saved from somewhere else in the meantime. A project that's on Drive is saved there
  again by itself: from the browser about 20 seconds after the last save, from the engine when it quits.
- **Another computer:** open the site, sign in with Google, open the project from Drive. No engine.

| Browser module | Job |
| --- | --- |
| `web/src/engine/browser.ts` | The protocol's commands on the wasm core: projects, playback, saving, Drive jobs |
| `web/src/engine/transfer.ts` | Browser ↔ engine |
| `web/src/browser/` | Storage (OPFS), player (AudioWorklet), decoding, WAV, Drive, links between copies |

**Size:** 20 mono tracks × 4 minutes take about 1.2 GB of memory as 32-bit float and play at about 20× real time on a
laptop core. Still open: FLAC on Drive (about half the download) and loading tracks as they're needed.
