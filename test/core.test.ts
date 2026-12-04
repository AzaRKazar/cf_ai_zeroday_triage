import { afterEach, describe, expect, it, vi } from "vitest";
import { dedupeEvent, dedupeStream } from "../src/lib/ai-stream";
import { decisionDeadline, findActiveAttack } from "../src/lib/attacks";
import { analyzeExposure, inRange } from "../src/lib/exposure";
import { normalizeVulnId } from "../src/lib/osv";
import { parseCycloneDx, parsePurl } from "../src/lib/sbom";
import type { AffectedPackage, Component } from "../src/lib/types";
import { compareVersions } from "../src/lib/version";

const range = { type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.17.21" }] };
const lodash = (version: string): Component => ({ service: "api", ecosystem: "npm", name: "lodash", version });
const pkg: AffectedPackage = {
  source: "TEST-1",
  ecosystem: "npm",
  name: "lodash",
  ranges: [range],
  matchedVersions: [],
  hasVersionList: false
};
const advisory = { affected: [pkg], packageCount: 1, gaps: [] };

describe("compareVersions", () => {
  it("compares numerically and orders pre-releases first", () => {
    expect(compareVersions("1.10.0", "1.9.0", "npm")).toBe(1);
    expect(compareVersions("2.0.0-rc.1", "2.0.0", "npm")).toBe(-1);
    expect(compareVersions("1.0", "1.0.0", "PyPI")).toBe(0);
  });
  it("refuses to guess", () => {
    expect(compareVersions("1.0.post1", "1.0", "PyPI")).toBeNull();
    expect(compareVersions("1.0", "2.0", "Maven")).toBeNull();
  });
});

describe("inRange", () => {
  it("applies introduced, fixed and last_affected", () => {
    expect(inRange("4.17.20", range, "npm")).toBe(true);
    expect(inRange("4.17.21", range, "npm")).toBe(false);
    const last = { type: "ECOSYSTEM", events: [{ introduced: "1.0.0" }, { last_affected: "1.2.0" }] };
    expect(inRange("1.2.0", last, "npm")).toBe(true);
    expect(inRange("1.2.1", last, "npm")).toBe(false);
  });
  it("cannot evaluate git ranges", () => {
    expect(inRange("1.0.0", { type: "GIT", events: [{ introduced: "0" }] }, "npm")).toBeNull();
  });
});

describe("analyzeExposure", () => {
  it("reports exposed, no_match and inconclusive", () => {
    expect(analyzeExposure([lodash("4.17.20")], advisory).verdict).toBe("exposed");
    expect(analyzeExposure([lodash("4.17.21")], advisory).verdict).toBe("no_match");
    expect(analyzeExposure([lodash("weird")], advisory).verdict).toBe("inconclusive");
  });
  it("never clears an inventory it could not check", () => {
    expect(analyzeExposure([], advisory).verdict).toBe("inconclusive");
    expect(analyzeExposure([lodash("1.0.0")], { affected: [], packageCount: 0, gaps: [] }).verdict).toBe("inconclusive");
    expect(analyzeExposure([lodash("4.17.21")], { ...advisory, gaps: ["alias failed"] }).verdict).toBe("inconclusive");
  });
});

describe("active attacks", () => {
  afterEach(() => vi.unstubAllGlobals());
  const respond = (body: unknown, status = 200) => vi.stubGlobal("fetch", async () => Response.json(body, { status }));
  const entry = { cveID: "CVE-0000-0001", dateAdded: "2026-01-02", knownRansomwareCampaignUse: "Known" };
  const attack = { cveId: "CVE-0000-0001", listedOn: "2026-01-02", ransomware: true };

  it("finds an advisory under any of its CVE IDs", async () => {
    respond({ vulnerabilities: [entry] });
    expect(await findActiveAttack(["CVE-0000-0009", "CVE-0000-0001"])).toEqual(attack);
    expect(await findActiveAttack(["CVE-0000-0009"])).toBeNull();
  });
  it("fails instead of reporting no attack when the catalog is unusable", async () => {
    respond({}, 503);
    await expect(findActiveAttack(["CVE-0000-0001"])).rejects.toThrow("503");
    respond({ vulnerabilities: [] });
    await expect(findActiveAttack(["CVE-0000-0001"])).rejects.toThrow("empty");
  });
  it("gives 24 hours to decide unless the inventory is clear", () => {
    const now = Date.parse("2026-01-02T00:00:00Z");
    expect(decisionDeadline("exposed", attack, now)).toBe("2026-01-03T00:00:00.000Z");
    expect(decisionDeadline("inconclusive", attack, now)).toBe("2026-01-03T00:00:00.000Z");
    expect(decisionDeadline("no_match", attack, now)).toBeUndefined();
    expect(decisionDeadline("exposed", null, now)).toBeUndefined();
  });
});

describe("model stream", () => {
  const both = (text: string) =>
    `data: ${JSON.stringify({ response: text, choices: [{ delta: { content: text } }] })}`;
  it("keeps one copy when Workers AI sends two formats", () => {
    expect(JSON.parse(dedupeEvent(both("hi")).slice(5))).toEqual({ choices: [{ delta: { content: "hi" } }] });
    expect(dedupeEvent('data: {"response":"hi"}')).toBe('data: {"response":"hi"}');
    expect(dedupeEvent("data: [DONE]")).toBe("data: [DONE]");
  });
  it("handles events and characters split across network chunks", async () => {
    const bytes = new TextEncoder().encode(`${both("é")}\n\ndata: [DONE]\n\n`);
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        for (const b of bytes) c.enqueue(Uint8Array.of(b));
        c.close();
      }
    });
    const text = await new Response(dedupeStream(source)).text();
    expect(text).toBe('data: {"choices":[{"delta":{"content":"é"}}]}\n\ndata: [DONE]\n\n');
  });
});

describe("input parsing", () => {
  it("canonicalizes IDs and rejects path tricks", () => {
    expect(normalizeVulnId(" cve-2021-44228 ")).toBe("CVE-2021-44228");
    expect(normalizeVulnId("ghsa-35JH-r3h4-6jhm")).toBe("GHSA-35jh-r3h4-6jhm");
    expect(normalizeVulnId("../etc/passwd")).toBeNull();
  });
  it("reads package URLs and counts what it skips", () => {
    expect(parsePurl("pkg:npm/%40scope/a@1.0.0", "s")?.name).toBe("@scope/a");
    expect(parsePurl("pkg:maven/org.apache/log4j@2.14.1?type=jar", "s")?.name).toBe("org.apache:log4j");
    const bom = { bomFormat: "CycloneDX", components: [{ purl: "pkg:pypi/requests@2.0.0" }, { name: "x" }] };
    const result = parseCycloneDx(JSON.stringify(bom), "svc");
    expect(result.components).toHaveLength(1);
    expect(result.skipped).toBe(1);
  });
});
