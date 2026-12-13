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
