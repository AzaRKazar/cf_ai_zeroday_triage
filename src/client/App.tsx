import { useAgentChat } from "@cloudflare/ai-chat/react";
import { useAgent } from "agents/react";
import { useState } from "react";
import type { FormEvent } from "react";
import type { TriageAgent } from "../server";
import { ECOSYSTEMS } from "../lib/types";
import type { AgentState, CaseStatus, Ecosystem, TriageCase } from "../lib/types";

/** A random, unguessable workspace name kept in this browser. This is not authentication. */
function workspaceId(): string {
  try {
    const saved = localStorage.getItem("workspace");
    if (saved) return saved;
    const created = crypto.randomUUID();
    localStorage.setItem("workspace", created);
    return created;
  } catch {
    return crypto.randomUUID();
  }
}

const WORKSPACE = workspaceId();

const SUGGESTIONS = [
  "Add lodash 4.17.20 from npm, used by checkout-api",
  "Triage GHSA-35jh-r3h4-6jhm",
  "What cases are open?"
];

export function App() {
  const [state, setState] = useState<AgentState>({ components: [], cases: [] });
  const [notice, setNotice] = useState("");
  const agent = useAgent<TriageAgent, AgentState>({
    agent: "TriageAgent",
    name: WORKSPACE,
    onStateUpdate: setState
  });
  const { messages, sendMessage, status, error, clearHistory } = useAgentChat({ agent });
  const busy = status === "submitted" || status === "streaming";

  async function run(action: () => Promise<string | void>) {
    setNotice("");
    try {
      setNotice((await action()) || "");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    }
  }

  function send(text: string) {
    if (text.trim() && !busy) sendMessage({ text: text.trim() });
  }

  function submitChat(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const text = String(new FormData(form).get("message"));
    if (busy) return;
    send(text);
    form.reset();
  }

  function submitComponent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    run(async () => {
      await agent.stub.addComponent({
        service: String(data.get("service")),
        ecosystem: String(data.get("ecosystem")) as Ecosystem,
        name: String(data.get("name")),
        version: String(data.get("version"))
      });
      form.reset();
    });
  }

  function submitTriage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const id = String(new FormData(form).get("vulnId"));
    run(async () => {
      const result = await agent.stub.startTriage(id);
      // Keep anything typed while the request was running.
      if (new FormData(form).get("vulnId") === id) form.reset();
      return result.alreadyOpen ? `${result.vulnId} already has an open case.` : "";
    });
  }

  function uploadSbom(file: File) {
    run(async () => {
      if (file.size > 800_000) throw new Error("SBOM is larger than 800 KB");
      const r = await agent.stub.importSbom(await file.text());
      return `Imported ${r.added} new components for ${r.service}. Skipped ${r.skipped} unreadable, ${r.overLimit} over the limit.`;
    });
  }

  return (
    <main>
      <header>
        <p>Zero-Day Triage Agent</p>
        <h1>Are we exposed?</h1>
        <p className="muted">
          List what your services run, then give it a CVE. Code decides the verdict, Llama 3.3 drafts the fix, and a
          person approves it.
        </p>
      </header>

      <div role="status" className="status">
        {notice && (
          <div className="toast">
            {notice}
            <button type="button" onClick={() => setNotice("")}>
              Close
            </button>
          </div>
        )}
      </div>

      <section className="panel chat">
        <div className="title">
          <h2>Ask</h2>
          {messages.length > 0 && (
            <button type="button" className="secondary" onClick={() => clearHistory()}>
              Clear
            </button>
          )}
        </div>
        <div className="scroller">
          <div className="messages" aria-live="polite">
            {!messages.length && (
              <div className="suggestions">
                {SUGGESTIONS.map((s) => (
                  <button type="button" className="secondary" key={s} onClick={() => send(s)}>
                    {s}
                  </button>
                ))}
              </div>
            )}
            {messages.map((m) => (
              <div key={m.id} className={`message ${m.role}`}>
                {m.parts.map((part, i) =>
                  part.type === "text" ? (
                    <p key={i}>{part.text}</p>
                  ) : part.type.startsWith("tool-") ? (
                    <small key={i}>
                      {TOOL_LABELS[part.type.slice(5)] ?? part.type.slice(5)}
                      {"state" in part && part.state === "output-error" && " failed"}
                    </small>
                  ) : null
                )}
              </div>
            ))}
            {busy && <p className="working">Working…</p>}
            {error && <p>Chat failed: {error.message}</p>}
          </div>
        </div>
        <form onSubmit={submitChat} className="composer">
          <input
            name="message"
            aria-label="Message"
            placeholder="Ask about a vulnerability"
            autoComplete="off"
            required
            maxLength={2000}
          />
          <button className="icon" disabled={busy} aria-label="Send">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
              <path d="M9 15V3M4 8l5-5 5 5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </form>
      </section>

      <div className="column">
        <section className="panel">
          <h2>Check an advisory</h2>
          <form onSubmit={submitTriage} className="row">
            <input name="vulnId" aria-label="CVE or GHSA ID" placeholder="CVE or GHSA ID" required maxLength={64} />
            <button>Triage</button>
          </form>
        </section>

        {state.cases.map((c) => (
          <CaseCard key={c.id} item={c} decide={(ok) => run(async () => void (await agent.stub.decide(c.id, ok)))} />
        ))}

        <section className="panel">
          <div className="title">
            <h2>Inventory</h2>
            <span className="muted">{state.components.length} recorded</span>
          </div>
          <form onSubmit={submitComponent} className="grid">
            <input name="service" aria-label="Service" placeholder="Service" required />
            <select name="ecosystem" aria-label="Ecosystem">
              {ECOSYSTEMS.map((e) => (
                <option key={e}>{e}</option>
              ))}
            </select>
            <input name="name" aria-label="Package" placeholder="Package" required />
            <input name="version" aria-label="Version" placeholder="Version" required />
            <button>Add package</button>
          </form>
          <label className="upload">
            Import a CycloneDX SBOM
            <input
              type="file"
              accept=".json,application/json"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) uploadSbom(file);
                e.target.value = "";
              }}
            />
          </label>
          {state.components.length > 0 && (
            <ul className="inventory">
              {state.components.map((c) => (
                <li key={c.id}>
                  <span>
                    {c.service}
                    <code>
                      {c.ecosystem}/{c.name} {c.version}
                    </code>
                  </span>
                  <button
                    type="button"
                    className="secondary icon"
                    aria-label={`Remove ${c.name} from ${c.service}`}
                    onClick={() => run(async () => void (await agent.stub.removeComponent(c.id)))}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </main>
  );
}

const TOOL_LABELS: Record<string, string> = {
  add_component: "Inventory update",
  list_inventory: "Inventory lookup",
  start_triage: "Triage request",
  list_cases: "Case lookup",
  get_case: "Case lookup"
};

const VERDICTS = { exposed: "Exposed", inconclusive: "Inconclusive", no_match: "No match" };

const STATUSES: Record<CaseStatus, string> = {
  queued: "Queued",
  fetching: "Reading the advisory",
  analyzing: "Comparing versions",
  drafting: "Drafting a plan",
  awaiting_approval: "Needs your decision",
  approved: "Plan approved",
  rejected: "Plan rejected",
  closed_no_match: "Closed",
  error: "Stopped"
};

const FINDINGS = { affected: "Affected", not_affected: "Not affected", unknown: "Unknown" };

const shortTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });

/** Shows the model's bullet list without its Markdown symbols. */
function Plan({ text }: { text: string }) {
  const lines = text.split("\n").map((line) => line.replace(/^\s*[*-]\s+/, "").replaceAll("**", "").trim());
  return (
    <div className="plan">
      {lines.filter(Boolean).map((line, i) =>
        line.endsWith(":") ? <h4 key={i}>{line.slice(0, -1)}</h4> : <p key={i}>{line}</p>
      )}
    </div>
  );
}

function CaseCard({ item, decide }: { item: TriageCase; decide: (approved: boolean) => void }) {
  const exposure = item.exposure;
  const headline = exposure ? VERDICTS[exposure.verdict] : item.status === "error" ? "Not checked" : "Checking";
  return (
    <article className="case">
      <div className={`verdict ${exposure?.verdict ?? ""}`}>
        <div className="title">
          <h3>
            <code>{item.vulnId}</code>
          </h3>
          <span key={item.status}>{STATUSES[item.status]}</span>
        </div>
        <strong key={headline}>{headline}</strong>
        {item.decideBy && !item.decision && item.status !== "error" && (
          <p className="urgent">
            <b>Used in real attacks.</b>{" "}
            {Date.parse(item.decideBy) > Date.now() ? "Decide by" : "Decision overdue since"} {shortTime(item.decideBy)}
          </p>
        )}
      </div>
      <div className="body">
        {item.advisory?.summary && <h2>{item.advisory.summary}</h2>}
        {item.error && <p>{item.error}</p>}
        {item.attack && (
          <p>
            CISA has listed {item.attack.cveId} as exploited since {item.attack.listedOn}
            {item.attack.ransomware && ", including in ransomware attacks"}.
          </p>
        )}
        {exposure && exposure.findings.length > 0 && (
          <ul>
            {exposure.findings.map((f, i) => (
              <li key={i}>
                {FINDINGS[f.status]}: {f.service} uses{" "}
                <code>
                  {f.name} {f.version}
                </code>
                {f.fixedIn.length > 0 && (
                  <>
                    , fixed in <code>{f.fixedIn.join(", ")}</code>
                  </>
                )}
                <small>{f.reason}</small>
              </li>
            ))}
          </ul>
        )}
        {item.plan && (
          <details open={item.status === "awaiting_approval"}>
            <summary>{item.plan.generatedBy === "fallback" ? "Plan drafting failed" : "Plan drafted by Llama 3.3"}</summary>
            <Plan text={item.plan.text} />
          </details>
        )}
        {item.status === "awaiting_approval" && (
          <div className="row">
            <button type="button" onClick={() => decide(true)}>
              Approve plan
            </button>
            <button type="button" className="secondary" onClick={() => decide(false)}>
              Reject
            </button>
          </div>
        )}
        {exposure && (
          <details>
            <summary>What was not checked, and sources</summary>
            <ul>
              {exposure.gaps.map((g) => (
                <li key={g}>{g}</li>
              ))}
              {item.advisory?.sources.map((s) => (
                <li key={s.id}>
                  <a href={s.url} target="_blank" rel="noreferrer">
                    {s.id}
                  </a>
                </li>
              ))}
            </ul>
          </details>
        )}
        {item.decision && <p className="muted">Decided {new Date(item.decision.at).toLocaleString()}</p>}
      </div>
    </article>
  );
}
