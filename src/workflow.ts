import { AgentWorkflow, WorkflowRejectedError } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import { generateText } from "ai";
import { NonRetryableError } from "cloudflare:workflows";
import { createWorkersAI } from "workers-ai-provider";
import { decisionDeadline, findActiveAttack } from "./lib/attacks";
import { analyzeExposure } from "./lib/exposure";
import { AdvisoryNotFound, fetchAdvisory } from "./lib/osv";
import { MODEL, PLAN_SYSTEM, planPrompt } from "./lib/prompts";
import type { ActiveAttack } from "./lib/types";
import type { TriageAgent } from "./server";

export type TriageParams = { caseId: string; vulnId: string };

/** intake -> active attack check -> exposure analysis -> draft plan -> human approval */
export class TriageWorkflow extends AgentWorkflow<TriageAgent, TriageParams> {
  async run(event: AgentWorkflowEvent<TriageParams>, step: AgentWorkflowStep) {
    const { caseId, vulnId } = event.payload;

    // One snapshot of the inventory, so intake and analysis agree.
    const inventory = await step.do("snapshot-inventory", async () => {
      await this.agent.updateCase(caseId, { status: "fetching" });
      return await this.agent.listComponents();
    });

    const advisory = await step.do(
      "fetch-advisory",
      { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" },
      async () => {
        try {
          return await fetchAdvisory(vulnId, inventory);
        } catch (error) {
          if (error instanceof AdvisoryNotFound) throw new NonRetryableError(error.message);
          throw error;
        }
      }
    );

    let attack: ActiveAttack | null = null;
    let attackGap: string | undefined;
    const cveIds = [advisory.id, ...advisory.aliases].filter((id) => id.startsWith("CVE-"));
    if (!cveIds.length) {
      attackGap = "Active attacks were not checked, because this advisory has no CVE ID to look up.";
    } else {
      try {
        attack = await step.do(
          "check-active-attacks",
          { retries: { limit: 1, delay: "2 seconds" }, timeout: "30 seconds" },
          async () => findActiveAttack(cveIds)
        );
      } catch {
        // The exposure result is still useful, so continue and say what is missing.
        attackGap = "Active attacks were not checked, because CISA's list could not be read.";
      }
    }

    const exposure = await step.do("analyze-exposure", async () => {
      const result = analyzeExposure(inventory, advisory);
      // Added after the analysis: a missing attack check must not change the verdict.
      if (attackGap) result.gaps.unshift(attackGap);
      const { summary, aliases, sources } = advisory;
      await this.agent.updateCase(caseId, {
        status: result.verdict === "no_match" ? "closed_no_match" : "drafting",
        advisory: { summary, aliases, sources },
        exposure: result,
        attack: attack ?? undefined,
        decideBy: decisionDeadline(result.verdict, attack, Date.now())
      });
      return result;
    });

    if (exposure.verdict === "no_match") return { caseId, verdict: exposure.verdict };

    let plan: { text: string; generatedBy: string };
    try {
      plan = await step.do(
        "draft-plan",
        { retries: { limit: 2, delay: "10 seconds", backoff: "exponential" }, timeout: "3 minutes" },
        async () => {
          const workersai = createWorkersAI({ binding: this.env.AI });
          const { text } = await generateText({
            model: workersai(MODEL),
            system: PLAN_SYSTEM,
            prompt: planPrompt(vulnId, advisory, exposure, attack),
            maxOutputTokens: 1200,
            temperature: 0.2
          });
          if (!text.trim()) throw new Error("The model returned an empty plan");
          return { text: text.trim(), generatedBy: MODEL };
        }
      );
    } catch {
      // A model outage must not hide the exposure result from the reviewer.
      plan = {
        text: "Automatic drafting failed. Review the findings and write the remediation plan by hand.",
        generatedBy: "fallback"
      };
    }

    await step.do("request-approval", async () => {
      await this.agent.updateCase(caseId, { status: "awaiting_approval", plan });
    });

    try {
      await this.waitForApproval(step, { timeout: "7 days" });
    } catch (error) {
      if (error instanceof WorkflowRejectedError) return { caseId, approved: false };
      throw error;
    }
    return { caseId, approved: true };
  }
}
