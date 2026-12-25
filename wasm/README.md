# daw-wasm

The engine's audio core (projects, edits, undo, mixer, effects, NAM amps, drums, WAV bounce) for the browser.
It's the same Rust code as the installed engine (`../engine` without its `native` feature), so a project sounds the
same in both. Live input (recording, monitoring through the DAW, ASIO) and MP3 stay with the installed engine.

Build: `npm run build:wasm` in `web/` (→ `web/public/wasm/daw.js` + `daw_bg.wasm`; installs Rust and
wasm-bindgen-cli when missing). Vercel runs it before `next build` (`vercel-build`). Tests run natively:
`cargo test` here.

## The `Studio` class (from `/wasm/daw.js`)

```ts
import init, { Studio } from "/wasm/daw.js";
await init();                               // loads daw_bg.wasm

const s = Studio.create("New song", 48000); // or new Studio(projectJsonText)
JSON.parse(s.missing());                    // media names to load: s.load_media(name, bytes) each
s.command("track.add", JSON.stringify({ name: "Guitar" }));   // → JSON text, throws Error(message)
```

| Method | What |
| --- | --- |
| `new Studio(json)` / `Studio.create(name, rate)` | open / new project |
| `command(cmd, argsJson)` | the project, transport and `media.info` commands of docs/protocol.md, same answers. Device, file, Drive, `transport.record`, monitor / arm throw "… needs the engine on this computer". |
| `project_json()`, `rev()` | save `project_json()` whenever `rev()` moved |
| `missing()`, `load_media(name, bytes)` | after opening, and after an undo / redo: load each stored media file (WAV bytes from `media_wav`, or a .nam file's text bytes) |
| after `clip.stretch` / `clip.take` | the clip may play a file made just now: store `media_wav` of its `media` |
| `import_audio(fileName, sampleRate, channels, planar, trackId, start)` | decoded audio (channels one after another in one Float32Array) → resampled to the project rate, a clip at `start` on `trackId` (or a new track named after the file when `trackId` < 0). → `{media, track_id, clip_id, frames}`; then store `media_wav(media)` under `media` |
| `add_ir(sampleRate, channels, planar)` | a cab IR → `{media, frames}` (store `media_wav(media)`), then `fx.add` with `{type: "cab", media}` |
| `add_model(text)` | a .nam file's text → its media name (store the text under it) |
| `media_wav(name)` | a loaded audio file as WAV bytes (32-bit float) |
| `peaks(name, framesPerPeak, from, to)` | like `media.peaks` (Float32Array, min/max pairs) |
| `render(out)` | playback: fills `out` (Float32Array, interleaved stereo) and moves the position; silence until all media is loaded |
| `status()`, `meters()` | `{position, playing, can_undo, can_redo}`; `{master: [l, r], tracks: [...]}` peaks since the last call |
| `pitch(samples, sampleRate)` | the tuner: `{hz, clarity}` or `null` for the newest part of the samples |
| `bounce_wav(tailSeconds)` | the whole song as WAV bytes |

Media names are content hashes of the stored bytes (like the engine's files), so one file is stored once however
many projects use it.
