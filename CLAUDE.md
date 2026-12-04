# cf_ai_zeroday_triage

Optional assignment for Cloudflare's Zero Day Engineer application. It must have an LLM, workflow/coordination, chat or voice input, and memory/state, and be submitted as a GitHub repo URL with prompt history.

## Rules
- Append every user prompt, verbatim, to PROMPTS.md under "Development prompts".
- Exposure is decided by code (src/lib/exposure.ts), never by the model.
- Plan approval must never become an LLM tool.
- Uncertain results are `inconclusive`, never safe.

## Commands
`npm run dev`, `npm run typecheck`, `npm test`, `npm run build && npm run test:e2e`, `npm run deploy`

## Status (2026-12-04)
- Passing: typecheck, build, 13 unit tests, 9 offline end-to-end checks (fake model, fixture advisory), on Windows too.
- Checked by hand: live OSV lookups for lodash (GHSA and CVE IDs) and Log4Shell.
- Checked by hand with real Llama 3.3: chat tool calls, plan drafting, approval, and state after a reload.
- `src/lib/ai-stream.ts` works around doubled stream output in workers-ai-provider 4.0.1. Remove it once the library is fixed.
- Deployed to Cloudflare Workers with `npm run deploy`. Redeploy after changing the app.
