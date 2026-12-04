import type { ActiveAttack, Exposure } from "./types";

/** CISA's catalog of vulnerabilities that attackers are known to be using. It lists CVE IDs only. */
const CATALOG = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";
const HOURS_TO_DECIDE = 24;

type Catalog = {
  vulnerabilities?: { cveID: string; dateAdded: string; knownRansomwareCampaignUse?: string }[];
};

/** Returns the catalog entry for any of the IDs, or null. Throws when the catalog cannot be read. */
export async function findActiveAttack(cveIds: string[]): Promise<ActiveAttack | null> {
  const response = await fetch(CATALOG, {
    signal: AbortSignal.timeout(10_000),
    cf: { cacheEverything: true, cacheTtl: 3600 }
  });
  if (!response.ok) throw new Error(`CISA returned HTTP ${response.status}`);
  const { vulnerabilities } = await response.json<Catalog>();
  // An empty or reshaped catalog must not read as "not attacked".
  if (!vulnerabilities?.length) throw new Error("CISA returned an empty catalog");

  const entry = vulnerabilities.find((v) => cveIds.includes(v.cveID));
  if (!entry) return null;
  return {
    cveId: entry.cveID,
    listedOn: entry.dateAdded,
    ransomware: entry.knownRansomwareCampaignUse === "Known"
  };
}

/**
 * When a person must decide by, or undefined when the case is not urgent.
 * Attacked vulnerabilities are urgent unless the inventory is clear of them, so "inconclusive" counts as urgent.
 */
export function decisionDeadline(
  verdict: Exposure["verdict"],
  attack: ActiveAttack | null,
  now: number
): string | undefined {
  if (!attack || verdict === "no_match") return undefined;
  return new Date(now + HOURS_TO_DECIDE * 3_600_000).toISOString();
}
