import { useAgentChat } from "@cloudflare/ai-chat/react";
import { useAgent } from "agents/react";
import { useState } from "react";
import type { FormEvent } from "react";
import type { TriageAgent } from "../server";
import { ECOSYSTEMS } from "../lib/types";
import type { AgentState, Ecosystem, TriageCase } from "../lib/types";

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
    run(async () => {
      const result = await agent.stub.startTriage(String(new FormData(form).get("vulnId")));
      form.reset();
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
        <h1>Zero-Day Triage Agent</h1>
        <p>Llama 3.3 on Workers AI, Durable Objects and Workflows. Plans are drafts until a person approves them.</p>
      </header>

      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}

      <section className="chat">
        <div className="title">
          <h2>Chat</h2>
          <button type="button" className="secondary" onClick={() => clearHistory()}>
            Clear
          </button>
        </div>
        <div className="messages" aria-live="polite">
          {!messages.length &&
            SUGGESTIONS.map((s) => (
              <button type="button" className="secondary" key={s} onClick={() => send(s)}>
                {s}
              </button>
            ))}
          {messages.map((m) => (
            <div key={m.id} className={`message ${m.role}`}>
              {m.parts.map((part, i) =>
                part.type === "text" ? (
                  <p key={i}>{part.text}</p>
                ) : part.type.startsWith("tool-") ? (
                  <code key={i}>used {part.type.slice(5)}</code>
                ) : null
              )}
            </div>
          ))}
          {busy && <p className="muted">Working…</p>}
          {error && <p className="notice">Chat failed: {error.message}</p>}
        </div>
        <form onSubmit={submitChat} className="row">
          <input name="message" placeholder="Ask about a vulnerability…" autoComplete="off" required maxLength={2000} />
          <button disabled={busy}>Send</button>
        </form>
      </section>

      <section>
        <h2>Cases</h2>
        <form onSubmit={submitTriage} className="row">
          <input name="vulnId" placeholder="CVE or GHSA ID" required maxLength={64} />
          <button>Triage</button>
        </form>
        {!state.cases.length && <p className="muted">No cases yet.</p>}
        {state.cases.map((c) => (
          <CaseCard key={c.id} item={c} decide={(ok) => run(async () => void (await agent.stub.decide(c.id, ok)))} />
        ))}

        <h2>Inventory ({state.components.length})</h2>
        <form onSubmit={submitComponent} className="grid">
          <input name="service" placeholder="Service" required />
          <select name="ecosystem">
            {ECOSYSTEMS.map((e) => (
              <option key={e}>{e}</option>
            ))}
          </select>
          <input name="name" placeholder="Package" required />
          <input name="version" placeholder="Version" required />
          <button>Add</button>
        </form>
        <label className="upload">
          Or import a CycloneDX JSON SBOM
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
        <ul className="inventory">
          {state.components.map((c) => (
            <li key={c.id}>
              <span>
                <b>{c.service}</b> {c.ecosystem}/{c.name} {c.version}
              </span>
              <button
                type="button"
                className="secondary"
                aria-label={`Remove ${c.name}`}
                onClick={() => run(async () => void (await agent.stub.removeComponent(c.id)))}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}

function CaseCard({ item, decide }: { item: TriageCase; decide: (approved: boolean) => void }) {
  const exposure = item.exposure;
  return (
    <article>
      <div className="title">
        <h3>{item.vulnId}</h3>
        <span className={`badge ${exposure?.verdict ?? ""}`}>{item.status.replaceAll("_", " ")}</span>
      </div>
      {item.advisory?.summary && <p>{item.advisory.summary}</p>}
      {item.error && <p className="notice">{item.error}</p>}
      {exposure && (
        <>
          <p>
            Verdict: <b>{exposure.verdict.replace("_", " ")}</b>
          </p>
          <ul>
            {exposure.findings.map((f, i) => (
              <li key={i}>
                <b>{f.status.replace("_", " ")}</b>: {f.service} uses {f.name} {f.version}. {f.reason}.
                {f.fixedIn.length > 0 && ` Fixed in: ${f.fixedIn.join(", ")}.`}
              </li>
            ))}
          </ul>
          <details>
            <summary>Coverage gaps and sources</summary>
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
        </>
      )}
      {item.plan && (
        <details open={item.status === "awaiting_approval"}>
          <summary>Draft plan ({item.plan.generatedBy === "fallback" ? "drafting failed" : "written by Llama 3.3"})</summary>
          <pre>{item.plan.text}</pre>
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
      {item.decision && <p className="muted">Decided {new Date(item.decision.at).toLocaleString()}</p>}
    </article>
  );
}
