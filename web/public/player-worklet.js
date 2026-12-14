"use strict";

// Stereo FIFO queue processor for browser-mode playback (no SharedArrayBuffer).
// Receives planar stereo Float32Array blocks over MessagePort and plays them
// smoothly across render quanta, flushing immediately on reset/stop.

const PROCESSOR_NAME = "daw-player";
const DEFAULT_REPORT_FRAMES = 512;
const MIN_REPORT_FRAMES = 128;
const COMPACT_THRESHOLD = 32;
const UNDERRUN_THROTTLE_QUANTA = 32;

/** @param {unknown} value */
function isFloat32Array(value) {
  return (
    value instanceof Float32Array ||
    Object.prototype.toString.call(value) === "[object Float32Array]"
  );
}

class DawPlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    /** @type {Array<{ left: Float32Array; right: Float32Array; length: number } | null>} */
    this.queue = [];
    this.head = 0;
    this.headOffset = 0;
    this.queuedFrames = 0;

    this.activeGen = 0;
    this.playing = false;
    this.closed = false;

    this.reportFrames = DEFAULT_REPORT_FRAMES;
    this.pendingConsumed = 0;

    this.inUnderrun = false;
    this.throttledUnderrunQuanta = 0;
    this.throttledUnderrunMissing = 0;

    this.port.onmessage = (event) => {
      this.handleMessage(event.data);
    };
  }

  /** @param {unknown} raw */
  handleMessage(raw) {
    if (!raw || typeof raw !== "object") return;
    const msg = /** @type {Record<string, unknown>} */ (raw);

    switch (msg.type) {
      case "config": {
        if (typeof msg.reportFrames === "number" && Number.isFinite(msg.reportFrames)) {
          this.reportFrames = Math.max(MIN_REPORT_FRAMES, Math.floor(msg.reportFrames));
        }
        break;
      }

      case "reset": {
        if (this.closed || typeof msg.gen !== "number" || msg.gen < this.activeGen) return;
        this.activeGen = msg.gen;
        this.playing = false;
        this.clearQueue();
        break;
      }

      case "push": {
        if (this.closed || msg.gen !== this.activeGen) return;
        const left = msg.left;
        const right = msg.right;
        if (!isFloat32Array(left) || !isFloat32Array(right)) return;
        const length = Math.min(left.length, right.length);
        if (length <= 0) return;
        this.queue.push({ left, right, length });
        this.queuedFrames += length;
        break;
      }

      case "play": {
        if (this.closed || msg.gen !== this.activeGen) return;
        this.playing = true;
        this.inUnderrun = false;
        this.throttledUnderrunQuanta = 0;
        this.throttledUnderrunMissing = 0;
        break;
      }

      case "stop": {
        if (this.closed || typeof msg.gen !== "number" || msg.gen < this.activeGen) return;
        this.activeGen = msg.gen;
        this.playing = false;
        this.clearQueue();
        break;
      }

      case "close": {
        this.closed = true;
        this.playing = false;
        this.clearQueue();
        break;
      }

      default:
        break;
    }
  }

  clearQueue() {
    this.queue.length = 0;
    this.head = 0;
    this.headOffset = 0;
    this.queuedFrames = 0;
    this.pendingConsumed = 0;
    this.inUnderrun = false;
    this.throttledUnderrunQuanta = 0;
    this.throttledUnderrunMissing = 0;
  }

  compactQueue() {
    if (this.head === this.queue.length) {
      this.queue.length = 0;
      this.head = 0;
      return;
    }
    if (this.head >= COMPACT_THRESHOLD && this.head * 2 >= this.queue.length) {
      const remaining = this.queue.length - this.head;
      for (let i = 0; i < remaining; i++) {
        this.queue[i] = this.queue[this.head + i];
      }
      this.queue.length = remaining;
      this.head = 0;
    }
  }

  /**
   * @param {Float32Array[][]} _inputs
   * @param {Float32Array[][]} outputs
   */
  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) {
      return !this.closed;
    }

    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const frames = outL.length;

    // Zero any extra channels beyond stereo.
    for (let ch = 2; ch < output.length; ch++) {
      output[ch].fill(0);
    }

    if (this.closed) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return false;
    }

    if (!this.playing || frames === 0) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }

    let written = 0;
    while (written < frames && this.head < this.queue.length) {
      const block = this.queue[this.head];
      if (!block) {
        this.head++;
        this.headOffset = 0;
        continue;
      }

      const available = block.length - this.headOffset;
      const toCopy = Math.min(frames - written, available);
      const srcL = block.left;
      const srcR = block.right;
      const off = this.headOffset;

      if (outR) {
        for (let i = 0; i < toCopy; i++) {
          outL[written + i] = srcL[off + i];
          outR[written + i] = srcR[off + i];
        }
      } else {
        for (let i = 0; i < toCopy; i++) {
          outL[written + i] = srcL[off + i];
        }
      }

      written += toCopy;
      this.headOffset += toCopy;
      this.queuedFrames -= toCopy;

      if (this.headOffset >= block.length) {
        this.queue[this.head] = null;
        this.head++;
        this.headOffset = 0;
      }
    }

    if (this.head > 0) {
      this.compactQueue();
    }

    if (written > 0) {
      this.pendingConsumed += written;
    }

    if (written < frames) {
      // Underrun: fill remainder with hard silence and report immediately on leading edge.
      outL.fill(0, written);
      if (outR) outR.fill(0, written);

      const missing = frames - written;
      if (!this.inUnderrun) {
        this.inUnderrun = true;
        this.throttledUnderrunQuanta = 0;
        this.throttledUnderrunMissing = 0;
        const consumed = this.pendingConsumed;
        this.pendingConsumed = 0;
        this.port.postMessage({
          type: "underrun",
          gen: this.activeGen,
          consumed,
          count: 1,
          missing,
          queued: this.queuedFrames,
        });
      } else {
        this.throttledUnderrunQuanta += 1;
        this.throttledUnderrunMissing += missing;
        if (this.throttledUnderrunQuanta >= UNDERRUN_THROTTLE_QUANTA) {
          const consumed = this.pendingConsumed;
          const count = this.throttledUnderrunQuanta;
          const totalMissing = this.throttledUnderrunMissing;
          this.pendingConsumed = 0;
          this.throttledUnderrunQuanta = 0;
          this.throttledUnderrunMissing = 0;
          this.port.postMessage({
            type: "underrun",
            gen: this.activeGen,
            consumed,
            count,
            missing: totalMissing,
            queued: this.queuedFrames,
          });
        } else if (this.pendingConsumed > 0 && this.queuedFrames === 0) {
          // Ensure main-thread in-flight accounting never stalls on sub-quantum pushes.
          const consumed = this.pendingConsumed;
          this.pendingConsumed = 0;
          this.port.postMessage({
            type: "progress",
            gen: this.activeGen,
            consumed,
            queued: 0,
          });
        }
      }
      return true;
    }

    // Full quantum played cleanly: recover from any prior underrun state.
    if (this.inUnderrun) {
      this.inUnderrun = false;
      this.throttledUnderrunQuanta = 0;
      this.throttledUnderrunMissing = 0;
    }

    if (this.pendingConsumed >= this.reportFrames) {
      const consumed = this.pendingConsumed;
      this.pendingConsumed = 0;
      this.port.postMessage({
        type: "progress",
        gen: this.activeGen,
        consumed,
        queued: this.queuedFrames,
      });
    }

    return true;
  }
}

registerProcessor(PROCESSOR_NAME, DawPlayerProcessor);
