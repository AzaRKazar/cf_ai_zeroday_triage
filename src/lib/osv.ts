import { samePackage } from "./exposure";
import type { Advisory, AffectedPackage, Component, Range } from "./types";

const API = "https://api.osv.dev/v1/vulns/";
const MAX_ALIASES = 5;

type OsvRecord = {
  id: string;
  modified?: string;
  summary?: string;
  details?: string;
  aliases?: string[];
  withdrawn?: string;
  affected?: {
    package?: { ecosystem: string; name: string };
    ranges?: Range[];
    versions?: string[];
  }[];
};

/** Validates and canonicalizes an advisory ID such as CVE-2021-44228 or GHSA-xxxx-xxxx-xxxx. */
export function normalizeVulnId(input: string): string | null {
  const id = input.trim();
  if (id.length > 64 || !/^[A-Za-z]+-[A-Za-z0-9][A-Za-z0-9-]*$/.test(id)) return null;
  const dash = id.indexOf("-");
  const prefix = id.slice(0, dash).toUpperCase();
  const rest = id.slice(dash + 1);
  return `${prefix}-${prefix === "GHSA" ? rest.toLowerCase() : rest.toUpperCase()}`;
}

export class AdvisoryNotFound extends Error {}

async function fetchRecord(id: string): Promise<OsvRecord> {
  const response = await fetch(API + encodeURIComponent(id), { signal: AbortSignal.timeout(15_000) });
  if (response.status === 404) throw new AdvisoryNotFound(`OSV has no record for ${id}`);
  if (!response.ok) throw new Error(`OSV returned HTTP ${response.status} for ${id}`);
  return response.json();
}

/**
 * Fetches an advisory and its aliases, keeping only package data relevant to
 * the inventory so the Workflow step result stays small.
 */
export async function fetchAdvisory(vulnId: string, inventory: Component[]): Promise<Advisory> {
  const primary = await fetchRecord(vulnId);
  const records = [primary];
  const gaps: string[] = [];

  const aliases = primary.aliases ?? [];
  if (aliases.length > MAX_ALIASES) gaps.push(`Only ${MAX_ALIASES} of ${aliases.length} aliases were retrieved.`);
  for (const alias of aliases.slice(0, MAX_ALIASES)) {
    try {
      records.push(await fetchRecord(alias));
    } catch (error) {
      // A missing alias is normal in OSV. Any other failure is a coverage gap.
      if (!(error instanceof AdvisoryNotFound)) gaps.push(`Alias ${alias} could not be retrieved.`);
    }
  }

  const affected: AffectedPackage[] = [];
  const packages = new Set<string>();
  for (const record of records) {
    if (record.withdrawn) {
      gaps.push(`${record.id} has been withdrawn and was not used for matching.`);
      continue;
    }
    for (const a of record.affected ?? []) {
      const pkg = a.package;
      if (!pkg) continue;
      packages.add(`${pkg.ecosystem}/${pkg.name}`);
      const matches = inventory.filter((c) => samePackage(c, pkg));
      if (!matches.length) continue;
      affected.push({
        source: record.id,
        ecosystem: pkg.ecosystem,
        name: pkg.name,
        ranges: a.ranges ?? [],
        matchedVersions: [...new Set(matches.map((c) => c.version).filter((v) => a.versions?.includes(v)))],
        hasVersionList: Boolean(a.versions?.length)
      });
    }
  }

  const described = records.find((r) => r.details) ?? primary;
  return {
    id: primary.id,
    aliases,
    summary: (records.find((r) => r.summary)?.summary ?? "").slice(0, 300),
    details: (described.details ?? "").slice(0, 4000),
    sources: records.map((r) => ({ id: r.id, url: `https://osv.dev/vulnerability/${r.id}`, modified: r.modified })),
    affected,
    packageCount: packages.size,
    gaps
  };
}
