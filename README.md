# DAW (working title)

A guitar-first DAW that runs in the browser. Editing, mixing, drums and WAV export need nothing installed; recording
uses a small engine on your own computer.

Built for one workflow: record guitar and bass, program drums on a grid, play with clips (reverse, fades, pan, splits), mix and export. Projects sync to Google Drive so nothing gets lost.

## How it works

```
Browser (web UI)  <-- WebSocket on 127.0.0.1 -->  Local engine (Rust)
 timeline, drum grid,                               audio device, recording,
 mixer, tone panel                                  playback, effects, export,
                                                    project files, Drive sync
```

- **Web UI** (`web/`): Next.js app. It is the screen and the remote control. On its own it works in **browser mode**:
  the engine's audio core as WebAssembly (`wasm/`), projects in the browser's storage, Google Drive if you like.
- **Engine** (`engine/`): Rust binary that lives in the system tray. Owns the audio interface, the project on disk and the sync. With the engine, audio never passes through the browser, so latency matches a native DAW.

Open the page and work. When you want to record, start the engine (from
[Releases](https://github.com/omercantasdemir/online-daw-project/releases/latest)): the open project moves to it, and
can come back.

## Platforms

| OS | Audio driver |
| --- | --- |
| Windows | ASIO, WASAPI fallback |
| macOS | CoreAudio |
| Linux | PipeWire (JACK API), ALSA fallback |

## Planned features

**v0**
- Audio tracks with live input monitoring
- Drum grid sequencer with a sample kit
- Clip edits: move, split, trim, duplicate, reverse, fades, gain
- Mixer: volume, pan, mute, solo
- Cab IR loader, EQ, reverb
- Export to WAV

**v1**
- Neural Amp Modeler (NAM) loader, noise gate, tone presets
- Pitch / speed, delay, volume and pan automation
- Count-in, loop recording with takes, tuner
- Google Drive sync with version history
- MP3 export

**Later**
- Stutter

## Repository layout

```
engine/   Rust audio engine
wasm/     The engine's audio core for the browser
web/      Browser UI
docs/     Architecture and protocol notes
```

## Status

All of v0 and v1 is built. The engine: device list, live monitoring, recording with a count-in and round a loop
(every pass is kept as a take), tuner, playback with mixer and loop, metronome, clip edits with undo, speed and
pitch per clip, volume and pan automation, saved tones, insert effects (EQ, gate, delay, reverb, cab IR, NAM amp models), drum grid, latency calibration,
import with resampling, bounce to WAV or MP3, Google Drive sync, and the WebSocket API the web UI uses
(`daw-engine serve`). See
[engine/README.md](engine/README.md) and [docs/protocol.md](docs/protocol.md).

The web UI works in the browser alone, against the engine, and against a built-in demo: timeline with waveforms and drum clips, mixer,
effects, drum grid editor, devices, projects and Drive sync. See [web/README.md](web/README.md).

## License

MIT
