export const ECOSYSTEMS = ["npm", "PyPI", "Go", "crates.io", "Maven"] as const;
export type Ecosystem = (typeof ECOSYSTEMS)[number];

export type Component = {
  service: string;
  ecosystem: Ecosystem;
  name: string;
  version: string;
};

export type StoredComponent = Component & { id: number };

export type Range = {
  type: string;
  events: { introduced?: string; fixed?: string; last_affected?: string; limit?: string }[];
};

export type AffectedPackage = {
  source: string;
  ecosystem: string;
  name: string;
  ranges: Range[];
  /** Only the listed versions that also appear in the inventory. */
  matchedVersions: string[];
  hasVersionList: boolean;
};

export type Advisory = {
  id: string;
  aliases: string[];
  summary: string;
  details: string;
  /** Records actually retrieved, for provenance. */
  sources: { id: string; url: string; modified?: string }[];
  affected: AffectedPackage[];
  packageCount: number;
  gaps: string[];
};

export type Finding = Component & {
  status: "affected" | "not_affected" | "unknown";
  reason: string;
  fixedIn: string[];
};

export type Exposure = {
  verdict: "exposed" | "no_match" | "inconclusive";
  findings: Finding[];
  gaps: string[];
};

/** An entry in CISA's catalog of known exploited vulnerabilities. */
export type ActiveAttack = { cveId: string; listedOn: string; ransomware: boolean };

export type CaseStatus =
  | "queued"
  | "fetching"
  | "analyzing"
  | "drafting"
  | "awaiting_approval"
  | "approved"
  | "rejected"
  | "closed_no_match"
  | "error";

export type TriageCase = {
  id: string;
  vulnId: string;
  status: CaseStatus;
  createdAt: string;
  updatedAt: string;
  advisory?: Pick<Advisory, "summary" | "aliases" | "sources">;
  exposure?: Exposure;
  attack?: ActiveAttack;
  /** Set only on urgent cases. */
  decideBy?: string;
  plan?: { text: string; generatedBy: string };
  decision?: { approved: boolean; note: string; at: string };
  error?: string;
};

export type AgentState = {
  components: StoredComponent[];
  cases: TriageCase[];
};
