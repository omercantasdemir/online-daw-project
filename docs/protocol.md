# Engine ↔ web UI protocol

Version 1, draft. The engine side isn't built yet; the web UI can be built against a mock that follows this file.

## Connection

- WebSocket at `ws://127.0.0.1:47800/ws` (port configurable on the engine). The engine only listens on loopback.
- The engine checks the `Origin` header against its allow list (the DAW's site plus `http://localhost:*` for
  development).
- Pairing: the first time a browser connects, the engine shows a 6-digit code in its tray window. The UI sends it
  with `hello`; the engine answers with a token the UI keeps in `localStorage` and sends in later `hello`s.
- All messages are JSON text frames. Times and lengths are in **frames** at the project's sample rate.

## UI → engine

Every request has an `id` (number, unique per connection) and a `cmd`. The engine answers each with
`{"id": …, "ok": true, "result": …}` or `{"id": …, "ok": false, "error": "…"}`.

```json
{"id": 1, "cmd": "hello", "token": "…"}        // or "code": "123456" when pairing
{"id": 2, "cmd": "project.open", "path": "C:/Users/me/Music/riff"}
```

| `cmd` | Fields | Result / effect |
| --- | --- | --- |
| `hello` | `token` or `code`, `client` (string) | `{token, engine_version, protocol: 1}` |
| `devices.list` | – | `[DeviceInfo]` |
| `devices.open` | `input`, `output` (ids or null), `sample_rate`, `buffer_frames` | `IoInfo` |
| `project.new` | `path`, `sample_rate` | sends `project` |
| `project.open` | `path` | sends `project` |
| `project.recent` | – | `[{path, name, opened_at}]` |
| `transport.play` / `transport.stop` | – | – |
| `transport.locate` | `frame` | – |
| `transport.record` | – | records armed tracks (error if none) |
| `transport.loop` | `start`, `end` (or null), `enabled` | – |
| `transport.metronome` | `on` | – |
| `track.add` | `name`, `input` (channel or null) | `{track_id}` |
| `track.delete` | `track_id` | – |
| `track.set` | `track_id` + any of `name`, `volume_db`, `pan`, `mute`, `solo`, `armed`, `monitor`, `input` | – |
| `master.set` | `volume_db` | – |
| `clip.move` | `clip_id`, `start`, `track_id` (optional) | – |
| `clip.split` | `clip_id`, `at` | `{clip_id}` of the right half |
| `clip.trim` | `clip_id`, `start`, `end` | – |
| `clip.duplicate` | `clip_id`, `start` | `{clip_id}` |
| `clip.delete` | `clip_id` | – |
| `clip.set` | `clip_id` + any of `gain_db`, `reverse`, `fade_in`, `fade_out` | – |
| `media.import` | `path` (file on the engine's machine), `track_id` (optional), `start` | `{track_id, clip_id}` |
| `media.peaks` | `media`, `frames_per_peak` | `{media, frames_per_peak, peaks}` (see below) |
| `edit.undo` / `edit.redo` | – | – |
| `render.bounce` | `path`, `tail_seconds` | `{path, frames}` |

Faders (`track.set` with `volume_db` / `pan`, `master.set`) apply at once and aren't undoable; everything else
that changes the project is one undo step.

## Engine → UI

Pushed without an `id`, as `{"event": …, …}`.

| `event` | When | Fields |
| --- | --- | --- |
| `project` | after open and after every change (incl. undo/redo and finished takes) | `project` (the whole `project.json` object, see below), `rev` (increments) |
| `status` | 20 times a second while playing, on change otherwise | `position`, `playing`, `recording`, `can_undo`, `can_redo`, `input_xruns`, `record_dropped` |
| `meters` | 20 times a second | `master: [l, r]`, `tracks: [peak…]` (project track order), `inputs: [peak…]` (linear 0…1+, peak since the last message) |
| `notice` | something went wrong in the background | `level` (`info`/`warn`/`error`), `text` |
| `devices` | the device list changed | `[DeviceInfo]` |

The UI never edits its copy of the project by itself: it sends a command and redraws from the next `project`
event. For drags, draw the preview locally and send one `clip.move` on drop.

## Data shapes

`project` (same as `project.json`):

```json
{
  "version": 1, "name": "riff", "sample_rate": 48000, "tempo_bpm": 120.0, "time_signature": [4, 4],
  "master": {"volume_db": 0.0},
  "loop_range": {"start": 0, "end": 192000}, "loop_enabled": false, "metronome": false,
  "record_offset_frames": 0, "next_id": 4,
  "tracks": [{
    "id": 1, "name": "Guitar", "volume_db": -3.0, "pan": 0.0,
    "mute": false, "solo": false, "armed": true, "monitor": true, "input": 0,
    "clips": [{
      "id": 2, "media": "471eda8a81add8ed.wav", "start": 48000, "offset": 0, "length": 96000,
      "gain_db": 0.0, "reverse": false, "fade_in": 480, "fade_out": 4800
    }]
  }]
}
```

- A clip plays media frames `[offset, offset + length)` starting at timeline frame `start`; `reverse` plays that
  region backwards. Fades are in frames from each edge.
- Pan is −1 (left) … 1 (right). Mono media uses equal-power panning (−3 dB per side at centre), stereo media uses
  balance.

`DeviceInfo`: `{id, name, host, input_channels, output_channels, default_input, default_output}`
(`id` looks like `asio:Focusrite USB ASIO` or `alsa:hw:1,0`).

`IoInfo`: `{input, output, in_channels, out_channels, sample_rate, buffer_frames, input_format, output_format}`.

Peaks: `peaks` is a flat array of `[min, max]` pairs per channel, interleaved by channel
(`[ch0min, ch0max, ch1min, ch1max, …]` for each block of `frames_per_peak` frames), values −1…1. The UI asks
for coarser peaks when zoomed out (e.g. 4096 frames per peak) and finer ones when zoomed in (e.g. 256).

## Mocking

`web/` should include a mock engine (same messages over an in-page fake socket) so the UI runs without the
engine: a project with two tracks, a moving playhead while "playing", random meters.
