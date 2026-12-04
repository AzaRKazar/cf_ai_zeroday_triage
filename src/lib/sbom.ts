import type { Component, Ecosystem } from "./types";

const PURL_TYPES: Record<string, Ecosystem> = {
  npm: "npm",
  pypi: "PyPI",
  golang: "Go",
  cargo: "crates.io",
  maven: "Maven"
};

export function parsePurl(purl: string, service: string): Component | null {
  const m = /^pkg:([a-z]+)\/([^?#]+)@([^?#@]+)(?:[?#].*)?$/.exec(purl);
  if (!m) return null;
  const ecosystem = PURL_TYPES[m[1]];
  if (!ecosystem) return null;
  try {
    const path = m[2].split("/").map(decodeURIComponent);
    const name = path.join(ecosystem === "Maven" ? ":" : "/");
    return { service, ecosystem, name, version: decodeURIComponent(m[3]) };
  } catch {
    return null;
  }
}

type Bom = {
  bomFormat?: string;
  metadata?: { component?: { name?: string } };
  components?: { purl?: string; components?: Bom["components"] }[];
};

/** Reads a CycloneDX JSON SBOM. Components that cannot be read are counted, not silently dropped. */
export function parseCycloneDx(text: string, fallbackService: string) {
  const bom = JSON.parse(text) as Bom;
  if (bom?.bomFormat !== "CycloneDX") throw new Error("Expected a CycloneDX JSON SBOM");
  const service = (fallbackService || bom.metadata?.component?.name || "unnamed-service").slice(0, 100);

  const components: Component[] = [];
  let skipped = 0;
  const walk = (list: Bom["components"]) => {
    for (const item of list ?? []) {
      const parsed = item.purl ? parsePurl(item.purl, service) : null;
      if (parsed) components.push(parsed);
      else skipped++;
      walk(item.components);
    }
  };
  walk(bom.components);
  return { service, components, skipped };
}
