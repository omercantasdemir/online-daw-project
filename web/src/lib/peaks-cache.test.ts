import { describe, expect, it } from "vitest";
import { PeaksCache, levelFor } from "./peaks-cache";

function fakeFetch(calls: number[]) {
  return async (media: string, fpp: number) => {
    calls.push(fpp);
    const blocks = Math.ceil(100000 / fpp);
    const peaks: number[] = [];
    for (let b = 0; b < blocks; b++) peaks.push(-b / blocks, b / blocks);
    return { media, frames_per_peak: fpp, from: 0, channels: 1, peaks };
  };
}

describe("peaks cache", () => {
  it("picks levels by zoom", () => {
    expect(levelFor(1)).toBe(6);
    expect(levelFor(1500)).toBe(10);
    expect(levelFor(1e9)).toBe(16);
  });

  it("fetches each level once and falls back to a coarser one while loading", async () => {
    const calls: number[] = [];
    const c = new PeaksCache(fakeFetch(calls));
    expect(c.columns("a", 0, 4096, 10)).toBeNull();
    await c.request("a", 12);
    expect(c.columns("a", 0, 4096, 10)).not.toBeNull();
    // Zoom in: level 8 starts loading, level 12 answers meanwhile.
    const coarse = c.columns("a", 0, 256, 10);
    expect(coarse).not.toBeNull();
    await c.request("a", 8);
    c.columns("a", 0, 256, 10);
    expect(calls.sort((x, y) => x - y)).toEqual([256, 4096]);
  });

  it("evicts least recently used past the budget", async () => {
    const c = new PeaksCache(fakeFetch([]), 2000);
    await c.request("a", 6);
    await c.request("b", 6);
    expect(c.has("a", 6) && c.has("b", 6)).toBe(false);
    expect(c.memoryBytes).toBeLessThanOrEqual(2000 + 100000 / 64 * 8);
  });
});
