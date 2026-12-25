import { expect, it } from "vitest";
import { TRACK_COLORS, shade, trackColor } from "./draw";

it("a track keeps its colour when tracks are moved", () => {
  const before = [{ id: 1 }, { id: 4 }, { id: 9 }];
  const after = [{ id: 9 }, { id: 1 }, { id: 4 }];
  for (const { id } of before) expect(trackColor(after, id)).toBe(trackColor(before, id));
  expect(new Set(before.map((t) => trackColor(before, t.id))).size).toBe(3);
  expect(TRACK_COLORS).toContain(trackColor(before, 9));
});

it("shades towards white and black", () => {
  expect(shade("#204060", 1)).toBe("rgb(255,255,255)");
  expect(shade("#204060", -0.5)).toBe("rgb(16,32,48)");
});
