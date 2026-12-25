/** The oldest engine that understands everything this page can put in a project. */
export const MIN_ENGINE = "0.3.0";

/** `a` is an older version than `b` ("0.2.0" < "0.3.0"). Anything that isn't a version isn't. */
export function isOlder(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  if (x.length !== 3 || x.some(Number.isNaN)) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}
