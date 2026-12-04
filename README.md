# cf_ai_zeroday_triage

An AI-assisted vulnerability triage agent on Cloudflare. Record what your services depend on, give it a CVE or GHSA ID, and it answers: **are we exposed, how do we know, what could we not check, and what should we do?**

**Live demo:** https://cf-ai-zeroday-triage.azarudeen-allabaksh.workers.dev

## Assignment components

| Requirement | Implementation |
| --- | --- |
| LLM | Llama 3.3 70B (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) on Workers AI |
| Workflow / coordination | Cloudflare Workflows (`src/workflow.ts`) coordinated by a Durable Object agent |
| User input | Chat UI over WebSocket, served by Workers static assets |
| Memory / state | Durable Object SQLite: chat history, component inventory, triage cases |

## How it works

```
Browser (React)
   |  WebSocket: chat + live state
   v
TriageAgent (Durable Object + SQLite) ---- Llama 3.3: chat and tool calls
   |  starts one instance per case
   v
TriageWorkflow
   1. snapshot inventory
   2. fetch advisory from OSV.dev (with retries)
   3. look the CVE up in CISA's list of exploited vulnerabilities
   4. match versions against affected ranges   <- plain code, no LLM
   5. Llama 3.3 drafts a remediation plan
   6. wait up to 7 days for human approval
```

## Design decisions

- **Code decides exposure, the model explains it.** Version matching is deterministic and unit tested.
- **Uncertainty is not "safe".** Unparseable versions, advisories without package data, failed alias lookups and an empty inventory give `inconclusive`.
- **Active attacks come first.** If CISA lists the vulnerability as exploited, the case moves to the top with 24 hours to decide. This includes `inconclusive` cases: assume the worst until someone checks.
- **A CISA outage does not block triage.** The result still appears, and says that active attacks were not checked.
- **The model cannot approve.** Approval is a button that calls the agent directly. It is not an LLM tool.
- **Advisory text is untrusted.** It is labelled as data in prompts, and the plan-drafting call has no tools.
- **Clients cannot write state.** The browser gets a read-only view.
- **Model output is de-duplicated.** Workers AI streams Llama 3.3 in two formats at once and `workers-ai-provider` 4.0.1 reads both, which corrupts tool calls. `src/lib/ai-stream.ts` removes the extra copy.
- **Approval records a decision only.** Nothing is patched or deployed.

## Run it

Needs Node 22+ and a Cloudflare account (Workers AI runs remotely, even in local development). A new account must first register a free `workers.dev` subdomain: open **Workers & Pages** in the Cloudflare dashboard once. Without it, `npm run dev` stops with error 10063.

```sh
npm install
npx wrangler login
npm run dev          # open the URL Vite prints
```

Deploy:

```sh
npm run deploy
```

## Try it

1. Import `examples/sample-sbom.cdx.json` (or type "Add lodash 4.17.20 from npm, used by checkout-api").
2. Type "Triage GHSA-35jh-r3h4-6jhm" or use the **Triage** box. This lodash advisory is fixed in 4.17.21, so the case should show `exposed`.
3. Read the findings, gaps and draft plan, then approve or reject.
4. Ask "What cases are open?" and reload the page: everything is still there.

## Test

```sh
npm test                              # unit tests
npm run build && npm run test:e2e     # local Workers runtime
npm run typecheck
```

The end-to-end test runs the built Worker with real Durable Objects and Workflows locally, but with a **fake model, a fixture advisory and a fixture CISA list**. It does not test Llama 3.3's output quality or the live OSV API.

## Limitations

- **No authentication.** Each browser gets a random workspace ID. Anyone who has it can use that workspace, and anyone with the deployed URL can use your Workers AI quota. Put Cloudflare Access and rate limiting in front before real use.
- Range matching covers npm, PyPI, Go and crates.io. For Maven, only explicitly listed versions can be confirmed as affected; version ranges are reported as `unknown`.
- Presence of an affected version does not prove it is reachable or exploitable.
- Only CycloneDX JSON SBOMs are read (no SPDX). Provenance and build attestations are not modelled.
- CISA's list covers CVE IDs only, and a vulnerability missing from it may still be under attack. The list is read once per case, so a later addition does not make an existing case urgent.
- At most 5 aliases per advisory, 100 findings per case, 1,000 inventory components.

## AI assistance

This project was built with AI assistance. See [PROMPTS.md](PROMPTS.md).
