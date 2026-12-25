// Browser-mode RIFF/WAVE encoder (16-bit PCM, 24-bit PCM, 32-bit IEEE float; any channel count)
// and cross-browser Blob download helper.

export const WAV_FORMAT_PCM = 1;
export const WAV_FORMAT_IEEE_FLOAT = 3;
export const DEFAULT_WAV_MIME_TYPE = "audio/wav";
export const DEFAULT_REVOKE_DELAY_MS = 1000;

export type WavFormat = "pcm16" | "pcm24" | "f32";

/** Minimal anchor surface used by `downloadBlob`, allowing DOM-free testing. */
export interface DownloadAnchorLike {
  href: string;
  download: string;
  style: { display: string };
  click(): void;
  remove(): void;
}

/** Minimal browser DOM/URL/timer surface required by `downloadBlob`. */
export interface DownloadEnv {
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
  createAnchor(): DownloadAnchorLike;
  appendAnchor(anchor: DownloadAnchorLike): void;
  schedule(fn: () => void, delayMs: number): void;
}

export interface DownloadBlobOptions {
  /** MIME type applied when wrapping raw bytes in a Blob (default `"audio/wav"`). */
  mimeType?: string;
  /** Delay in milliseconds before removing the anchor and revoking the object URL (default 1000). */
  revokeDelayMs?: number;
  /** Optional environment override for tests (defaults to browser DOM + URL + setTimeout). */
  env?: DownloadEnv;
}

const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;
const PCM_HEADER_SIZE = 44;
const FLOAT_HEADER_SIZE = 58;
const PCM16_SCALE = 32768;
const PCM16_MIN = -32768;
const PCM16_MAX = 32767;
const PCM24_SCALE = 8388608;
const PCM24_MIN = -8388608;
const PCM24_MAX = 8388607;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;

interface FormatSpec {
  audioFormat: typeof WAV_FORMAT_PCM | typeof WAV_FORMAT_IEEE_FLOAT;
  bitsPerSample: 16 | 24 | 32;
  bytesPerSample: 2 | 3 | 4;
  headerSize: number;
}

function getFormatSpec(format: WavFormat): FormatSpec {
  switch (format) {
    case "pcm16":
      return {
        audioFormat: WAV_FORMAT_PCM,
        bitsPerSample: 16,
        bytesPerSample: 2,
        headerSize: PCM_HEADER_SIZE,
      };
    case "pcm24":
      return {
        audioFormat: WAV_FORMAT_PCM,
        bitsPerSample: 24,
        bytesPerSample: 3,
        headerSize: PCM_HEADER_SIZE,
      };
    case "f32":
      return {
        audioFormat: WAV_FORMAT_IEEE_FLOAT,
        bitsPerSample: 32,
        bytesPerSample: 4,
        headerSize: FLOAT_HEADER_SIZE,
      };
    default: {
      const invalid: never = format;
      throw new RangeError(`Unsupported WAV format: ${String(invalid)}`);
    }
  }
}

function writeFourCC(bytes: Uint8Array, offset: number, fourCC: string): void {
  bytes[offset] = fourCC.charCodeAt(0);
  bytes[offset + 1] = fourCC.charCodeAt(1);
  bytes[offset + 2] = fourCC.charCodeAt(2);
  bytes[offset + 3] = fourCC.charCodeAt(3);
}

/**
 * Encodes planar `Float32Array` channel buffers into a RIFF/WAVE byte array.
 *
 * - `"pcm16"` and `"pcm24"` emit a 44-byte header (`wFormatTag = 1`) and clip samples to `±1`,
 *   scaling by `2^(bits - 1)` and saturating to `[-2^(bits - 1), 2^(bits - 1) - 1]` (`NaN` → `0`).
 *   Odd-length 24-bit `data` chunks are followed by one RIFF alignment pad byte (`0x00`).
 * - `"f32"` (default) emits a 58-byte header (`wFormatTag = 3`, `cbSize = 0`, plus a `fact` chunk)
 *   and writes finite `float32` samples verbatim (`NaN` → `0`, `+Infinity` → `1`, `-Infinity` → `-1`).
 */
export function encodeWav(
  channels: readonly Float32Array[],
  sampleRate: number,
  format: WavFormat = "f32",
): Uint8Array<ArrayBuffer> {
  if (!channels || typeof channels.length !== "number") {
    throw new TypeError("channels must be an array of Float32Array buffers");
  }
  const numChannels = channels.length;
  if (!Number.isInteger(numChannels) || numChannels < 1 || numChannels > MAX_UINT16) {
    throw new RangeError(`Channel count must be an integer between 1 and ${MAX_UINT16}, got ${numChannels}`);
  }
  for (let c = 0; c < numChannels; c++) {
    if (!(channels[c] instanceof Float32Array)) {
      throw new TypeError(`Channel ${c} must be a Float32Array`);
    }
  }
  const frames = channels[0].length;
  for (let c = 1; c < numChannels; c++) {
    if (channels[c].length !== frames) {
      throw new RangeError(
        `Channel ${c} length (${channels[c].length}) does not match channel 0 length (${frames})`,
      );
    }
  }
  if (!Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > MAX_UINT32) {
    throw new RangeError(`Sample rate must be an integer between 1 and ${MAX_UINT32}, got ${sampleRate}`);
  }

  const spec = getFormatSpec(format);
  const blockAlign = numChannels * spec.bytesPerSample;
  if (blockAlign > MAX_UINT16) {
    throw new RangeError(`blockAlign (${blockAlign}) exceeds 16-bit WAV header limit (${MAX_UINT16})`);
  }
  const byteRate = sampleRate * blockAlign;
  if (!Number.isSafeInteger(byteRate) || byteRate > MAX_UINT32) {
    throw new RangeError(`byteRate (${byteRate}) exceeds 32-bit WAV header limit (${MAX_UINT32})`);
  }
  const dataSize = frames * blockAlign;
  if (!Number.isSafeInteger(dataSize) || dataSize > MAX_UINT32) {
    throw new RangeError(`WAV data chunk size (${dataSize}) exceeds 32-bit RIFF limit (${MAX_UINT32})`);
  }
  const padByte = dataSize % 2;
  const riffSize = spec.headerSize - 8 + dataSize + padByte;
  if (!Number.isSafeInteger(riffSize) || riffSize > MAX_UINT32) {
    throw new RangeError(`RIFF chunk size (${riffSize}) exceeds 32-bit RIFF limit (${MAX_UINT32})`);
  }

  const totalSize = 8 + riffSize;
  const buffer = new ArrayBuffer(totalSize);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  // RIFF header
  writeFourCC(bytes, 0, "RIFF");
  view.setUint32(4, riffSize, true);
  writeFourCC(bytes, 8, "WAVE");

  // fmt chunk
  writeFourCC(bytes, 12, "fmt ");
  const fmtSize = spec.audioFormat === WAV_FORMAT_IEEE_FLOAT ? 18 : 16;
  view.setUint32(16, fmtSize, true);
  view.setUint16(20, spec.audioFormat, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, spec.bitsPerSample, true);

  let dataChunkOffset = 36;
  if (spec.audioFormat === WAV_FORMAT_IEEE_FLOAT) {
    view.setUint16(36, 0, true); // cbSize = 0
    writeFourCC(bytes, 38, "fact");
    view.setUint32(42, 4, true); // fact chunk size
    view.setUint32(46, frames, true); // dwSampleLength (per-channel frames)
    dataChunkOffset = 50;
  }

  // data chunk header
  writeFourCC(bytes, dataChunkOffset, "data");
  view.setUint32(dataChunkOffset + 4, dataSize, true);

  let offset = spec.headerSize;
  if (format === "pcm16") {
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < numChannels; c++) {
        const s = channels[c][i];
        const clamped = Number.isNaN(s) ? 0 : s < -1 ? -1 : s > 1 ? 1 : s;
        const scaled = Math.round(clamped * PCM16_SCALE);
        const int16 = scaled > PCM16_MAX ? PCM16_MAX : scaled < PCM16_MIN ? PCM16_MIN : scaled;
        view.setInt16(offset, int16, true);
        offset += 2;
      }
    }
  } else if (format === "pcm24") {
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < numChannels; c++) {
        const s = channels[c][i];
        const clamped = Number.isNaN(s) ? 0 : s < -1 ? -1 : s > 1 ? 1 : s;
        const scaled = Math.round(clamped * PCM24_SCALE);
        const int24 = scaled > PCM24_MAX ? PCM24_MAX : scaled < PCM24_MIN ? PCM24_MIN : scaled;
        bytes[offset] = int24 & 0xff;
        bytes[offset + 1] = (int24 >> 8) & 0xff;
        bytes[offset + 2] = (int24 >> 16) & 0xff;
        offset += 3;
      }
    }
  } else {
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < numChannels; c++) {
        const s = channels[c][i];
        const value = Number.isFinite(s) ? s : Number.isNaN(s) ? 0 : s > 0 ? 1 : -1;
        view.setFloat32(offset, value, true);
        offset += 4;
      }
    }
  }

  if (padByte === 1) {
    bytes[offset] = 0;
  }

  return bytes;
}

/**
 * Extracts a safe download basename from a filename or path (`/` or `\`), stripping ASCII control
 * characters and falling back to `fallback` when the result is empty, `"."`, or `".."`.
 */
export function sanitizeDownloadName(name: string, fallback = "download.wav"): string {
  const segments = name.split(/[/\\]/);
  const last = segments[segments.length - 1] ?? "";
  const cleaned = last.replace(CONTROL_CHARS_RE, "").trim();
  if (cleaned === "" || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  return cleaned;
}

function toBlob(bytes: Uint8Array | ArrayBuffer | Blob, mimeType?: string): Blob {
  if (bytes instanceof Blob) {
    if (mimeType !== undefined && bytes.type !== mimeType) {
      return new Blob([bytes], { type: mimeType });
    }
    return bytes;
  }
  const type = mimeType ?? DEFAULT_WAV_MIME_TYPE;
  if (bytes instanceof ArrayBuffer) {
    return new Blob([bytes], { type });
  }
  if (bytes instanceof Uint8Array) {
    if (bytes.buffer instanceof ArrayBuffer) {
      const view: Uint8Array<ArrayBuffer> = new Uint8Array(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      return new Blob([view], { type });
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new Blob([copy], { type });
  }
  throw new TypeError("bytes must be a Uint8Array, ArrayBuffer, or Blob");
}

function createBrowserDownloadEnv(): DownloadEnv {
  if (
    typeof document === "undefined" ||
    typeof document.createElement !== "function" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function" ||
    typeof URL.revokeObjectURL !== "function" ||
    typeof setTimeout !== "function"
  ) {
    throw new Error("downloadBlob requires a browser environment with DOM and URL.createObjectURL support");
  }
  const container = document.body ?? document.documentElement;
  if (!container || typeof container.appendChild !== "function") {
    throw new Error("downloadBlob requires a document container to attach the download link");
  }
  return {
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
    createAnchor: () => document.createElement("a"),
    appendAnchor: (anchor) => {
      if (anchor instanceof Node) {
        container.appendChild(anchor);
      }
    },
    schedule: (fn, delayMs) => {
      setTimeout(fn, delayMs);
    },
  };
}

/**
 * Triggers a browser file download for raw bytes or a Blob using a temporary hidden `<a download>`
 * element, deferring DOM removal and `URL.revokeObjectURL` so Safari and Firefox complete the load.
 */
export function downloadBlob(
  bytes: Uint8Array | ArrayBuffer | Blob,
  name: string,
  options?: DownloadBlobOptions,
): void {
  const revokeDelayMs = options?.revokeDelayMs ?? DEFAULT_REVOKE_DELAY_MS;
  if (!Number.isFinite(revokeDelayMs) || revokeDelayMs < 0) {
    throw new RangeError(`revokeDelayMs must be a finite number >= 0, got ${revokeDelayMs}`);
  }

  const blob = toBlob(bytes, options?.mimeType);
  const env = options?.env ?? createBrowserDownloadEnv();
  const filename = sanitizeDownloadName(name);
  const url = env.createObjectURL(blob);

  let anchor: DownloadAnchorLike | undefined;
  let appended = false;
  try {
    anchor = env.createAnchor();
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = "none";
    env.appendAnchor(anchor);
    appended = true;
    anchor.click();
  } catch (err) {
    if (appended && anchor) {
      try {
        anchor.remove();
      } catch {
        // Preserve the original failure.
      }
    }
    try {
      env.revokeObjectURL(url);
    } catch {
      // Preserve the original failure.
    }
    throw err;
  }

  const cleanup = (): void => {
    try {
      anchor.remove();
    } finally {
      env.revokeObjectURL(url);
    }
  };

  try {
    env.schedule(cleanup, revokeDelayMs);
  } catch (err) {
    try {
      cleanup();
    } catch {
      // Preserve the original failure.
    }
    throw err;
  }
}
