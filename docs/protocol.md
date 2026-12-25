# Engine ↔ web UI protocol

Version 1. The engine implements all of this (`daw-engine serve`); the web UI can also run against a mock that
follows this file.

## Connection

- WebSocket at `ws://127.0.0.1:47800/ws` (`daw-engine serve --port`). The engine only listens on loopback.
- The engine checks the `Origin` header against its allow list: `http://localhost:*` and `http://127.0.0.1:*`
  by default, more with `--allow-origin`. Requests without an Origin (not a browser) are let through to pairing.
- Pairing: the engine prints a 6-digit code at start (a tray window later). The UI sends it with `hello`; the
  engine answers with a token the UI keeps in `localStorage` and sends in later `hello`s. Every other command is
  refused until `hello` succeeds. A used code is replaced; five wrong codes replace it too.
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
| `hello` | `token` or `code`, `client` (string) | `{token, engine_version, protocol: 1}`, then a `project` and a `status` event |
| `devices.list` | – | `[DeviceInfo]` |
| `devices.open` | `input`, `output` (ids, optional), `host`, `buffer_frames`, `no_input` | `IoInfo` (null until a project is open; the device runs at the project's rate) |
| `devices.close` | – | stops audio |
| `devices.calibrate` | `input` | needs a loopback cable: `{frames, ms, confidence}`, stored as `record_offset_frames` (undoable) |
| `project.new` | `path`, `sample_rate` | sends `project` |
| `project.open` | `path` | sends `project` |
| `project.recent` | – | `[{path, name, opened_at}]` |
| `project.set` | any of `name`, `tempo_bpm`, `time_signature` (`[4, 4]`), `record_offset_frames` | – |
| `transport.play` / `transport.stop` | – | – |
| `transport.locate` | `frame` | – |
| `transport.record` | `count_in` (bars of click first, 0–4, only when stopped) | records armed tracks (error if none, or no input device). With the loop on and the position in it: starts at the loop's start and goes round, keeping every pass |
| `transport.loop` | `start`, `end` (or both null), `enabled` | – |
| `transport.metronome` | `on` | – |
| `track.add` | `name`, `input` (channel or null) | `{track_id}` |
| `track.delete` | `track_id` | – |
| `track.move` | `track_id`, `index` | – ; 0 = top |
| `track.automation` | `track_id`, `volume` and / or `pan` (whole lists of `{at, value}`, `[]` clears) | – |
| `track.set` | `track_id` + any of `name`, `volume_db`, `pan`, `mute`, `solo`, `armed`, `monitor`, `input` | – |
| `master.set` | `volume_db` | – |
| `clip.move` | `clip_id`, `start`, `track_id` (optional) | – |
| `clip.split` | `clip_id`, `at` | `{clip_id}` of the right half |
| `clip.trim` | `clip_id`, `start`, `end` | – |
| `clip.duplicate` | `clip_id`, `start` | `{clip_id}` |
| `clip.delete` | `clip_id` | – |
| `clip.set` | `clip_id` + any of `name`, `gain_db`, `reverse`, `fade_in`, `fade_out` | – |
| `clip.take` | `clip_id`, `take` | plays another pass of a loop recording |
| `clip.stretch` | `clip_id`, `speed` (0.5…2), `semitones` (−12…12) | `{media}`: the clip now plays a new file made from the original; 1 and 0 go back to it. Takes a second or more for long files |
| `drums.kit` | – | built-in sound names |
| `drums.add` | `track_id`, `start`, `bars` (1), `steps_per_bar` (16) | `{clip_id}`: an empty kick / snare / hat pattern |
| `drums.set` | `clip_id` + any of `bars`, `steps_per_bar`, `gain_db`, `lanes` | resizing without `lanes` keeps steps where they still fit |
| `drums.move` | `clip_id`, `start`, `track_id` (optional) | – |
| `drums.delete` | `clip_id` | – |
| `fx.add` | `track_id`, `effect` (see below), `index` (optional, default last) | `{index}` |
| `fx.set` | `track_id`, `index`, `effect` | same type → applied live, not undoable; other type → replaces the slot (undoable) |
| `fx.remove` | `track_id`, `index` | – |
| `fx.move` | `track_id`, `from`, `to` | – |
| `fx.replace` | `track_id`, `effects` | swaps the whole chain |
| `preset.list` | – | `[{id, name, fx}]`: saved tones, kept outside projects |
| `preset.save` | `track_id`, `name` | `{id}`; the same name replaces the old one. IRs and amp models are kept with it |
| `preset.apply` | `track_id`, `id` | swaps the track's chain (undoable), bringing its files into the project |
| `preset.delete` | `id` | – |
| `tuner.set` | `input` (channel, or null = off) | `tuner` events |
| `media.import` | `path` (WAV on the engine's machine), `track_id` (optional), `start` | `{track_id, clip_id}`; other sample rates are resampled |
| `media.add` | `path` (`.wav` or `.nam` on the engine's machine) | `{media, frames}`: copied into `media/` (WAVs resampled if needed) without a clip, e.g. a cab IR, an amp model or a drum sample |
| `media.info` | `media` | `{media, frames, channels, sample_rate}` (files the project uses) |
| `media.peaks` | `media`, `frames_per_peak` (16 … 2²⁰), `from`, `to` (optional) | `{media, frames_per_peak, from, channels, peaks}` |
| `edit.undo` / `edit.redo` | – | `{done}` |
| `render.bounce` | `path` (`.wav`, or `.mp3`), `tail_seconds`, `mp3_kbps` (128 / 160 / 192 / 224 / 256 / 320, default 256) | `{path, frames}` |
| `fs.list` | `path` (optional: a missing file opens the nearest folder above; default next to the open project, else home), `exts` (e.g. `["wav"]`), `hidden` | `{path, parent, sep, entries: [{name, dir, size?, project?}], truncated, home, roots}`: for the UI's file picker |
| `drive.status` | – | `{client, signed_in, busy, linked, config_dir}` |
| `drive.login` | – | `{started: "login"}`; opens Google's sign-in page in the default browser |
| `drive.logout` | – | the new `drive.status` |
| `drive.push` | `replace` (optional) | `{started: "push"}`; saves, then uploads the open project. When Drive's copy was saved from somewhere else since the last push / pull it fails with "changed on Drive…" unless `replace` |
| `drive.list` | – | `{started: "list"}` |
| `drive.pull` | `id` (from the list), `path`, `replace` (optional, to overwrite a project folder) | `{started: "pull"}` |

| `transfer.begin` | `project` (whole object), `path` (where it went last time, optional) | `{path, missing: [media…], kept_both, chunk}`: a project arriving from the browser. Without a usable `path` it gets a new folder in "DAW Projects" in your home folder; when the copy at `path` changed too, a folder next to it (`kept_both`) |
| `transfer.media` | `media`, `offset`, `data` (base64, at most `chunk` bytes), `last` | – ; each missing file in order; checked against its name (a content hash) with `last` |
| `transfer.finish` | – | `{path}`; writes and opens the project |
| `transfer.out` | – | `{path, project, media}`; saves the open project, to take it into the browser |
| `transfer.read` | `media`, `offset` | `{data (base64), size}`: the next piece of one of its files |

Faders (`track.set` with `volume_db` / `pan`, `master.set`) apply at once and aren't undoable; everything else
that changes the project is one undo step.

Drive commands only start a job (one at a time; another fails with "Drive is busy"). Its end comes as a `drive`
event. Projects live under "DAW Projects/<name>/" in your Drive: `project.json` plus `media/`. Media files are
named by their content, so each is uploaded once; `project.json` is updated in place, so Drive's version history
keeps every pushed version. The engine asks for the `drive.file` scope: it can only see files it created.

## Engine → UI

Pushed without an `id`, as `{"event": …, …}`.

| `event` | When | Fields |
| --- | --- | --- |
| `project` | after open and after every change (incl. undo/redo, faders and finished takes) | `project` (the whole `project.json` object, see below), `rev` (increments), `path` |
| `status` | 20 times a second while playing, on change otherwise | `position`, `playing`, `recording`, `count_in` (beats of click left, else 0), `can_undo`, `can_redo`, `input_xruns`, `record_dropped`, `audio` (`IoInfo` or null), `project_path` |
| `meters` | 20 times a second | `master: [l, r]`, `tracks: [peak…]` (project track order), `inputs: [peak…]` (linear 0…1+, peak since the last message) |
| `tuner` | about 20 times a second while the tuner is on | `hz` (null: no clear note), `clarity` (0…1), `level` (peak) |
| `notice` | something went wrong in the background | `level` (`info`/`warn`/`error`), `text` |
| `drive` | a Drive job ended | `op` (`login`/`push`/`list`/`pull`), `ok`, `result` (push: `{uploaded, already_there}`, list: `[{id, name}]`, pull: `{path, downloaded}`), `error` (also sent as a `notice`), `status` (as `drive.status`) |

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
      "gain_db": 0.0, "reverse": false, "fade_in": 480, "fade_out": 4800, "name": "Guitar 1",
      "takes": [{"media": "471eda8a81add8ed.wav", "offset": 0}, {"media": "471eda8a81add8ed.wav", "offset": 96000}],
      "take": 0
    }],
    "automation": {"volume": [{"at": 0, "value": 0.0}, {"at": 96000, "value": -6.0}], "pan": []},
    "fx": [
      {"type": "gate", "threshold_db": -50, "release_ms": 80, "bypass": false},
      {"type": "cab", "media": "9f2c41aa0b7e3d55.wav", "mix": 1.0, "bypass": false},
      {"type": "eq", "low_db": 0, "mid_db": 2, "mid_hz": 800, "high_db": -3, "bypass": false}
    ],
    "drums": [{
      "id": 3, "start": 0, "bars": 1, "steps_per_bar": 16, "gain_db": 0,
      "lanes": [{"sound": "kick", "gain_db": 0, "steps": [127, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0]}]
    }]
  }]
}
```

- A clip plays media frames `[offset, offset + length)` starting at timeline frame `start`; `reverse` plays that
  region backwards. Fades are in frames from each edge. `name` is missing in older projects.
- `takes` (loop recordings only): every pass, `offset` = the media frame at the loop's start; `take` is the one the clip
  plays. Splitting a clip keeps the list in both halves, so each part can use another pass.
- `stretch {source, speed, semitones}` is there while a clip plays at another speed or pitch: `media` is then the file made
  from `source`, and `offset` / `length` are in the made file. Take offsets always refer to the original.
- `automation`: straight lines between points, level before the first and after the last. `volume` is in dB on top of the
  fader (−96…12, −96 = silent), `pan` is added to the knob (−1…1).
- Effects run in order on the track (playback and live input), before its fader, pan and meter. Types and ranges:
  `gain {db −96…24}`, `eq {low_db, mid_db, high_db −24…24, mid_hz 100…8000}` (low shelf 120 Hz, bell, high shelf
  5 kHz), `gate {threshold_db −96…0, release_ms 1…2000}`, `delay {ms 1…2000, feedback 0…0.95, mix 0…1}`,
  `reverb {size, damping, mix 0…1}`, `cab {media, mix 0…1}` (an IR WAV imported into `media/`, first 250 ms,
  adds 64 frames of latency), `nam {media, input_db, output_db −24…24}` (a Neural Amp Modeler `.nam` model
  in `media/`: standard / lite / feather / nano WaveNets, gated or not, and LSTMs; levelled to −18 dB by the
  model's measured loudness; mono, sum of both sides in, same signal out). Each has `bypass`. At most 16 per
  track.
- Drum clips last `bars` bars at the project's tempo and time signature; each lane has `bars × steps_per_bar`
  velocities (0 = off, 1–127). `sound` is a built-in kit name (`drums.kit`) or a WAV in `media/`.
- Pan is −1 (left) … 1 (right). Mono media uses equal-power panning (−3 dB per side at centre), stereo media uses
  balance.

`DeviceInfo`: `{id, name, host, input_channels, output_channels, default_input, default_output}`
(`id` looks like `asio:Focusrite USB ASIO` or `alsa:hw:1,0`).

`IoInfo`: `{input, output, in_channels, out_channels, sample_rate, buffer_frames, input_format, output_format}`.

Peaks: `peaks` is a flat array of `[min, max]` pairs per channel, interleaved by channel
(`[ch0min, ch0max, ch1min, ch1max, …]` for each block of `frames_per_peak` frames), values −1…1. The UI asks
for coarser peaks when zoomed out (e.g. 4096 frames per peak) and finer ones when zoomed in (e.g. 256).

## Browser mode

Without an engine the web UI answers the same commands itself (`web/src/engine/browser.ts`, on the `wasm/` core) with
these differences: `path` is a project's id in the browser's storage; `project.new` takes `name`; `project.delete`
`{path}`; `render.bounce` takes `format` (`pcm16` / `pcm24` / `f32`) and downloads a WAV; `drive.client` `{client_id}`
stores the Google OAuth web client id; `drive.pull` without `id` takes the open project's own folder; files come from
the page (`onAudioFiles`, `addMediaFile`) instead of paths; a `drive_status` event carries upload / download progress.
The tuner listens to the browser's microphone; saved tones are the browser's own list, apart from the engine's.
Devices, recording, monitoring and MP3 answer "… needs the engine on this computer".

## Mocking

`web/` should include a mock engine (same messages over an in-page fake socket) so the UI runs without the
engine: a project with two tracks, a moving playhead while "playing", random meters.
