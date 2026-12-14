// Browser-mode stereo audio playback over AudioWorklet + MessagePort (no SharedArrayBuffer).
// Pulls stereo blocks from a caller-provided render(frames) callback to keep ~150 ms queued ahead,
// and drops queued audio immediately on start(), stop(), or seek().

export const WORKLET_NAME = "daw-player";
export const DEFAULT_WORKLET_URL = "/player-worklet.js";
export const DEFAULT_TARGET_MS = 150;
export const DEFAULT_BLOCK_FRAMES = 1024;

const MIN_REPORT_FRAMES = 128;
const COMPACT_THRESHOLD = 32;

/** Renders up to `frames` stereo frames as `[left, right]` planar buffers. */
export type RenderFn = (frames: number) => [Float32Array, Float32Array];

export interface UnderrunInfo {
  /** Number of underrun audio quanta in this report (1 on leading edge, >1 when throttled). */
  count: number;
  /** Cumulative underrun quanta recorded by this player instance. */
  total: number;
  /** Zero-filled missing frames represented by this report. */
  missingFrames: number;
  /** Frames currently estimated in flight after reconciling this report. */
  queuedFrames: number;
}

/** Minimal MessagePort surface, so tests can wire an in-memory paired port. */
export interface PortLike {
  onmessage: ((ev: { data: unknown }) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  start?(): void;
  close?(): void;
}

export interface WorkletNodeLike {
  readonly port: PortLike;
  connect(destination: unknown): void;
  disconnect(): void;
}

/** Minimal Web Audio host surface, allowing AudioContext + AudioWorkletNode injection in tests. */
export interface AudioHost {
  readonly sampleRate: number;
  readonly state: string;
  readonly destination: unknown;
  /** Seconds between the worklet's output and the speakers (AudioContext output + base latency). */
  readonly outputLatency?: number;
  addModule(url: string): Promise<void>;
  createWorkletNode(name: string, options: AudioWorkletNodeOptions): WorkletNodeLike;
  resume(): Promise<void>;
  close(): Promise<void>;
}

export type MainToWorkletMessage =
  | { type: "config"; reportFrames: number }
  | { type: "reset"; gen: number }
  | { type: "push"; gen: number; left: Float32Array; right: Float32Array }
  | { type: "play"; gen: number }
  | { type: "stop"; gen: number }
  | { type: "close" };

export type WorkletToMainMessage =
  | { type: "progress"; gen: number; consumed: number; queued: number }
  | { type: "underrun"; gen: number; consumed: number; count: number; missing: number; queued: number };

export interface PlayerOptions {
  /** Requested project sample rate in Hz (e.g. 48000 or 44100). */
  sampleRate: number;
  /** Callback that renders `frames` stereo frames as `[left, right]`. */
  render: RenderFn;
  /** Target lookahead buffer duration in milliseconds (default 150). */
  targetMs?: number;
  /** Frames requested per `render()` call (default 1024). */
  blockFrames?: number;
  /** URL of the AudioWorklet module (default "/player-worklet.js"). */
  workletUrl?: string;
  /** Called when the worklet runs dry while playing. */
  onUnderrun?: (info: UnderrunInfo) => void;
  /** Called if the browser AudioContext falls back to another rate (the player then resamples). */
  onSampleRateMismatch?: (actual: number, requested: number) => void;
  /** Called if `render()` throws (synchronously or during an async refill). */
  onError?: (error: unknown) => void;
  /** Optional host factory for tests (defaults to `createBrowserAudioHost`). */
  createHost?: (requestedSampleRate: number) => AudioHost;
}

/**
 * Streaming linear-interpolation resampler, used only when the browser didn't open the
 * AudioContext at the project's rate (rare: every current browser takes 44.1 / 48 kHz).
 * `step` = input rate / output rate. Keeps the last sample and the read phase between blocks.
 */
export class LinearResampler {
  private t = 0; // read position; index -1 is the previous block's last sample
  private prevL = 0;
  private prevR = 0;

  constructor(readonly step: number) {
    if (!(step > 0) || !Number.isFinite(step)) throw new RangeError(`Invalid resample step: ${step}`);
  }

  process(l: Float32Array, r: Float32Array): [Float32Array, Float32Array] {
    const n = Math.min(l.length, r.length);
    if (n === 0) return [new Float32Array(0), new Float32Array(0)];
    const count = Math.max(0, Math.floor((n - 1 - this.t) / this.step) + 1);
    const outL = new Float32Array(count);
    const outR = new Float32Array(count);
    let t = this.t;
    for (let k = 0; k < count; k++, t += this.step) {
      const i = Math.floor(t);
      const f = t - i;
      const aL = i < 0 ? this.prevL : l[i];
      const aR = i < 0 ? this.prevR : r[i];
      const bL = i + 1 < n ? l[i + 1] : aL;
      const bR = i + 1 < n ? r[i + 1] : aR;
      outL[k] = aL + (bL - aL) * f;
      outR[k] = aR + (bR - aR) * f;
    }
    this.t = t - n;
    this.prevL = l[n - 1];
    this.prevR = r[n - 1];
    return [outL, outR];
  }

  reset(): void {
    this.t = 0;
    this.prevL = 0;
    this.prevR = 0;
  }
}

/**
 * Creates a real Web Audio host backed by `AudioContext` and `AudioWorkletNode`.
 * Attempts to open at `requestedSampleRate` and falls back to the OS default if rejected.
 */
export function createBrowserAudioHost(requestedSampleRate: number): AudioHost {
  const AudioCtx =
    globalThis.AudioContext ??
    (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;

  if (!AudioCtx) {
    throw new Error("Web Audio API is not supported in this browser");
  }

  let ctx: AudioContext;
  try {
    ctx = new AudioCtx({ sampleRate: requestedSampleRate });
  } catch {
    ctx = new AudioCtx();
  }

  if (!ctx.audioWorklet) {
    void ctx.close().catch(() => {});
    throw new Error("AudioWorklet is unavailable (requires a secure context: HTTPS or localhost)");
  }

  return {
    get sampleRate() {
      return ctx.sampleRate;
    },
    get state() {
      return ctx.state;
    },
    get destination() {
      return ctx.destination;
    },
    get outputLatency() {
      return (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
    },
    addModule(url: string) {
      return ctx.audioWorklet.addModule(url);
    },
    createWorkletNode(name: string, options: AudioWorkletNodeOptions) {
      return new AudioWorkletNode(ctx, name, options) as unknown as WorkletNodeLike;
    },
    resume() {
      return ctx.resume();
    },
    close() {
      return ctx.close();
    },
  };
}

/**
 * Main-thread playback controller driving `web/public/player-worklet.js`.
 * Lazily creates the AudioContext on the first `start()`, keeps it warm on `stop()`,
 * and releases it on `close()`.
 */
export class BrowserPlayer {
  private readonly requestedSampleRate: number;
  private readonly render: RenderFn;
  private readonly targetMs: number;
  private readonly blockSize: number;
  private readonly workletUrl: string;
  private readonly reportFrames: number;
  private readonly onUnderrun?: (info: UnderrunInfo) => void;
  private readonly onSampleRateMismatch?: (actual: number, requested: number) => void;
  private readonly onError?: (error: unknown) => void;
  private readonly createHost: (requestedSampleRate: number) => AudioHost;

  private actualSampleRate: number;
  private resampler: LinearResampler | null = null;
  private host: AudioHost | null = null;
  private node: WorkletNodeLike | null = null;
  private port: PortLike | null = null;
  private initPromise: Promise<void> | null = null;

  private gen = 0;
  private playingState = false;
  private closed = false;

  private sentFrames = 0;
  private ackedConsumedFrames = 0;
  private totalPlayedFrames = 0;
  private underrunTotal = 0;

  constructor(options: PlayerOptions) {
    if (!Number.isFinite(options.sampleRate) || options.sampleRate <= 0) {
      throw new RangeError(`Invalid sampleRate: ${options.sampleRate}`);
    }
    if (typeof options.render !== "function") {
      throw new TypeError("render must be a function");
    }

    const targetMs = options.targetMs ?? DEFAULT_TARGET_MS;
    if (!Number.isFinite(targetMs) || targetMs <= 0) {
      throw new RangeError(`Invalid targetMs: ${targetMs}`);
    }

    const blockFrames = options.blockFrames ?? DEFAULT_BLOCK_FRAMES;
    if (!Number.isInteger(blockFrames) || blockFrames < 1) {
      throw new RangeError(`Invalid blockFrames: ${blockFrames}`);
    }

    this.requestedSampleRate = options.sampleRate;
    this.actualSampleRate = options.sampleRate;
    this.render = options.render;
    this.targetMs = targetMs;
    this.blockSize = blockFrames;
    this.workletUrl = options.workletUrl ?? DEFAULT_WORKLET_URL;
    this.reportFrames = Math.max(MIN_REPORT_FRAMES, Math.floor(blockFrames / 2));
    this.onUnderrun = options.onUnderrun;
    this.onSampleRateMismatch = options.onSampleRateMismatch;
    this.onError = options.onError;
    this.createHost = options.createHost ?? createBrowserAudioHost;
  }

  /** Whether playback is currently active. */
  get playing(): boolean {
    return this.playingState;
  }

  /** Active sample rate in Hz (reflects fallback rate once the AudioContext is opened). */
  get sampleRate(): number {
    return this.actualSampleRate;
  }

  /** Target queued lookahead in frames for the current sample rate. */
  get targetFrames(): number {
    return Math.max(1, Math.round((this.actualSampleRate * this.targetMs) / 1000));
  }

  /** Number of frames requested from `render()` per refill block. */
  get blockFrames(): number {
    return this.blockSize;
  }

  /**
   * How far the audio you hear trails what `render()` has produced, in seconds: everything queued
   * plus the device's output latency. The playhead shown = render position − this.
   */
  get latencySeconds(): number {
    return this.inFlightFrames / this.actualSampleRate + (this.host?.outputLatency ?? 0);
  }

  /** Estimated frames currently queued/in flight for the active playback generation. */
  get queuedFrames(): number {
    return this.inFlightFrames;
  }

  /** Cumulative stereo frames acknowledged as played by the worklet. */
  get playedFrames(): number {
    return this.totalPlayedFrames;
  }

  /** Cumulative underrun audio quanta reported by the worklet. */
  get underruns(): number {
    return this.underrunTotal;
  }

  private get inFlightFrames(): number {
    return Math.max(0, this.sentFrames - this.ackedConsumedFrames);
  }

  /**
   * Starts (or restarts) playback. Drops any previously queued audio, lazily initializes
   * the AudioContext and AudioWorklet on first call, pre-fills ~targetMs of audio, then plays.
   */
  async start(): Promise<void> {
    if (this.closed) {
      throw new Error("BrowserPlayer is closed");
    }

    const myGen = ++this.gen;
    this.playingState = true;
    this.sentFrames = 0;
    this.ackedConsumedFrames = 0;

    try {
      await this.ensureInitialized();
    } catch (err) {
      if (this.gen === myGen) {
        this.playingState = false;
      }
      throw err;
    }

    if (this.closed || this.gen !== myGen || !this.playingState || !this.host || !this.port) {
      return;
    }

    if (this.host.state !== "running") {
      await this.host.resume();
      if (this.closed || this.gen !== myGen || !this.playingState || !this.port) {
        return;
      }
    }

    this.beginPlayback(myGen, true);
  }

  /**
   * Stops playback and drops all queued blocks immediately.
   * Keeps the AudioContext warm for instant restart.
   */
  stop(): void {
    if (this.closed) return;

    const nextGen = ++this.gen;
    this.playingState = false;
    this.sentFrames = 0;
    this.ackedConsumedFrames = 0;

    if (this.port) {
      this.post({ type: "stop", gen: nextGen });
    }
  }

  /**
   * Drops all queued blocks immediately.
   * If playing, synchronously pre-fills from the new render position and resumes playback;
   * if stopped, clears any buffered state without calling `render()`.
   */
  seek(): void {
    if (this.closed) return;

    const myGen = ++this.gen;
    this.sentFrames = 0;
    this.ackedConsumedFrames = 0;

    if (!this.playingState) {
      if (this.port) {
        this.post({ type: "reset", gen: myGen });
      }
      return;
    }

    if (this.port) {
      this.beginPlayback(myGen, true);
      return;
    }

    // `start()` is still awaiting initial worklet load; once ready, start from this seek generation.
    if (this.initPromise) {
      void this.initPromise.then(
        () => {
          if (this.closed || this.gen !== myGen || !this.playingState || !this.port) return;
          this.beginPlayback(myGen, false);
        },
        () => {},
      );
    }
  }

  /** Permanently shuts down the worklet processor and closes the AudioContext. */
  async close(): Promise<void> {
    if (this.closed) return;

    this.closed = true;
    this.playingState = false;
    this.gen++;
    this.sentFrames = 0;
    this.ackedConsumedFrames = 0;

    const port = this.port;
    const node = this.node;
    const host = this.host;
    this.port = null;
    this.node = null;
    this.host = null;
    this.initPromise = null;

    if (port) {
      port.onmessage = null;
      port.postMessage({ type: "close" } satisfies MainToWorkletMessage);
      port.close?.();
    }

    if (node) {
      node.disconnect();
    }

    if (host) {
      await host.close();
    }
  }

  private ensureInitialized(): Promise<void> {
    if (this.port) return Promise.resolve();
    if (this.initPromise) return this.initPromise;

    // Create the AudioContext and call resume() synchronously within the user-gesture turn
    // before awaiting addModule() (required for Safari autoplay rules).
    const host = this.createHost(this.requestedSampleRate);
    this.host = host;
    const resumePromise = host.resume();
    resumePromise.catch(() => {});

    this.actualSampleRate = host.sampleRate;
    if (this.actualSampleRate !== this.requestedSampleRate) {
      this.resampler = new LinearResampler(this.requestedSampleRate / this.actualSampleRate);
      this.onSampleRateMismatch?.(this.actualSampleRate, this.requestedSampleRate);
    }

    const promise = (async () => {
      try {
        await host.addModule(this.workletUrl);
        await resumePromise;

        if (this.closed) {
          return;
        }

        const node = host.createWorkletNode(WORKLET_NAME, {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        node.connect(host.destination);

        node.port.onmessage = (ev) => this.handleWorkletMessage(ev.data);
        node.port.start?.();

        this.node = node;
        this.port = node.port;

        this.post({ type: "config", reportFrames: this.reportFrames });
      } catch (err) {
        this.initPromise = null;
        if (this.host === host) {
          this.host = null;
          await host.close().catch(() => {});
        }
        throw err;
      }
    })();

    this.initPromise = promise;
    return promise;
  }

  private beginPlayback(expectedGen: number, throwOnError: boolean): void {
    if (this.closed || !this.playingState || !this.port || this.gen !== expectedGen) return;

    this.post({ type: "reset", gen: expectedGen });
    this.resampler?.reset();
    this.refill(expectedGen, throwOnError);

    if (this.closed || !this.playingState || !this.port || this.gen !== expectedGen) return;
    this.post({ type: "play", gen: expectedGen });
  }

  private refill(expectedGen: number, throwOnError: boolean): void {
    while (
      !this.closed &&
      this.playingState &&
      this.port !== null &&
      this.gen === expectedGen &&
      this.inFlightFrames < this.targetFrames
    ) {
      let pair: [Float32Array, Float32Array];
      try {
        pair = this.render(this.blockSize);
      } catch (err) {
        const stopGen = ++this.gen;
        this.playingState = false;
        this.sentFrames = 0;
        this.ackedConsumedFrames = 0;
        if (this.port) {
          this.post({ type: "stop", gen: stopGen });
        }
        this.onError?.(err);
        if (throwOnError) {
          throw err;
        }
        return;
      }

      // Guard against render() synchronously invoking stop(), seek(), or close().
      if (this.closed || !this.playingState || !this.port || this.gen !== expectedGen) {
        return;
      }

      if (!pair || !pair[0] || !pair[1]) {
        break;
      }

      const [rawL, rawR] = pair;
      if (Math.min(rawL.length, rawR.length) <= 0) {
        break;
      }

      // Owned buffers before transferring (the resampler makes new ones; otherwise slice), so
      // caller scratch / WASM buffers are never detached or rejected by DataCloneError.
      const [left, right] = this.resampler
        ? this.resampler.process(rawL, rawR)
        : [rawL.slice(0, Math.min(rawL.length, rawR.length)), rawR.slice(0, Math.min(rawL.length, rawR.length))];
      const n = left.length;
      if (n === 0) continue;
      this.port.postMessage(
        { type: "push", gen: expectedGen, left, right } satisfies MainToWorkletMessage,
        [left.buffer, right.buffer],
      );
      this.sentFrames += n;
    }
  }

  private handleWorkletMessage(raw: unknown): void {
    if (this.closed || !raw || typeof raw !== "object") return;
    const msg = raw as Partial<WorkletToMainMessage>;

    if (typeof msg.gen !== "number" || msg.gen !== this.gen) {
      return;
    }
    if (!this.playingState) {
      return;
    }

    if (msg.type === "progress") {
      if (typeof msg.consumed === "number" && msg.consumed > 0) {
        this.ackedConsumedFrames += msg.consumed;
        this.totalPlayedFrames += msg.consumed;
      }
      this.refill(msg.gen, false);
      return;
    }

    if (msg.type === "underrun") {
      if (typeof msg.consumed === "number" && msg.consumed > 0) {
        this.ackedConsumedFrames += msg.consumed;
        this.totalPlayedFrames += msg.consumed;
      }
      const count = typeof msg.count === "number" && msg.count > 0 ? msg.count : 1;
      const missingFrames =
        typeof msg.missing === "number" && msg.missing >= 0 ? msg.missing : 0;
      this.underrunTotal += count;

      this.onUnderrun?.({
        count,
        total: this.underrunTotal,
        missingFrames,
        queuedFrames: this.queuedFrames,
      });

      if (!this.closed && this.playingState && this.gen === msg.gen) {
        this.refill(msg.gen, false);
      }
    }
  }

  private post(message: MainToWorkletMessage): void {
    this.port?.postMessage(message);
  }
}
