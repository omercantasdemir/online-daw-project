//! Local audio engine: owns the audio interface, the project and its recordings.
//!
//! Layers, bottom up:
//! - [`project`] / [`edit`]: the saved model and clip edits (plain data, no audio).
//! - [`media`]: WAV files in memory.
//! - [`session`] / [`renderer`]: what the audio thread plays, and the real-time mixer.
//! - [`recorder`]: writes takes to disk off the audio thread.
//! - [`engine`]: control side tying it together (edits, undo, transport, saving).
//! - [`device`]: the audio interface.
//! - [`render`]: offline bounce.

pub mod device;
pub mod edit;
pub mod engine;
pub mod media;
pub mod project;
pub mod recorder;
pub mod render;
pub mod renderer;
pub mod session;

pub use engine::Engine;
pub use project::Project;
