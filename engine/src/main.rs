//! `daw-engine` command line: test the audio path and work with projects before the web UI exists.

use anyhow::{Result, bail};
use clap::{Args, Parser, Subcommand};
use daw_engine::device::{AudioIo, IoConfig, list_devices};
use daw_engine::media::{AudioBuffer, import_wav};
use daw_engine::project::{Clip, media_dir};
use daw_engine::{Engine, Project, render};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[derive(Parser)]
#[command(
    name = "daw-engine",
    version,
    about = "Local audio engine for the online DAW"
)]
struct Cli {
    /// With no command: on Windows, run the engine in the tray (what double-clicking does)
    #[command(subcommand)]
    cmd: Option<Cmd>,
}

#[derive(Args, Clone, Default)]
struct Io {
    /// Audio host: asio, wasapi, coreaudio, alsa, jack… (default host if omitted)
    #[arg(long)]
    host: Option<String>,
    /// Input device id (see `devices`)
    #[arg(long = "in")]
    input_device: Option<String>,
    /// Output device id (see `devices`)
    #[arg(long = "out")]
    output_device: Option<String>,
    /// Frames per buffer (e.g. 64, 128, 256)
    #[arg(long)]
    buffer: Option<u32>,
}

#[derive(Subcommand)]
enum DriveCmd {
    /// Show whether the OAuth client is set up and you're signed in
    Status,
    /// Sign in with Google in the browser
    Login,
    /// Forget the saved sign-in
    Logout,
    /// Upload a project (media once, project.json as a new revision)
    Push { dir: PathBuf },
    /// List the projects on Drive
    List,
    /// Download a project by the id `list` shows
    Pull { id: String, dir: PathBuf },
}

#[derive(Subcommand)]
enum Cmd {
    /// List audio devices on every host
    Devices {
        #[arg(long)]
        json: bool,
    },
    /// Create an empty project folder
    New {
        dir: PathBuf,
        #[arg(long, default_value_t = 48_000)]
        rate: u32,
    },
    /// Copy a WAV into a project as a clip on a new track
    Import {
        dir: PathBuf,
        wav: PathBuf,
        #[arg(long)]
        track: Option<String>,
        /// Timeline position in seconds
        #[arg(long, default_value_t = 0.0)]
        at: f64,
    },
    /// Show a project's tracks and clips
    Info { dir: PathBuf },
    /// Bounce a project to a stereo WAV (or MP3 when OUT ends in .mp3)
    Render {
        dir: PathBuf,
        out: PathBuf,
        #[arg(long, default_value_t = 1.0)]
        tail: f32,
        /// MP3 bitrate: 128, 160, 192, 224, 256 or 320
        #[arg(long, default_value_t = 256)]
        kbps: u32,
    },
    /// Play a test tone through the output
    Tone {
        #[command(flatten)]
        io: Io,
        #[arg(long, default_value_t = 48_000)]
        rate: u32,
    },
    /// Hear an input channel live through the engine (Ctrl+C to stop)
    Monitor {
        #[command(flatten)]
        io: Io,
        /// Input channel, 0-based
        #[arg(long, default_value_t = 0)]
        input: u16,
        #[arg(long, default_value_t = 48_000)]
        rate: u32,
        /// Stop after this many seconds (0 = until Ctrl+C)
        #[arg(long, default_value_t = 0.0)]
        secs: f64,
    },
    /// Play a project from the start
    Play {
        dir: PathBuf,
        #[command(flatten)]
        io: Io,
        /// Hear armed tracks' inputs while playing
        #[arg(long)]
        monitor: bool,
    },
    /// Run the engine for the web UI (WebSocket on 127.0.0.1)
    Serve {
        #[command(flatten)]
        io: Io,
        /// Open this project at start
        #[arg(long)]
        project: Option<PathBuf>,
        #[arg(long, default_value_t = daw_engine::server::DEFAULT_PORT)]
        port: u16,
        /// Extra page origins allowed to connect (e.g. https://daw.example.com); `*` matches anything
        #[arg(long = "allow-origin")]
        allow_origin: Vec<String>,
        /// Open the audio device at start (otherwise the UI chooses one)
        #[arg(long)]
        audio: bool,
        /// Open the engine's page (pairing code, status) in the browser
        #[arg(long)]
        open: bool,
        /// Keep running as a tray icon (Windows)
        #[arg(long)]
        tray: bool,
    },
    /// Google Drive sync (projects under "DAW Projects" in your Drive)
    Drive {
        #[command(subcommand)]
        cmd: DriveCmd,
    },
    /// Run a WAV through a Neural Amp Modeler model (.nam) offline
    Nam {
        model: PathBuf,
        input: PathBuf,
        output: PathBuf,
        /// Skip levelling by the model's measured loudness
        #[arg(long)]
        raw: bool,
    },
    /// Measure the interface's round-trip latency with a loopback cable (output → input) and store
    /// it in the project
    Calibrate {
        dir: PathBuf,
        #[command(flatten)]
        io: Io,
        /// Input channel the cable comes back on, 0-based
        #[arg(long, default_value_t = 0)]
        input: u16,
    },
    /// Record an input onto a new track while the project plays
    Record {
        dir: PathBuf,
        #[command(flatten)]
        io: Io,
        /// Input channel, 0-based
        #[arg(long, default_value_t = 0)]
        input: u16,
        #[arg(long, default_value = "Take")]
        track: String,
        /// Seconds to record
        #[arg(long, default_value_t = 10.0)]
        secs: f64,
        /// Timeline position to start at, in seconds
        #[arg(long, default_value_t = 0.0)]
        at: f64,
        /// Metronome while recording
        #[arg(long)]
        click: bool,
        /// Don't monitor the input through the engine (use the interface's direct monitoring)
        #[arg(long)]
        no_monitor: bool,
    },
}

fn io_config(io: &Io, rate: u32, no_input: bool) -> IoConfig {
    IoConfig {
        host: io.host.clone(),
        input: io.input_device.clone(),
        output: io.output_device.clone(),
        no_input,
        sample_rate: rate,
        buffer_frames: io.buffer,
    }
}

fn meter(v: f32) -> String {
    let db = 20.0 * v.max(1e-6).log10();
    let n = ((db + 60.0) / 3.0).clamp(0.0, 20.0) as usize;
    format!("{:<20}", "#".repeat(n))
}

fn run(engine: &mut Engine, io: &AudioIo, until: Option<Instant>, stop_when_idle: bool) {
    let ch = io.info.in_channels;
    let rate = engine.project().sample_rate as f64;
    let start = Instant::now();
    loop {
        std::thread::sleep(Duration::from_millis(50));
        engine.poll();
        let st = engine.status();
        let m = engine.meters(ch);
        let inp = m.inputs.iter().cloned().fold(0.0, f32::max);
        print!(
            "\r{:7.2}s  {}  out L {} R {}  in {}  xruns {}   ",
            st.position as f64 / rate,
            if st.recording {
                "REC "
            } else if st.playing {
                "PLAY"
            } else {
                "    "
            },
            meter(m.master[0]),
            meter(m.master[1]),
            meter(inp),
            st.input_xruns
        );
        let _ = std::io::stdout().flush();
        for n in engine.take_notices() {
            println!("\n{n}");
        }
        if until.is_some_and(|u| Instant::now() >= u) {
            break;
        }
        if stop_when_idle && !st.playing && start.elapsed() > Duration::from_millis(500) {
            break;
        }
    }
    println!();
}

fn temp_project(name: &str, rate: u32) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("daw-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let _ = rate;
    dir
}

fn print_io(io: &AudioIo) {
    let i = &io.info;
    println!(
        "output {} ({} ch, {}), input {} ({} ch, {}), {} Hz, buffer {}",
        i.output,
        i.out_channels,
        i.output_format,
        i.input.as_deref().unwrap_or("none"),
        i.in_channels,
        i.input_format.as_deref().unwrap_or("-"),
        i.sample_rate,
        i.buffer_frames.map_or("default".to_string(), |b| format!(
            "{b} frames ({:.1} ms)",
            b as f64 * 1000.0 / i.sample_rate as f64
        )),
    );
}

fn serve_options(
    project: Option<PathBuf>,
    port: u16,
    open: bool,
    extra_origins: Vec<String>,
    io: Option<IoConfig>,
) -> daw_engine::server::ServeOptions {
    let mut origins: Vec<String> = daw_engine::server::DEFAULT_ORIGINS
        .iter()
        .map(|s| s.to_string())
        .collect();
    origins.extend(extra_origins);
    daw_engine::server::ServeOptions {
        port,
        open_page: open,
        allow_origins: origins,
        project,
        io,
        config_dir: daw_engine::server::config_dir(),
    }
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    let Some(cmd) = cli.cmd else {
        #[cfg(windows)]
        {
            let opts = serve_options(
                None,
                daw_engine::server::DEFAULT_PORT,
                true,
                Vec::new(),
                None,
            );
            return daw_engine::tray::run_double_clicked(opts);
        }
        #[cfg(not(windows))]
        {
            <Cli as clap::CommandFactory>::command().print_help()?;
            return Ok(());
        }
    };
    match cmd {
        Cmd::Devices { json } => {
            let d = list_devices();
            if json {
                println!("{}", serde_json::to_string_pretty(&d)?);
            } else if d.is_empty() {
                println!("no audio devices found");
            } else {
                for x in d {
                    let def = match (x.default_input, x.default_output) {
                        (true, true) => " [default in+out]",
                        (true, false) => " [default in]",
                        (false, true) => " [default out]",
                        _ => "",
                    };
                    println!(
                        "{:<10} {}  in {} / out {}{def}\n           id: {}",
                        x.host, x.name, x.input_channels, x.output_channels, x.id
                    );
                }
            }
        }
        Cmd::New { dir, rate } => {
            if dir.join("project.json").exists() {
                bail!("{} already has a project", dir.display());
            }
            Project::new(
                dir.file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("Untitled"),
                rate,
            )
            .save(&dir)?;
            println!("created {}", dir.display());
        }
        Cmd::Import {
            dir,
            wav,
            track,
            at,
        } => {
            let mut p = Project::load(&dir)?;
            let (media, len) = import_wav(&wav, &media_dir(&dir), p.sample_rate)?;
            let name = track.unwrap_or_else(|| {
                wav.file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("Audio")
                    .to_string()
            });
            let t = p.add_track(&name, None);
            let id = p.alloc_id();
            let start = (at.max(0.0) * p.sample_rate as f64) as u64;
            p.track_mut(t).unwrap().clips.push(Clip {
                id,
                media,
                start,
                offset: 0,
                length: len,
                gain_db: 0.0,
                reverse: false,
                fade_in: 0,
                fade_out: 0,
                ..Default::default()
            });
            p.save(&dir)?;
            println!(
                "added track {name} ({:.2} s)",
                len as f64 / p.sample_rate as f64
            );
        }
        Cmd::Info { dir } => {
            let p = Project::load(&dir)?;
            let sr = p.sample_rate as f64;
            println!(
                "{}  {} Hz  {} bpm  {:.2} s",
                p.name,
                p.sample_rate,
                p.tempo_bpm,
                p.end() as f64 / sr
            );
            for t in &p.tracks {
                println!(
                    "  [{}] {}  {:+.1} dB  pan {:+.2}{}{}{}{}  input {}",
                    t.id,
                    t.name,
                    t.volume_db,
                    t.pan,
                    if t.mute { " M" } else { "" },
                    if t.solo { " S" } else { "" },
                    if t.armed { " R" } else { "" },
                    if t.monitor { " MON" } else { "" },
                    t.input.map_or("-".to_string(), |c| c.to_string()),
                );
                for c in &t.clips {
                    println!(
                        "      clip {}  {:.3}–{:.3} s{}  {}",
                        c.id,
                        c.start as f64 / sr,
                        c.end() as f64 / sr,
                        if c.reverse { " reversed" } else { "" },
                        c.media
                    );
                }
            }
        }
        Cmd::Render {
            dir,
            out,
            tail,
            kbps,
        } => {
            let b = render::bounce(&dir, &out, tail, kbps)?;
            println!(
                "wrote {} ({:.2} s)",
                out.display(),
                b.frames() as f64 / b.sample_rate as f64
            );
        }
        Cmd::Tone { io, rate } => {
            let dir = temp_project("tone", rate);
            let mut p = Project::new("tone", rate);
            std::fs::create_dir_all(media_dir(&dir))?;
            let n = rate as usize * 2;
            let tone = AudioBuffer {
                sample_rate: rate,
                channels: vec![
                    (0..n)
                        .map(|i| {
                            (std::f32::consts::TAU * 440.0 * i as f32 / rate as f32).sin() * 0.2
                        })
                        .collect(),
                ],
            };
            tone.write_wav(&media_dir(&dir).join("tone.wav"))?;
            let t = p.add_track("Tone", None);
            let id = p.alloc_id();
            p.track_mut(t).unwrap().clips.push(Clip {
                id,
                media: "tone.wav".into(),
                start: 0,
                offset: 0,
                length: n as u64,
                gain_db: 0.0,
                reverse: false,
                fade_in: rate as u64 / 100,
                fade_out: rate as u64 / 100,
                ..Default::default()
            });
            p.save(&dir)?;
            let (mut e, r) = Engine::open(&dir, rate)?;
            let audio = AudioIo::start(&io_config(&io, rate, true), r, e.shared())?;
            print_io(&audio);
            e.play();
            run(
                &mut e,
                &audio,
                Some(Instant::now() + Duration::from_millis(2200)),
                false,
            );
            drop(audio);
            drop(e);
            let _ = std::fs::remove_dir_all(&dir);
        }
        Cmd::Monitor {
            io,
            input,
            rate,
            secs,
        } => {
            let dir = temp_project("monitor", rate);
            let (mut e, r) = Engine::open(&dir, rate)?;
            let t = e.edit(|p| Ok(p.add_track("Input", Some(input))))?;
            e.set_track_monitor(t, true)?;
            let audio = AudioIo::start(&io_config(&io, rate, false), r, e.shared())?;
            print_io(&audio);
            if (input as usize) >= audio.info.in_channels {
                bail!(
                    "input {input} doesn't exist: the device has {} channel(s)",
                    audio.info.in_channels
                );
            }
            println!("monitoring input {input}…");
            let until = (secs > 0.0).then(|| Instant::now() + Duration::from_secs_f64(secs));
            run(&mut e, &audio, until, false);
            drop(audio);
            drop(e);
            let _ = std::fs::remove_dir_all(&dir);
        }
        Cmd::Play { dir, io, monitor } => {
            let rate = Project::load(&dir)?.sample_rate;
            let (mut e, r) = Engine::open(&dir, rate)?;
            if monitor {
                let ids: Vec<u32> = e
                    .project()
                    .tracks
                    .iter()
                    .filter(|t| t.armed)
                    .map(|t| t.id)
                    .collect();
                for id in ids {
                    e.set_track_monitor(id, true)?;
                }
            }
            let audio = AudioIo::start(&io_config(&io, rate, !monitor), r, e.shared())?;
            print_io(&audio);
            e.play();
            let end = e.project().end() as f64 / rate as f64 + 0.5;
            run(
                &mut e,
                &audio,
                Some(Instant::now() + Duration::from_secs_f64(end)),
                false,
            );
        }
        Cmd::Serve {
            io,
            project,
            port,
            allow_origin,
            audio,
            open,
            tray,
        } => {
            let opts = serve_options(
                project,
                port,
                open || tray,
                allow_origin,
                audio.then(|| io_config(&io, 48_000, false)),
            );
            if tray {
                daw_engine::tray::run(opts)?;
            } else {
                daw_engine::server::serve(opts)?;
            }
        }
        Cmd::Drive { cmd } => {
            let cfg = daw_engine::server::config_dir();
            let mut d =
                daw_engine::drive::Drive::new(&cfg, daw_engine::drive::Endpoints::default());
            match cmd {
                DriveCmd::Status => {
                    println!("config folder: {}", cfg.display());
                    match d.client() {
                        Ok(_) => println!("OAuth client: set up"),
                        Err(e) => println!("OAuth client: {e}"),
                    }
                    println!("signed in: {}", if d.signed_in() { "yes" } else { "no" });
                }
                DriveCmd::Login => {
                    d.login(|url| {
                        println!(
                            "Opening the Google sign-in page. If nothing opens, go to:\n{url}"
                        );
                        daw_engine::server::open_in_browser(url);
                    })?;
                    println!("Signed in.");
                }
                DriveCmd::Logout => {
                    d.sign_out()?;
                    println!("Signed out.");
                }
                DriveCmd::Push { dir } => {
                    let (up, have) = d.push(&dir, false)?;
                    println!("Pushed: {up} media file(s) uploaded, {have} already there.");
                }
                DriveCmd::List => {
                    for (id, name) in d.list()? {
                        println!("{id}  {name}");
                    }
                }
                DriveCmd::Pull { id, dir } => {
                    let got = d.pull(&id, &dir)?;
                    println!(
                        "Pulled into {} ({got} media file(s) downloaded).",
                        dir.display()
                    );
                }
            }
        }
        Cmd::Nam {
            model,
            input,
            output,
            raw,
        } => {
            let spec = std::sync::Arc::new(daw_engine::nam::ModelSpec::parse(
                &std::fs::read_to_string(&model)?,
            )?);
            let src = AudioBuffer::load_wav(&input)?;
            if let Some(sr) = spec.sample_rate {
                if (sr - src.sample_rate as f32).abs() > 0.5 {
                    bail!("the model is {sr} Hz, the WAV {} Hz", src.sample_rate);
                }
            }
            let norm = if raw {
                1.0
            } else {
                spec.loudness
                    .map_or(1.0, |l| 10f32.powf((-18.0 - l) / 20.0))
            };
            let mut runner = daw_engine::nam::NamRunner::new(spec.clone());
            let mut x = src.channels[0].clone();
            let t = Instant::now();
            runner.process(&mut x);
            let secs = t.elapsed().as_secs_f64();
            x.iter_mut().for_each(|v| *v *= norm);
            AudioBuffer {
                sample_rate: src.sample_rate,
                channels: vec![x],
            }
            .write_wav(&output)?;
            let audio = src.frames() as f64 / src.sample_rate as f64;
            println!(
                "{}: {:.2} s of audio in {:.3} s ({:.0}x real time)",
                spec.name.as_deref().unwrap_or("model"),
                audio,
                secs,
                audio / secs.max(1e-9)
            );
        }
        Cmd::Calibrate { dir, io, input } => {
            let rate = Project::load(&dir)?.sample_rate;
            println!("Playing chirps out and listening on input {input} (loopback cable needed)…");
            let lag = daw_engine::calib::measure(&dir, &io_config(&io, rate, false), input)?;
            let mut p = Project::load(&dir)?;
            p.record_offset_frames = -(lag.frames as i64);
            p.save(&dir)?;
            println!(
                "round trip {} frames ({:.2} ms), confidence {:.2}; new takes will be moved {} frames earlier",
                lag.frames,
                lag.frames as f64 * 1000.0 / p.sample_rate as f64,
                lag.confidence,
                lag.frames
            );
        }
        Cmd::Record {
            dir,
            io,
            input,
            track,
            secs,
            at,
            click,
            no_monitor,
        } => {
            record(&dir, &io, input, &track, secs, at, click, !no_monitor)?;
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn record(
    dir: &Path,
    io: &Io,
    input: u16,
    track: &str,
    secs: f64,
    at: f64,
    click: bool,
    monitor: bool,
) -> Result<()> {
    let rate = if dir.join("project.json").exists() {
        Project::load(dir)?.sample_rate
    } else {
        48_000
    };
    let (mut e, r) = Engine::open(dir, rate)?;
    let t = e.edit(|p| Ok(p.add_track(track, Some(input))))?;
    // Only the new track records.
    let others: Vec<u32> = e
        .project()
        .tracks
        .iter()
        .filter(|x| x.armed && x.id != t)
        .map(|x| x.id)
        .collect();
    for id in others {
        e.set_track_armed(id, false)?;
    }
    e.set_track_armed(t, true)?;
    e.set_track_monitor(t, monitor)?;
    e.set_metronome(click);
    let audio = AudioIo::start(&io_config(io, rate, false), r, e.shared())?;
    print_io(&audio);
    if (input as usize) >= audio.info.in_channels {
        bail!(
            "input {input} doesn't exist: the device has {} channel(s)",
            audio.info.in_channels
        );
    }
    e.locate((at.max(0.0) * rate as f64) as u64);
    e.record(0)?;
    run(
        &mut e,
        &audio,
        Some(Instant::now() + Duration::from_secs_f64(secs)),
        false,
    );
    e.stop();
    std::thread::sleep(Duration::from_millis(100));
    drop(audio);
    e.wait_for_takes(Duration::from_secs(10));
    e.set_track_monitor(t, false)?;
    e.set_metronome(false);
    e.save_now();
    for n in e.take_notices() {
        eprintln!("{n}");
    }
    match e.project().track(t).and_then(|x| x.clips.last()) {
        Some(c) => println!(
            "recorded {:.2} s → {}",
            c.length as f64 / rate as f64,
            c.media
        ),
        None => bail!("nothing was recorded"),
    }
    Ok(())
}
