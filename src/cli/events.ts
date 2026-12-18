import type { OfficeEvent, RequestEvent } from "../shared/events.ts";

const clip = (s: unknown, n: number) => {
  const t = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** One short line for an event, or null for the ones not worth a line
 *  (agent state ticks, system stats, memory notes…). */
export function formatEvent(e: OfficeEvent): string | null {
  switch (e.type) {
    case "goal_update":
      return `goal ${e.status}: ${clip(e.text, 80)}${e.commit ? ` (merged ${e.commit})` : ""}`;
    case "task_update":
      return `task ${e.status}: ${clip(e.title, 60)} — ${e.assignee}${e.revisions ? ` (rework ${e.revisions})` : ""}`;
    case "agent_registered":
      return `hired ${e.agent} (${e.role}${e.model ? `, ${e.model}` : ""}) at ${e.desk}`;
    case "agent_dismissed":
      return `dismissed ${e.agent}`;
    case "tool_call":
      return `${e.agent} → ${e.tool} ${clip(JSON.stringify(e.args), 70)}`;
    case "review":
      return `review by ${e.by}: ${e.verdict} — ${clip(e.task, 50)}${e.feedback ? ` | ${clip(e.feedback, 90)}` : ""}`;
    case "meeting":
      return `meeting ${e.participants.join(" + ")}: ${clip(e.topic, 60)}`;
    case "meeting_end":
      return `meeting over (${e.id})`;
    case "question":
      return `${e.from} asks the manager: ${clip(e.text, 90)}`;
    case "request":
      return `request [${e.status}] ${e.from} (${e.kind}): ${clip(e.title, 60)} — ${clip(e.why, 80)}`;
    case "approval_request":
      return `approval needed: ${e.agent} wants ${e.action} ${clip(e.detail, 80)}`;
    case "approval_resolved":
      return `approval ${e.approved ? "granted" : "denied"} (${e.requestId.slice(0, 6)})`;
    case "plan_review":
      return `plan for review (round ${e.round}, ${e.tasks.length} tasks): ${e.tasks.map((t) => clip(t.title, 30)).join(" · ")}`;
    case "plan_resolved":
      return `plan ${e.approved ? "approved" : "sent back"}`;
    case "cooldown":
      return `cooldown ${e.active ? "on" : "off"}: ${clip(e.reason, 80)}`;
    case "log":
      return e.level === "info" ? null : `${e.level}: ${clip(e.text, 140)}`;
    default:
      return null;
  }
}

export interface GoalSummary {
  goalId: string | null;
  status: string;
  text: string;
  /** wall-clock ms since the first update we saw for it */
  durationMs: number;
  tasks: Array<{ title: string; assignee: string; status: string; revisions: number }>;
  hires: string[];
  reviews: { approved: number; changes: number };
  meetings: number;
  questions: number;
  requests: Array<{ id: string; from: string; kind: string; title: string; status: string }>;
  warnings: string[];
  usage?: { inputTokens: number; outputTokens: number; ms: number; costUsd?: number };
  commit?: string;
}

/**
 * What the office is up to, folded from its event stream — the same stream the
 * UI gets. Feeds the one-line progress, the pending lists (things waiting for a
 * human) and the end-of-goal summary.
 */
export class Board {
  private approvals = new Map<string, { agent: string; action: string; detail: string }>();
  private plans = new Map<string, { round: number; titles: string[] }>();
  private reqs = new Map<string, RequestEvent>();
  private tasks = new Map<string, GoalSummary["tasks"][number]>();
  private hires: string[] = [];
  private reviews = { approved: 0, changes: 0 };
  private meetings = 0;
  private questions = 0;
  private warnings: string[] = [];
  private goal: {
    id: string;
    text: string;
    status: string;
    at: number;
    usage?: GoalSummary["usage"];
    commit?: string;
  } | null = null;
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Forget the per-goal numbers, keep what is still waiting for a human. */
  reset(): void {
    this.tasks.clear();
    this.hires = [];
    this.reviews = { approved: 0, changes: 0 };
    this.meetings = 0;
    this.questions = 0;
    this.warnings = [];
    this.goal = null;
  }

  observe(e: OfficeEvent): void {
    switch (e.type) {
      case "approval_request":
        this.approvals.set(e.requestId, { agent: e.agent, action: e.action, detail: e.detail });
        break;
      case "approval_resolved":
        this.approvals.delete(e.requestId);
        break;
      case "plan_review":
        this.plans.set(e.requestId, { round: e.round, titles: e.tasks.map((t) => t.title) });
        break;
      case "plan_resolved":
        this.plans.delete(e.requestId);
        break;
      case "request":
        this.reqs.set(e.id, e);
        break;
      case "task_update":
        this.tasks.set(e.taskId, {
          title: e.title,
          assignee: e.assignee,
          status: e.status,
          revisions: e.revisions ?? 0,
        });
        break;
      case "agent_registered":
        this.hires.push(e.agent);
        break;
      case "review":
        if (e.verdict === "approve") this.reviews.approved++;
        else this.reviews.changes++;
        break;
      case "meeting":
        this.meetings++;
        break;
      case "question":
        this.questions++;
        break;
      case "log":
        if (e.level !== "info") this.warnings.push(`${e.level}: ${e.text.slice(0, 200)}`);
        break;
      case "goal_update":
        if (!this.goal || this.goal.id !== e.goalId) {
          this.goal = { id: e.goalId, text: e.text, status: e.status, at: this.now() };
        }
        this.goal.status = e.status;
        if (e.usage) this.goal.usage = e.usage;
        if (e.commit) this.goal.commit = e.commit;
        break;
    }
  }

  pendingApprovals() {
    return [...this.approvals].map(([id, a]) => ({ id, ...a }));
  }
  pendingPlans() {
    return [...this.plans].map(([id, p]) => ({ id, ...p }));
  }
  openRequests(): RequestEvent[] {
    return [...this.reqs.values()].filter((r) => r.status === "open");
  }
  allRequests(): RequestEvent[] {
    return [...this.reqs.values()];
  }

  summary(): GoalSummary {
    const g = this.goal;
    return {
      goalId: g?.id ?? null,
      status: g?.status ?? "unknown",
      text: g?.text ?? "",
      durationMs: g ? this.now() - g.at : 0,
      tasks: [...this.tasks.values()],
      hires: [...this.hires],
      reviews: { ...this.reviews },
      meetings: this.meetings,
      questions: this.questions,
      requests: this.allRequests().map((r) => ({
        id: r.id,
        from: r.from,
        kind: r.kind,
        title: r.title,
        status: r.status,
      })),
      warnings: this.warnings.slice(-10),
      usage: g?.usage,
      commit: g?.commit,
    };
  }
}

/** The summary as plain text. */
export function formatSummary(s: GoalSummary): string {
  const lines = [
    `goal ${s.status}${s.goalId ? ` (${s.goalId.slice(0, 8)})` : ""} in ${(s.durationMs / 1000).toFixed(0)}s: ${clip(s.text, 100)}`,
  ];
  if (s.commit) lines.push(`merged: ${s.commit}`);
  if (s.hires.length) lines.push(`team: ${s.hires.join(", ")}`);
  for (const t of s.tasks)
    lines.push(
      `  ${t.status.padEnd(9)} ${t.assignee.padEnd(10)} ${clip(t.title, 60)}${t.revisions ? ` (rework ${t.revisions})` : ""}`,
    );
  lines.push(
    `reviews: ${s.reviews.approved} approved, ${s.reviews.changes} sent back · meetings: ${s.meetings} · questions: ${s.questions}`,
  );
  if (s.usage)
    lines.push(
      `tokens: ${s.usage.inputTokens} in / ${s.usage.outputTokens} out${s.usage.costUsd !== undefined ? ` · $${s.usage.costUsd.toFixed(3)}` : ""}`,
    );
  const open = s.requests.filter((r) => r.status === "open");
  if (open.length)
    lines.push(
      `requests waiting for you: ${open.map((r) => `${r.id.slice(0, 6)} ${clip(r.title, 40)}`).join("; ")}`,
    );
  if (s.warnings.length) lines.push(`warnings:\n  ${s.warnings.join("\n  ")}`);
  return lines.join("\n");
}
