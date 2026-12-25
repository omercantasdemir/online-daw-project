// Browser-mode audio file decoding via OfflineAudioContext.decodeAudioData,
// plus audio file filtering and planar buffer packing for the WASM core.

/** Value for `<input type="file" accept={AUDIO_ACCEPT} />`. */
export const AUDIO_ACCEPT = "audio/*,.wav,.mp3,.flac,.ogg,.m4a";

/** Default decode sample rate (matches the default project sample rate). */
export const DEFAULT_DECODE_SAMPLE_RATE = 48000;

const RENDER_QUANTUM_FRAMES = 128;
const AUDIO_EXT_RE = /\.(wav|mp3|flac|ogg|oga|m4a|aac|opus|aif|aiff|weba)$/i;

export type DecodeErrorCode = "unsupported" | "invalid_input" | "read_failed" | "decode_failed";

export class DecodeError extends Error {
  readonly code: DecodeErrorCode;

  constructor(code: DecodeErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DecodeError";
    this.code = code;
  }
}

export interface DecodedAudio {
  sampleRate: number;
  channels: Float32Array[];
}

export type AudioSource = Blob | ArrayBuffer | Uint8Array;

/** Minimal `AudioBuffer` surface required by `decodeAudio`, for test injection. */
export interface AudioBufferLike {
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly length: number;
  getChannelData(channel: number): Float32Array;
}

/** Minimal `BaseAudioContext` decoding surface, supporting Promise and legacy callback forms. */
export interface DecodeContextLike {
  decodeAudioData(
    audioData: ArrayBuffer,
    successCallback?: (decodedData: AudioBufferLike) => void,
    errorCallback?: (error: unknown) => void,
  ): Promise<AudioBufferLike> | void;
}

export interface DecodeOptions {
  /** Sample rate passed to `OfflineAudioContext` (defaults to `DEFAULT_DECODE_SAMPLE_RATE`). */
  sampleRate?: number;
  /** Optional context factory for tests (defaults to `OfflineAudioContext`). */
  createContext?: (sampleRate: number) => DecodeContextLike;
}

type OfflineAudioContextCtor = new (
  numberOfChannels: number,
  length: number,
  sampleRate: number,
) => DecodeContextLike;

function getOfflineAudioContextCtor(): OfflineAudioContextCtor | undefined {
  const g = globalThis as unknown as {
    OfflineAudioContext?: OfflineAudioContextCtor;
    webkitOfflineAudioContext?: OfflineAudioContextCtor;
  };
  if (typeof g.OfflineAudioContext === "function") return g.OfflineAudioContext;
  if (typeof g.webkitOfflineAudioContext === "function") return g.webkitOfflineAudioContext;
  return undefined;
}

/** SSR-safe check for whether `OfflineAudioContext` decoding is available. */
export function isAudioDecodeSupported(): boolean {
  return getOfflineAudioContextCtor() !== undefined;
}

async function sourceToOwnedArrayBuffer(source: AudioSource): Promise<ArrayBuffer> {
  if (source instanceof ArrayBuffer) {
    return source.slice(0);
  }
  if (source instanceof Uint8Array) {
    const copy = new Uint8Array(new ArrayBuffer(source.byteLength));
    copy.set(source);
    return copy.buffer;
  }
  if (source && typeof source === "object" && typeof (source as Blob).arrayBuffer === "function") {
    try {
      return await (source as Blob).arrayBuffer();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new DecodeError("read_failed", `Failed to read audio file: ${detail}`, { cause: err });
    }
  }
  throw new DecodeError("invalid_input", "Expected a File, Blob, ArrayBuffer, or Uint8Array");
}

function decodeWithContext(ctx: DecodeContextLike, data: ArrayBuffer): Promise<AudioBufferLike> {
  return new Promise<AudioBufferLike>((resolve, reject) => {
    let settled = false;
    const onSuccess = (buf: AudioBufferLike) => {
      if (settled) return;
      settled = true;
      resolve(buf);
    };
    const onError = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err ?? new Error("decodeAudioData failed"));
    };

    let maybePromise: Promise<AudioBufferLike> | void;
    try {
      maybePromise = ctx.decodeAudioData(data, onSuccess, onError);
    } catch (err) {
      onError(err);
      return;
    }

    if (maybePromise && typeof (maybePromise as Promise<AudioBufferLike>).then === "function") {
      maybePromise.then(onSuccess, onError);
    }
  });
}

/**
 * Decodes an audio `File`, `Blob`, `ArrayBuffer`, or `Uint8Array` into float32 PCM channels
 * using `OfflineAudioContext.decodeAudioData` without performing any JS resampling pass.
 *
 * Caller-provided `ArrayBuffer` / `Uint8Array` inputs are cloned before decoding so
 * `decodeAudioData` never detaches the caller's buffer. Returned channels come directly
 * from `AudioBuffer.getChannelData(c)` (zero-copy).
 */
export async function decodeAudio(source: AudioSource, options?: DecodeOptions): Promise<DecodedAudio> {
  const sampleRate = options?.sampleRate ?? DEFAULT_DECODE_SAMPLE_RATE;
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new DecodeError("invalid_input", `Invalid sample rate: ${sampleRate}`);
  }

  const data = await sourceToOwnedArrayBuffer(source);
  if (data.byteLength === 0) {
    throw new DecodeError("invalid_input", "Audio input is empty");
  }

  let ctx: DecodeContextLike;
  if (options?.createContext) {
    ctx = options.createContext(sampleRate);
  } else {
    const Ctor = getOfflineAudioContextCtor();
    if (!Ctor) {
      throw new DecodeError("unsupported", "OfflineAudioContext is not supported in this browser");
    }
    try {
      ctx = new Ctor(1, RENDER_QUANTUM_FRAMES, sampleRate);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new DecodeError("decode_failed", `Could not create OfflineAudioContext: ${detail}`, { cause: err });
    }
  }

  let buffer: AudioBufferLike;
  try {
    buffer = await decodeWithContext(ctx, data);
  } catch (err) {
    if (err instanceof DecodeError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new DecodeError("decode_failed", `Could not decode audio: ${detail}`, { cause: err });
  }

  if (
    !buffer ||
    !Number.isFinite(buffer.sampleRate) ||
    buffer.sampleRate <= 0 ||
    !Number.isInteger(buffer.numberOfChannels) ||
    buffer.numberOfChannels <= 0 ||
    !Number.isInteger(buffer.length) ||
    buffer.length <= 0
  ) {
    throw new DecodeError("decode_failed", "Decoded audio buffer is empty or invalid");
  }

  const channels: Float32Array[] = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    channels.push(buffer.getChannelData(c));
  }

  return {
    sampleRate: buffer.sampleRate,
    channels,
  };
}

/**
 * Concatenates channel arrays sequentially into a single planar `Float32Array`,
 * matching the layout expected by `Studio.import_audio` and `Studio.add_ir`.
 */
export function toPlanar(channels: readonly Float32Array[]): Float32Array {
  if (channels.length === 0) return new Float32Array(0);
  const frames = channels[0].length;
  for (let c = 1; c < channels.length; c++) {
    if (channels[c].length !== frames) {
      throw new DecodeError(
        "invalid_input",
        `Channel ${c} length (${channels[c].length}) does not match channel 0 length (${frames})`,
      );
    }
  }
  if (frames === 0) return new Float32Array(0);
  const out = new Float32Array(channels.length * frames);
  for (let c = 0; c < channels.length; c++) {
    out.set(channels[c], c * frames);
  }
  return out;
}

/** Returns true if a file looks like audio by `audio/*` MIME type or common audio extension. */
export function isAudioFile(file: Pick<File, "name" | "type">): boolean {
  const type = (file.type ?? "").trim().toLowerCase();
  if (type.startsWith("audio/")) return true;
  return AUDIO_EXT_RE.test(file.name ?? "");
}

/** Keeps only files accepted by `isAudioFile`, preserving order. */
export function filterAudioFiles(files: Iterable<File> | ArrayLike<File>): File[] {
  return Array.from(files).filter((f) => isAudioFile(f));
}
