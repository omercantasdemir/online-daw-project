import { expect, it } from "vitest";
import { isOlder } from "./version";

it("compares engine versions", () => {
  expect(isOlder("0.2.0", "0.3.0")).toBe(true);
  expect(isOlder("0.3.0", "0.3.0")).toBe(false);
  expect(isOlder("0.10.1", "0.3.0")).toBe(false);
  expect(isOlder("mock", "0.3.0")).toBe(false);
});
