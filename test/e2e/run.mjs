// Run `npm run build` first. Starts a local Worker and drives it over WebSocket.
import { spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AgentClient } from "agents/client";

const PORT = 8799;
const state = mkdtempSync(path.join(tmpdir(), "triage-e2e-"));
// Run wrangler's script with node directly: spawning `npx` fails on Windows.
const server = spawn(
  process.execPath,
  ["node_modules/wrangler/bin/wrangler.js", "dev", "-c", "test/e2e/wrangler.jsonc", "--port", String(PORT), "--persist-to", state],
  { stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" }
);
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, label) {
  for (let i = 0; i < 150; i++) {
    const value = await check();
    if (value) return value;
    await sleep(200);
  }
  throw new Error(`Timed out: ${label}`);
}

let client;
try {
  await until(() => log.includes("Ready on"), "server start");

  let latest;
  const frames = [];
  client = new AgentClient({
    host: `localhost:${PORT}`,
    agent: "TriageAgent",
    name: crypto.randomUUID(),
    onStateUpdate: (s) => (latest = s)
  });
  client.addEventListener("message", (e) => frames.push(String(e.data)));
  await client.ready;

  const find = (id) => latest?.cases.find((c) => c.id === id);
  const waitFor = (id, status) => until(() => find(id)?.status === status && find(id), `case ${status}`);
  const add = (version) =>
    client.call("addComponent", [{ service: "api", ecosystem: "npm", name: "demo-parser", version }]);

  await add("1.5.0");

  const first = await client.call("startTriage", ["demo-2026-0001"]);
  const waiting = await waitFor(first.caseId, "awaiting_approval");
  assert.equal(waiting.exposure.verdict, "exposed");
  assert.match(waiting.plan.text, /FAKE PLAN/);
  console.log("ok  exposed case pauses for approval");

  const hoursLeft = (Date.parse(waiting.decideBy) - Date.now()) / 3_600_000;
  assert.ok(hoursLeft > 23.9 && hoursLeft <= 24);
  const outage = await client.call("startTriage", ["DEMO-2026-0002"]);
  const unchecked = await waitFor(outage.caseId, "awaiting_approval");
  assert.equal(unchecked.exposure.verdict, "exposed");
  assert.equal(unchecked.decideBy, undefined);
  assert.match(unchecked.exposure.gaps[0], /Active attacks were not checked/);
  console.log("ok  a CISA outage is reported and does not block the result");
  assert.equal(latest.cases[0].id, first.caseId);
  console.log("ok  an attacked vulnerability stays above newer cases");

  await client.call("decide", [first.caseId, true]);
  await waitFor(first.caseId, "approved");
  assert.equal(latest.cases[0].id, outage.caseId);
  await assert.rejects(client.call("decide", [first.caseId, false]));
  console.log("ok  approval is recorded once");

  const second = await client.call("startTriage", ["DEMO-2026-0001"]);
  await waitFor(second.caseId, "awaiting_approval");
  await client.call("decide", [second.caseId, false]);
  await sleep(1500);
  assert.equal(find(second.caseId).status, "rejected");
  console.log("ok  rejection sticks");

  await client.call("removeComponent", [latest.components[0].id]);
  await add("2.1.0");
  const third = await client.call("startTriage", ["DEMO-2026-0001"]);
  await waitFor(third.caseId, "closed_no_match");
  console.log("ok  patched version closes without approval");

  const missing = await client.call("startTriage", ["DEMO-2026-9999"]);
  await waitFor(missing.caseId, "error");
  console.log("ok  unknown advisory ends in error");

  await assert.rejects(client.call("updateCase", [first.caseId, { status: "queued" }]));
  client.setState({ components: [], cases: [] });
  await sleep(500);
  assert.ok(frames.some((f) => f.includes("cf_agent_state_error")));
  console.log("ok  clients cannot write state or call workflow methods");

  client.send(
    JSON.stringify({
      type: "cf_agent_use_chat_request",
      id: "chat-1",
      init: {
        method: "POST",
        body: JSON.stringify({ messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "hello" }] }] })
      }
    })
  );
  await until(() => frames.some((f) => f.includes("FAKE REPLY")), "chat reply");
  await sleep(500);
  assert.equal(frames.filter((f) => f.includes("text-delta") && f.includes("FAKE REPLY")).length, 1);
  console.log("ok  chat streams a reply, once");
} catch (error) {
  console.error(log.slice(-4000));
  console.error(error);
  process.exitCode = 1;
} finally {
  client?.close();
  // Stop the whole process tree, including the workerd child.
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(server.pid), "/T", "/F"]);
  else process.kill(-server.pid);
  await sleep(500);
  rmSync(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
