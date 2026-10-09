import type { GoalRecapEvent, OfficeEvent, QuotaEvent } from "../shared/events.ts";

type AgentRow = GoalRecapEvent["agents"][number];
type ModelRow = GoalRecapEvent["models"][number];

/**
 * Tallies one goal from the event stream — every `usage` (one per agent run),
 * every `review`, and the subscription quota — so the office can hand back a
 * recap when the goal ends: who worked on it, on which models, for how long,
 * with how many tokens and at what cost.
 */
export class RecapCollector {
  private readonly agents = new Map<string, AgentRow & { modelSet: Set<string> }>();
  private readonly models = new Map<string, ModelRow & { agentSet: Set<string> }>();
  private readonly reviews = { approved: 0, changesRequested: 0 };
  private quotaStart: QuotaEvent | null;
  private quotaEnd: QuotaEvent | null = null;

  /** `quota` = the last quota report before the goal (null if none yet). */
  constructor(quota: QuotaEvent | null = null) {
    this.quotaStart = quota;
  }

  observe(e: OfficeEvent): void {
    if (e.type === "usage") {
      const a = this.agents.get(e.agent) ?? {
        agent: e.agent,
        role: "",
        models: [],
        modelSet: new Set<string>(),
        runs: 0,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        ms: 0,
        tasksDone: 0,
        tasksFailed: 0,
      };
      a.modelSet.add(e.model);
      a.runs++;
      a.turns += e.turns;
      a.inputTokens += e.inputTokens;
      a.outputTokens += e.outputTokens;
      a.cachedInputTokens += e.cachedInputTokens ?? 0;
      a.ms += e.ms;
      if (e.costUsd !== undefined) a.costUsd = (a.costUsd ?? 0) + e.costUsd;
      this.agents.set(e.agent, a);

      const m = this.models.get(e.model) ?? {
        model: e.model,
        agents: [],
        agentSet: new Set<string>(),
        runs: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
      };
      m.agentSet.add(e.agent);
      m.runs++;
      m.inputTokens += e.inputTokens;
      m.outputTokens += e.outputTokens;
      m.cachedInputTokens += e.cachedInputTokens ?? 0;
      if (e.costUsd !== undefined) m.costUsd = (m.costUsd ?? 0) + e.costUsd;
      this.models.set(e.model, m);
    } else if (e.type === "review") {
      if (e.verdict === "approve") this.reviews.approved++;
      else this.reviews.changesRequested++;
    } else if (e.type === "quota") {
      // no report before the goal: the first one inside it is the best baseline
      this.quotaStart ??= e;
      this.quotaEnd = e;
    }
  }

  build(input: {
    goalId: string;
    text: string;
    status: "done" | "failed";
    ms: number;
    commit?: string;
    tasks: GoalRecapEvent["tasks"];
    roleOf: (agent: string) => string;
    settings?: GoalRecapEvent["settings"];
  }): GoalRecapEvent {
    const agents: AgentRow[] = [...this.agents.values()].map(({ modelSet, ...a }) => ({
      ...a,
      role: input.roleOf(a.agent),
      models: [...modelSet],
      tasksDone: input.tasks.filter((t) => t.assignee === a.agent && t.status === "done").length,
      tasksFailed: input.tasks.filter((t) => t.assignee === a.agent && t.status === "failed")
        .length,
    }));
    // most expensive first (by cost, then tokens)
    agents.sort(
      (x, y) =>
        (y.costUsd ?? 0) - (x.costUsd ?? 0) ||
        y.inputTokens + y.outputTokens - (x.inputTokens + x.outputTokens),
    );
    const models: ModelRow[] = [...this.models.values()].map(({ agentSet, ...m }) => ({
      ...m,
      agents: [...agentSet],
    }));
    models.sort((x, y) => y.inputTokens + y.outputTokens - (x.inputTokens + x.outputTokens));

    const sum = (k: "inputTokens" | "outputTokens" | "cachedInputTokens" | "turns" | "runs") =>
      agents.reduce((n, a) => n + a[k], 0);
    const priced = agents.filter((a) => a.costUsd !== undefined);
    const recap: GoalRecapEvent = {
      type: "goal_recap",
      goalId: input.goalId,
      text: input.text,
      status: input.status,
      ms: input.ms,
      commit: input.commit,
      settings: input.settings,
      totals: {
        agents: agents.length,
        models: models.length,
        runs: sum("runs"),
        turns: sum("turns"),
        inputTokens: sum("inputTokens"),
        outputTokens: sum("outputTokens"),
        cachedInputTokens: sum("cachedInputTokens"),
        costUsd: priced.length ? priced.reduce((n, a) => n + (a.costUsd ?? 0), 0) : undefined,
      },
      agents,
      models,
      tasks: input.tasks,
      reviews: { ...this.reviews },
    };
    if (this.quotaEnd) {
      const pick = (q: QuotaEvent | null, k: "fiveHour" | "sevenDay") => q?.[k]?.utilization;
      recap.quota = {
        fiveHour: {
          start: pick(this.quotaStart, "fiveHour"),
          end: pick(this.quotaEnd, "fiveHour"),
        },
        sevenDay: {
          start: pick(this.quotaStart, "sevenDay"),
          end: pick(this.quotaEnd, "sevenDay"),
        },
      };
    }
    return recap;
  }
}

/* ---------- Markdown (saved next to the audit log, handy to share) ---------- */

export function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function fmtTokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

const usd = (n: number | undefined) => (n === undefined ? "—" : `$${n.toFixed(n < 1 ? 4 : 2)}`);
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
const pct = (v: number | undefined) => (v === undefined ? "?" : `${Math.round(v * 100)}%`);

/** A recap as a Markdown report. */
export function formatRecap(r: GoalRecapEvent): string {
  const t = r.totals;
  const done = r.tasks.filter((x) => x.status === "done").length;
  const subscription = r.models.some((m) => m.model.startsWith("claude-code:"));
  const cost =
    t.costUsd !== undefined
      ? `~${usd(t.costUsd)}${subscription ? " (+ Claude subscription usage)" : ""}`
      : subscription
        ? "included in the Claude subscription"
        : "n/a (local or unpriced models)";
  const lines = [
    `# Recap — ${r.text}`,
    "",
    `- **Status:** ${r.status}${r.commit ? ` · merged as \`${r.commit}\`` : ""}`,
    `- **Duration:** ${fmtDuration(r.ms)}`,
    `- **Team:** ${t.agents} agent${t.agents === 1 ? "" : "s"} on ${t.models} model${t.models === 1 ? "" : "s"} · ${t.runs} runs · ${t.turns} model turns`,
    `- **Tasks:** ${r.tasks.length} (${done} done) · **Reviews:** ${r.reviews.approved} approved, ${r.reviews.changesRequested} sent back`,
    `- **Tokens:** ${fmtTokens(t.inputTokens)} in (${fmtTokens(t.cachedInputTokens)} from cache) / ${fmtTokens(t.outputTokens)} out`,
    `- **Cost:** ${cost}`,
  ];
  if (r.settings) {
    const s = r.settings;
    lines.push(
      `- **Settings:** profile ${s.profile} · review style ${s.reviewStyle} · manager review ${s.managerReview} · max revisions ${s.maxRevisions}`,
    );
  }
  if (r.quota) {
    const q = r.quota;
    lines.push(
      `- **Claude quota:** 5h ${pct(q.fiveHour.start)} → ${pct(q.fiveHour.end)} · 7d ${pct(q.sevenDay.start)} → ${pct(q.sevenDay.end)}`,
    );
  }
  lines.push(
    "",
    "## Agents",
    "",
    "| agent | role | model(s) | runs | turns | tokens in / out | active | tasks | cost |",
    "|---|---|---|--:|--:|--:|--:|--:|--:|",
    ...r.agents.map(
      (a) =>
        `| ${cell(a.agent)} | ${cell(a.role)} | ${cell(a.models.join(", "))} | ${a.runs} | ${a.turns} | ${fmtTokens(a.inputTokens)} / ${fmtTokens(a.outputTokens)} | ${fmtDuration(a.ms)} | ${a.tasksDone}${a.tasksFailed ? ` (+${a.tasksFailed} failed)` : ""} | ${usd(a.costUsd)} |`,
    ),
    "",
    "## Models",
    "",
    "| model | used by | runs | tokens in / out | cost |",
    "|---|---|--:|--:|--:|",
    ...r.models.map(
      (m) =>
        `| ${cell(m.model)} | ${cell(m.agents.join(", "))} | ${m.runs} | ${fmtTokens(m.inputTokens)} / ${fmtTokens(m.outputTokens)} | ${usd(m.costUsd)} |`,
    ),
    "",
    "## Tasks",
    "",
    "| task | assignee | model tier | status | reworks |",
    "|---|---|---|---|--:|",
    ...r.tasks.map(
      (x) =>
        `| ${cell(x.title)} | ${cell(x.assignee)} | ${x.tier ?? "default"} | ${x.status} | ${x.revisions} |`,
    ),
    "",
  );
  const failed = r.tasks.filter((x) => x.error);
  if (failed.length) {
    lines.push(
      "## Why tasks failed",
      "",
      ...failed.map(
        (x) => `- **${x.title}** (${x.assignee}): ${x.error!.replace(/\s+/g, " ").trim()}`,
      ),
      "",
    );
  }
  return lines.join("\n");
}
