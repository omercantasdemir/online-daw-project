//! Local audio engine: owns the audio interface, the project and its recordings.
//!
//! Layers, bottom up:
//! - [`project`] / [`edit`]: the saved model and clip edits (plain data, no audio).
//! - [`media`]: WAV files in memory.
//! - [`session`] / [`renderer`]: what the audio thread plays, and the real-time mixer.
//! - [`recorder`]: writes takes to disk off the audio thread.
//! - [`engine`]: control side tying it together (edits, undo, transport, saving).
//! - [`device`]: the audio interface.
//! - [`fx`] / [`nam`] / [`drums`]: insert effects, amp models and the drum grid.
//! - [`server`]: the WebSocket API the web UI talks to.
//! - [`calib`]: round-trip latency measurement.
//! - [`render`]: offline bounce.

pub mod calib;
pub mod device;
pub mod drive;
pub mod drums;
pub mod edit;
pub mod engine;
pub mod fft;
pub mod fs;
pub mod fx;
pub mod media;
pub mod nam;
pub mod project;
pub mod recorder;
pub mod render;
pub mod renderer;
pub mod server;
pub mod session;
pub mod tray;
pub mod ws;

pub use engine::Engine;
pub use project::Project;
