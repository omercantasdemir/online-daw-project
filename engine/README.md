# Engine

The local audio engine, in Rust. It owns the audio interface, the project folder and the recordings; the web UI
will drive it over a local WebSocket (see [../docs/protocol.md](../docs/protocol.md)). Until that exists, the
`daw-engine` command line covers the same path.

## Download

[Releases](https://github.com/omercantasdemir/online-daw-project/releases/latest) has a build for Windows, macOS and
Linux. They aren't signed, so Windows shows a warning (More info → Run anyway) and macOS wants a right-click → Open.
On Windows, double-click it: it sits in the tray and opens the page with the pairing code.

## Build

```bash
cd engine
cargo build --release          # target/release/daw-engine
cargo test
```

- **Linux:** needs the ALSA headers (`sudo apt install libasound2-dev`). Add `--features jack` for JACK /
  PipeWire's JACK API.
- **macOS:** nothing extra. macOS asks for microphone access the first time something records.
- **Windows:** WASAPI works out of the box. The ASIO build (low latency with an audio interface) comes from CI:
  the `daw-engine-Windows-ASIO` artifact of the `engine` workflow. It uses ASIO by default when a driver is
  installed. Building it yourself needs `--features asio` and LLVM (cpal downloads Steinberg's SDK).

## Try it

```bash
daw-engine devices                                   # every device on every host, with its id
daw-engine tone                                      # 2 s of 440 Hz on the default output
daw-engine monitor --input 0 --buffer 128            # hear input 0 live through the engine
daw-engine new songs/riff
daw-engine record songs/riff --input 0 --secs 30 --click
daw-engine import songs/riff backing.wav --at 0
daw-engine info songs/riff
daw-engine play songs/riff
daw-engine render songs/riff riff.wav
daw-engine nam amp.nam di.wav out.wav                # run a DI through an amp model offline
daw-engine calibrate songs/riff --input 0           # loopback cable out → in 0: measures round-trip latency
daw-engine serve --open                              # the web UI's engine; opens its page with the pairing code
daw-engine render songs/riff riff.mp3 --kbps 320     # MP3 export (LAME)
daw-engine drive login                               # Google Drive: sign in once in the browser
daw-engine drive push songs/riff                     # upload (media once, project.json as a new revision)
daw-engine drive list                                # projects on Drive, with their ids
daw-engine drive pull <id> songs/riff-copy
```

Drive sync needs a Google OAuth client of your own: in Google Cloud, create a project, enable the Drive API,
create an OAuth client of type "Desktop app" and save its JSON as `drive-client.json` in the engine's config
folder (`daw-engine drive status` prints where). The sign-in is kept as `drive-token.json` next to it.

Pick devices with `--in <id>` / `--out <id>` (ids from `devices`), a host with `--host asio`, and the buffer with
`--buffer 64|128|256`. Monitoring adds one buffer on top of the driver's own latency; on ASIO at 128 frames /
48 kHz that's about 2.7 ms.

## How it fits together

| Module | Job |
| --- | --- |
| `project` | `project.json` model, load/save (atomic), validation |
| `edit` | Clip edits (move, split, trim, duplicate, reverse, fades, gain) and undo history |
| `media` | WAV in/out, media pool, content-hash names |
| `session` | The project compiled for the audio thread; pan laws; clip rendering |
| `renderer` | Real-time mixer: transport, loop, mute/solo, live monitoring, metronome, meters, recording tap |
| `recorder` | Disk thread: one mono WAV per armed track, renamed to its content hash |
| `engine` | Control side: edits, undo, transport, mixer, saving, adding takes |
| `device` | cpal streams (input → queue → output callback → renderer) |
| `render` | Offline bounce to WAV or MP3 |
| `fx` / `fft` | Insert effects: gain, 3-band EQ, gate, delay, reverb, cab IR (partitioned FFT convolution) |
| `nam` | Neural Amp Modeler models (WaveNet incl. gated, LSTM), checked against a reference in `tests/` |
| `drums` | Built-in synth kit, step patterns compiled into timed hits |
| `calib` | Round-trip latency from chirps through a loopback cable |
| `server` / `ws` | WebSocket API for the web UI (pairing, origin check, commands, 20 Hz events) |
| `transfer` | Projects to and from the browser, over the paired connection |
| `drive` | Google Drive sync (OAuth with PKCE, resumable uploads, `drive.file` scope) |

Rules the audio thread keeps: no allocation, no locks, no freeing. Edits build a new session on the control thread
and swap it in through a lock-free queue; the old one comes back to be dropped there.

Recording: the input is read in the output callback, so a take is always exactly as long as the timeline moved
while recording and stays aligned even after an xrun. `record_offset_frames` in the project shifts new takes to
make up for the interface's round-trip latency (measured calibration comes later).

## Not built yet

A tray icon on macOS and Linux (there the engine has a local page with the pairing code instead, `serve --open`). Open
questions are marked `QUESTION:` in the code.
