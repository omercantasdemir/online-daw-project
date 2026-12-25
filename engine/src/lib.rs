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

pub mod api;
#[cfg(feature = "native")]
pub mod calib;
#[cfg(feature = "native")]
pub mod device;
#[cfg(feature = "native")]
pub mod drive;
pub mod drums;
pub mod edit;
#[cfg(feature = "native")]
pub mod engine;
pub mod fft;
#[cfg(feature = "native")]
pub mod fs;
pub mod fx;
pub mod media;
pub mod nam;
pub mod pitch;
#[cfg(feature = "native")]
pub mod presets;
pub mod project;
#[cfg(feature = "native")]
pub mod recorder;
pub mod render;
pub mod renderer;
#[cfg(feature = "native")]
pub mod server;
pub mod session;
pub mod stretch;
#[cfg(feature = "native")]
pub mod transfer;
#[cfg(feature = "native")]
pub mod tray;
#[cfg(feature = "native")]
pub mod ws;

#[cfg(feature = "native")]
pub use engine::Engine;
pub use project::Project;
