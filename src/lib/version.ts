/**
 * Conservative version comparison. Returns null when a version cannot be
 * parsed with confidence, so callers report "unknown" instead of guessing.
 */
type Parsed = { release: number[]; pre: (string | number)[] };

const SEMVER = /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const PYPI = /^v?(\d+(?:\.\d+)*)(?:(a|b|rc)(\d+))?$/;
const RANGE_ECOSYSTEMS = new Set(["npm", "PyPI", "Go", "crates.io"]);

function parse(version: string, ecosystem: string): Parsed | null {
  if (ecosystem === "PyPI") {
    const m = PYPI.exec(version);
    if (!m) return null;
    return { release: m[1].split(".").map(Number), pre: m[2] ? [m[2], Number(m[3])] : [] };
  }
  const m = SEMVER.exec(version);
  if (!m) return null;
  const pre = m[2] ? m[2].split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [];
  return { release: m[1].split(".").map(Number), pre };
}

export function compareVersions(a: string, b: string, ecosystem: string): -1 | 0 | 1 | null {
  if (!RANGE_ECOSYSTEMS.has(ecosystem)) return null;
  const x = parse(a, ecosystem);
  const y = parse(b, ecosystem);
  if (!x || !y) return null;

  for (let i = 0; i < Math.max(x.release.length, y.release.length); i++) {
    const d = (x.release[i] ?? 0) - (y.release[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  // A pre-release sorts before its final release.
  if (!x.pre.length || !y.pre.length) {
    if (x.pre.length === y.pre.length) return 0;
    return x.pre.length ? -1 : 1;
  }
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    if (typeof p === "number" && typeof q === "number") return p < q ? -1 : 1;
    if (typeof p === "number") return -1;
    if (typeof q === "number") return 1;
    return p < q ? -1 : 1;
  }
  return 0;
}
