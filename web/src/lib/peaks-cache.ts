// Waveform peaks per media file at power-of-two levels of detail, fetched once each, with a
// memory budget. While a fine level loads, coarser data already in hand is used.

import type { Peaks } from "@/engine/protocol";

export const MIN_LEVEL = 6; // 64 frames per peak
export const MAX_LEVEL = 16; // 65536 frames per peak

type Fetch = (media: string, framesPerPeak: number) => Promise<Peaks>;

interface Entry {
  data: Float32Array; // [min, max] of channel 0 per block (other channels folded in)
  used: number;
}

/** The level whose blocks are just finer than one pixel. */
export function levelFor(framesPerPixel: number): number {
  const l = Math.floor(Math.log2(Math.max(1, framesPerPixel)));
  return Math.min(MAX_LEVEL, Math.max(MIN_LEVEL, l));
}

export class PeaksCache {
  private entries = new Map<string, Entry>();
  private loading = new Map<string, Promise<void>>();
  private clock = 0;
  private bytes = 0;

  constructor(private fetch: Fetch, private budgetBytes = 64 * 1024 * 1024, private onLoad: () => void = () => {}) {}

  private key(media: string, level: number) {
    return `${media}@${level}`;
  }

  has(media: string, level: number) {
    return this.entries.has(this.key(media, level));
  }

  /** Starts loading a level (once). */
  request(media: string, level: number): Promise<void> {
    const k = this.key(media, level);
    if (this.entries.has(k)) return Promise.resolve();
    const running = this.loading.get(k);
    if (running) return running;
    const p = this.fetch(media, 1 << level)
      .then((r) => {
        const ch = Math.max(1, r.channels);
        const blocks = Math.floor(r.peaks.length / (2 * ch));
        const data = new Float32Array(blocks * 2);
        for (let b = 0; b < blocks; b++) {
          let mn = Infinity;
          let mx = -Infinity;
          for (let c = 0; c < ch; c++) {
            mn = Math.min(mn, r.peaks[(b * ch + c) * 2]);
            mx = Math.max(mx, r.peaks[(b * ch + c) * 2 + 1]);
          }
          data[b * 2] = mn;
          data[b * 2 + 1] = mx;
        }
        this.entries.set(k, { data, used: ++this.clock });
        this.bytes += data.byteLength;
        this.evict();
        this.onLoad();
      })
      .catch(() => {})
      .finally(() => this.loading.delete(k));
    this.loading.set(k, p);
    return p;
  }

  private evict() {
    while (this.bytes > this.budgetBytes && this.entries.size > 1) {
      let oldest: string | null = null;
      let t = Infinity;
      for (const [k, e] of this.entries) {
        if (e.used < t) {
          t = e.used;
          oldest = k;
        }
      }
      if (!oldest) break;
      this.bytes -= this.entries.get(oldest)!.data.byteLength;
      this.entries.delete(oldest);
    }
  }

  /**
   * Min/max per pixel column for media frames [from, from + columns × framesPerPixel), using the
   * wanted level or the nearest level already loaded (coarser first). Starts loading the wanted
   * level if it's missing. Returns null if nothing is loaded yet.
   */
  columns(media: string, from: number, framesPerPixel: number, columns: number): Float32Array | null {
    const want = levelFor(framesPerPixel);
    this.request(media, want);
    let level = -1;
    for (let l = want; l <= MAX_LEVEL && level < 0; l++) if (this.has(media, l)) level = l;
    for (let l = want - 1; l >= MIN_LEVEL && level < 0; l--) if (this.has(media, l)) level = l;
    if (level < 0) return null;
    const e = this.entries.get(this.key(media, level))!;
    e.used = ++this.clock;
    const fpp = 1 << level;
    const out = new Float32Array(columns * 2);
    const blocks = e.data.length / 2;
    for (let x = 0; x < columns; x++) {
      const a = Math.floor((from + x * framesPerPixel) / fpp);
      const b = Math.max(a + 1, Math.floor((from + (x + 1) * framesPerPixel) / fpp));
      let mn = 0;
      let mx = 0;
      let any = false;
      for (let i = Math.max(0, a); i < Math.min(blocks, b); i++) {
        const lo = e.data[i * 2];
        const hi = e.data[i * 2 + 1];
        if (!any) {
          mn = lo;
          mx = hi;
          any = true;
        } else {
          mn = Math.min(mn, lo);
          mx = Math.max(mx, hi);
        }
      }
      out[x * 2] = mn;
      out[x * 2 + 1] = mx;
    }
    return out;
  }

  get memoryBytes() {
    return this.bytes;
  }
}
