/**
 * Offline test entry: the real production bundle, with a fixture advisory in
 * place of OSV and a fake model in place of Workers AI. Not deployed.
 */
// @ts-expect-error built output has no type declarations
import * as app from "../../dist/cf_ai_zeroday_triage/index.js";

const FIXTURE = {
  id: "DEMO-2026-0001",
  summary: "Fixture advisory for the offline test (not a real vulnerability)",
  affected: [
    {
      package: { ecosystem: "npm", name: "demo-parser" },
      ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "2.0.0" }] }]
    }
  ]
};

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!url.startsWith("https://api.osv.dev/")) return realFetch(input, init);
  return url.endsWith(FIXTURE.id) ? Response.json(FIXTURE) : new Response("", { status: 404 });
};

// A plain in-process object, so arguments such as AbortSignal pass through as they do with the real binding.
const AI = {
  async run(_model: string, inputs: { stream?: boolean }) {
    if (!inputs.stream) return { response: "FAKE PLAN: upgrade demo-parser to 2.0.0." };
    // Like the real model, send the same text in both stream formats.
    const event = { response: "FAKE REPLY", choices: [{ delta: { content: "FAKE REPLY" } }] };
    const body = `data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`;
    return new Response(body).body;
  }
};

export class TriageAgent extends app.TriageAgent {
  constructor(ctx: DurableObjectState, env: object) {
    super(ctx, { ...env, AI });
  }
}

export class TriageWorkflow extends app.TriageWorkflow {
  constructor(ctx: ExecutionContext, env: object) {
    super(ctx, { ...env, AI });
  }
  // AgentWorkflow sets up this.agent by wrapping the concrete class's own run().
  async run(event: unknown, step: unknown) {
    return super.run(event, step);
  }
}

export default app.default;
