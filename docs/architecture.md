# Architecture

## Components

- **Web UI** (`web/`, working): Next.js static export + TypeScript, Zustand state, canvas timeline. Mirrors project state and sends every change
  to the engine as a command. Never touches audio.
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
| `render` | Offline bounce to WAV | done (MP3 later) |
| `server` | WebSocket API, pairing, auth | done |
| `fx` | Gain, EQ, reverb, delay, gate, cab IR | done (NAM planned) |
| `drums` | Grid sequencer, synth kit and samples | done |
| `calib` | Round-trip latency measurement | done |
| `sync` | Google Drive (`drive.file` scope) | planned |

## Audio path

```
input callback ──► lock-free queue (≈1 buffer) ──► output callback
                                                     │
                                                     ├─ renderer.process(): clips + live input
                                                     │    per track: volume, pan, mute/solo
                                                     │    metronome, master, meters
                                                     ├─ recording tap ──► queue ──► disk thread ──► media/<hash>.wav
                                                     └─► interface output
```

Input and output are separate streams (cpal has no duplex stream). The output callback drives everything, so
the timeline, playback and recording share one clock. When the two devices drift (different interfaces), the
queue drops or pads to stay near one buffer and counts an xrun.

## Principles

- Clip edits are non-destructive: recordings are never modified; clips hold settings (reverse, fades, gain,
  offsets).
- The engine is the source of truth; undo lives there.
- Recordings are immutable and named by content hash, so each uploads to Drive once.
- The project is compiled into a `Session` on the control thread and swapped into the audio thread whole; the old
  one is freed back on the control thread.

## Planned: browser first, engine when needed

The browser does what it can on its own (open, edit, play, mix, export WAV: the `wasm/` core). Where it can't
or starts to struggle, you download / start the engine and carry on with the same project:

- **Needs the engine:** recording, monitoring through the DAW, ASIO, MP3. Pressing one of these in the browser
  offers "start the engine" (download link if it isn't installed, connect if it is).
- **Struggling:** repeated playback underruns (the player reports them) offer "continue with the engine".
- **Handing over:** on connecting, the open project and the media the engine doesn't have yet (names are content
  hashes, so only missing files travel) go over the connection; the engine opens it from its disk. Going back to the
  browser takes the engine's saved project the same way.
- **Where the project lives:** in both places: the engine's folder on disk and a copy in the browser's storage,
  each showing which side saved last. When the program closes, a background backup goes to Google Drive.

- **Another computer, no engine:** open the site, sign in with Google and continue a project from Drive in the
  browser alone (playback, pan, fades, simple effects, even on a 20-track song). So the browser talks to Drive itself
  (Google sign-in in the page, a web OAuth client in the same Google Cloud project as the engine's desktop client, so
  both see the same `drive.file` files) and saves back to it.
- **Media size for that:** 20 tracks × 4 min stored as 32-bit float WAV is ~0.9 GB mono / ~1.8 GB stereo to
  download and keep in memory, too much for a browser. Media on Drive goes as FLAC (lossless, about half), the
  browser keeps samples as 16/24-bit in memory and downloads tracks as they're needed (waveforms first, from stored
  peaks), and caches them in its storage so a second visit is quick.

To be built after the browser mode itself is done (needs engine commands for uploading a project and media).
