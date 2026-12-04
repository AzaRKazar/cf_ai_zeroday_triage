import { AIChatAgent } from "@cloudflare/ai-chat";
import { callable, routeAgentRequest } from "agents";
import type { Connection } from "agents";
import { convertToModelMessages, pruneMessages, stepCountIs, streamText, tool } from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { z } from "zod";
import { dedupedAI } from "./lib/ai-stream";
import { normalizeVulnId } from "./lib/osv";
import { CHAT_SYSTEM, MODEL } from "./lib/prompts";
import { parseCycloneDx } from "./lib/sbom";
import { ECOSYSTEMS } from "./lib/types";
import type { AgentState, Component, StoredComponent, TriageCase } from "./lib/types";

export { TriageWorkflow } from "./workflow";

const MAX_COMPONENTS = 1000;
const MAX_SBOM_BYTES = 800_000;
const FINISHED = new Set(["approved", "rejected", "closed_no_match", "error"]);

const componentSchema = z.object({
  service: z.string().trim().min(1).max(100).describe("Service or application that uses the package"),
  ecosystem: z.enum(ECOSYSTEMS),
  name: z.string().trim().min(1).max(200).describe("Package name; for Maven use group:artifact"),
  version: z.string().trim().min(1).max(100).describe("Exact installed version")
});

/**
 * One instance per workspace. Chat history, inventory and cases live in this
 * Durable Object's SQLite database. `state` is a read-only view for the UI.
 */
export class TriageAgent extends AIChatAgent<Env, AgentState> {
  initialState: AgentState = { components: [], cases: [] };
  maxPersistedMessages = 100;

  onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS components (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service TEXT NOT NULL, ecosystem TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
      UNIQUE (service, ecosystem, name, version))`;
    this.sql`CREATE TABLE IF NOT EXISTS cases (
      id TEXT PRIMARY KEY, created_at TEXT NOT NULL, data TEXT NOT NULL)`;
  }

  /** Clients may read state but never write it. */
  validateStateChange(_next: AgentState, source: Connection | "server") {
    if (source !== "server") throw new Error("State is read-only for clients");
  }

  // Inventory

  listComponents(): StoredComponent[] {
    return this.sql<StoredComponent>`SELECT * FROM components ORDER BY service, name, version`;
  }

  private insertComponents(components: Component[]) {
    let count = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM components`[0].n;
    let added = 0;
    let overLimit = 0;
    for (const c of components) {
      if (count >= MAX_COMPONENTS) {
        overLimit++;
        continue;
      }
      const rows = this.sql`INSERT OR IGNORE INTO components (service, ecosystem, name, version)
        VALUES (${c.service}, ${c.ecosystem}, ${c.name}, ${c.version}) RETURNING id`;
      added += rows.length;
      count += rows.length;
    }
    this.publish();
    return { added, overLimit };
  }

  @callable()
  addComponent(input: Component) {
    return this.insertComponents([componentSchema.parse(input)]);
  }

  @callable()
  removeComponent(id: number) {
    this.sql`DELETE FROM components WHERE id = ${id}`;
    this.publish();
  }

  @callable()
  importSbom(text: string, service = "") {
    if (new TextEncoder().encode(text).length > MAX_SBOM_BYTES) throw new Error("SBOM is larger than 800 KB");
    const parsed = parseCycloneDx(text, service.trim());
    const valid = parsed.components.filter((c) => componentSchema.safeParse(c).success);
    const result = this.insertComponents(valid);
    return {
      ...result,
      service: parsed.service,
      skipped: parsed.skipped + parsed.components.length - valid.length
    };
  }

  // Cases

  private getCase(id: string): TriageCase | undefined {
    const row = this.sql<{ data: string }>`SELECT data FROM cases WHERE id = ${id}`[0];
    return row && JSON.parse(row.data);
  }

  /** Urgent cases that still need a decision come first, soonest deadline on top. Then newest first. */
  private listCases(): TriageCase[] {
    return this.sql<{ data: string }>`
      SELECT data, CASE
        WHEN data ->> 'status' NOT IN ('approved', 'rejected', 'closed_no_match', 'error') THEN data ->> 'decideBy'
      END AS deadline
      FROM cases ORDER BY deadline IS NULL, deadline, created_at DESC LIMIT 20`.map((r) => JSON.parse(r.data));
  }

  /** Called by the Workflow over RPC. Not callable from the browser. */
  updateCase(id: string, patch: Partial<TriageCase>) {
    const current = this.getCase(id);
    if (!current || FINISHED.has(current.status)) return;
    const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
    this.sql`UPDATE cases SET data = ${JSON.stringify(next)} WHERE id = ${id}`;
    this.publish();
  }

  @callable()
  async startTriage(input: string) {
    const vulnId = normalizeVulnId(input);
    if (!vulnId) throw new Error("That does not look like an advisory ID (for example CVE-2021-44228)");

    const open = this.listCases().find((c) => c.vulnId === vulnId && !FINISHED.has(c.status));
    if (open) return { caseId: open.id, vulnId, alreadyOpen: true };

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const record: TriageCase = { id, vulnId, status: "queued", createdAt: now, updatedAt: now };
    this.sql`INSERT INTO cases (id, created_at, data) VALUES (${id}, ${now}, ${JSON.stringify(record)})`;
    this.publish();
    try {
      await this.runWorkflow("TRIAGE_WORKFLOW", { caseId: id, vulnId }, { id });
    } catch (error) {
      this.updateCase(id, { status: "error", error: String(error) });
      throw error;
    }
    return { caseId: id, vulnId, alreadyOpen: false };
  }

  /**
   * The human approval gate. Deliberately not exposed as an LLM tool, so
   * neither the model nor text in an advisory can approve a plan.
   */
  @callable()
  async decide(caseId: string, approved: boolean, note = "") {
    const current = this.getCase(caseId);
    if (current?.status !== "awaiting_approval") throw new Error("This case is not awaiting approval");
    const approve = approved === true;
    const reason = String(note).slice(0, 500);
    // Record the decision before signalling the Workflow: its callbacks (and a
    // second click) can arrive while we await, and must see a finished case.
    this.updateCase(caseId, {
      status: approve ? "approved" : "rejected",
      decision: { approved: approve, note: reason, at: new Date().toISOString() }
    });
    try {
      if (approve) await this.approveWorkflow(caseId, { reason });
      else await this.rejectWorkflow(caseId, { reason });
    } catch (error) {
      this.sql`UPDATE cases SET data = ${JSON.stringify(current)} WHERE id = ${caseId}`;
      this.publish();
      throw error;
    }
  }

  async onWorkflowError(_workflow: string, workflowId: string, error: string) {
    this.updateCase(workflowId, { status: "error", error: error.replace(/^[A-Za-z]*Error: /, "").slice(0, 500) });
  }

  private publish() {
    this.setState({ components: this.listComponents(), cases: this.listCases() });
  }

  // Chat

  async onChatMessage(_onFinish: unknown, options?: { abortSignal?: AbortSignal }) {
    const workersai = createWorkersAI({ binding: dedupedAI(this.env.AI) });
    const result = streamText({
      model: workersai(MODEL),
      system: CHAT_SYSTEM,
      // Llama 3.3 on Workers AI has a 24k-token context window.
      messages: pruneMessages({
        messages: await convertToModelMessages(this.messages.slice(-16)),
        toolCalls: "before-last-2-messages"
      }),
      tools: this.tools(),
      stopWhen: stepCountIs(4),
      temperature: 0.2,
      maxOutputTokens: 800,
      abortSignal: options?.abortSignal
    });
    return result.toUIMessageStreamResponse();
  }

  private tools() {
    return {
      add_component: tool({
        description: "Record that a service uses a package at an exact version",
        inputSchema: componentSchema,
        execute: async (input) => this.addComponent(input)
      }),
      list_inventory: tool({
        description: "List recorded components",
        inputSchema: z.object({}),
        execute: async () => {
          const all = this.listComponents();
          return { total: all.length, components: all.slice(0, 50) };
        }
      }),
      start_triage: tool({
        description: "Open a triage case for an advisory ID the user gave. Runs in the background.",
        inputSchema: z.object({ vulnId: z.string() }),
        execute: async ({ vulnId }) => {
          try {
            return await this.startTriage(vulnId);
          } catch (error) {
            return { error: error instanceof Error ? error.message : String(error) };
          }
        }
      }),
      list_cases: tool({
        description: "List recent triage cases, most urgent first, with status, verdict, active attacks and deadline",
        inputSchema: z.object({}),
        execute: async () =>
          this.listCases().map((c) => ({
            vulnId: c.vulnId,
            status: c.status,
            verdict: c.exposure?.verdict,
            activelyAttacked: Boolean(c.attack),
            decideBy: c.decideBy,
            createdAt: c.createdAt
          }))
      }),
      get_case: tool({
        description: "Get the findings, gaps and plan of the latest case for an advisory ID",
        inputSchema: z.object({ vulnId: z.string() }),
        execute: async ({ vulnId }) => {
          const found = this.listCases().find((c) => c.vulnId === normalizeVulnId(vulnId));
          if (!found) return { error: "No case for that ID" };
          return {
            vulnId: found.vulnId,
            status: found.status,
            error: found.error,
            verdict: found.exposure?.verdict,
            activeAttack: found.attack,
            decideBy: found.decideBy,
            findings: found.exposure?.findings.slice(0, 20),
            coverageGaps: found.exposure?.gaps,
            plan: found.plan?.text.slice(0, 3000),
            untrustedAdvisorySummary: found.advisory?.summary
          };
        }
      })
    };
  }
}

export default {
  async fetch(request, env) {
    return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
  }
} satisfies ExportedHandler<Env>;
