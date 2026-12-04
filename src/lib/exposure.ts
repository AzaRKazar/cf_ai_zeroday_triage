import type { AffectedPackage, Component, Exposure, Finding, Range } from "./types";
import { compareVersions } from "./version";

export function normalizeName(name: string, ecosystem: string): string {
  if (ecosystem === "PyPI") return name.toLowerCase().replace(/[-_.]+/g, "-");
  if (ecosystem === "npm") return name.toLowerCase();
  return name;
}

export function samePackage(c: Component, p: { ecosystem: string; name: string }): boolean {
  // OSV may suffix ecosystems, for example "Maven:https://repo.example".
  const ecosystem = p.ecosystem.split(":")[0];
  return ecosystem === c.ecosystem && normalizeName(p.name, ecosystem) === normalizeName(c.name, c.ecosystem);
}

/** true or false when the range can be evaluated, null when it cannot. */
export function inRange(version: string, range: Range, ecosystem: string): boolean | null {
  if (range.type !== "SEMVER" && range.type !== "ECOSYSTEM") return null;

  const events: { kind: "introduced" | "fixed" | "last_affected"; at: string }[] = [];
  for (const e of range.events) {
    if (e.introduced !== undefined) events.push({ kind: "introduced", at: e.introduced });
    else if (e.fixed !== undefined) events.push({ kind: "fixed", at: e.fixed });
    else if (e.last_affected !== undefined) events.push({ kind: "last_affected", at: e.last_affected });
    else return null;
  }
  if (!events.length) return null;

  let comparable = true;
  const order = (a: string, b: string): number => {
    if (a === b) return 0;
    if (a === "0") return -1;
    if (b === "0") return 1;
    const r = compareVersions(a, b, ecosystem);
    if (r === null) comparable = false;
    return r ?? 0;
  };

  events.sort((a, b) => order(a.at, b.at));
  let affected = false;
  for (const e of events) {
    const r = e.at === "0" ? 1 : order(version, e.at);
    if (e.kind === "introduced" && r >= 0) affected = true;
    if (e.kind === "fixed" && r >= 0) affected = false;
    if (e.kind === "last_affected" && r > 0) affected = false;
  }
  return comparable ? affected : null;
}

function evaluate(c: Component, p: AffectedPackage): Finding {
  const fixedIn = p.ranges.flatMap((r) => r.events.flatMap((e) => (e.fixed && r.type !== "GIT" ? [e.fixed] : [])));
  const base = { ...c, fixedIn };

  if (p.matchedVersions.includes(c.version)) {
    return { ...base, status: "affected", reason: `${c.version} is listed as affected by ${p.source}` };
  }
  const results = p.ranges.map((r) => inRange(c.version, r, c.ecosystem));
  if (results.includes(true)) {
    return { ...base, status: "affected", reason: `${c.version} falls in an affected range in ${p.source}` };
  }
  if (results.includes(null)) {
    return { ...base, status: "unknown", reason: `could not evaluate a version range from ${p.source}` };
  }
  if (results.length || p.hasVersionList) {
    return { ...base, status: "not_affected", reason: `${c.version} is outside what ${p.source} lists` };
  }
  return { ...base, status: "unknown", reason: `${p.source} gives no version information` };
}

const MAX_FINDINGS = 100;
const SEVERITY = { affected: 2, unknown: 1, not_affected: 0 } as const;

export function analyzeExposure(
  inventory: Component[],
  advisory: { affected: AffectedPackage[]; packageCount: number; gaps: string[] }
): Exposure {
  const findings: Finding[] = [];
  for (const c of inventory) {
    const results = advisory.affected.filter((p) => samePackage(c, p)).map((p) => evaluate(c, p));
    if (!results.length) continue;
    const worst = results.reduce((a, b) => (SEVERITY[b.status] > SEVERITY[a.status] ? b : a));
    findings.push({ ...worst, fixedIn: [...new Set(results.flatMap((r) => r.fixedIn))] });
  }

  // Most severe first, so the cap never hides an affected component behind a safe one.
  findings.sort((a, b) => SEVERITY[b.status] - SEVERITY[a.status]);

  const gaps = [...advisory.gaps];
  if (findings.length > MAX_FINDINGS) gaps.push(`Showing ${MAX_FINDINGS} of ${findings.length} matched components.`);
  if (!inventory.length) gaps.push("The inventory is empty, so nothing could be checked.");
  if (!advisory.packageCount) gaps.push("The advisory names no package, so it could not be matched to the inventory.");
  gaps.push("Only components recorded in this inventory were checked. Reachability was not analyzed.");

  const verdict = findings.some((f) => f.status === "affected")
    ? "exposed"
    : findings.some((f) => f.status === "unknown") || !inventory.length || !advisory.packageCount || advisory.gaps.length
      ? "inconclusive"
      : "no_match";

  return { verdict, findings: findings.slice(0, MAX_FINDINGS), gaps };
}
