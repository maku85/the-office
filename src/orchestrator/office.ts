import { randomUUID } from "node:crypto";
import type { Bus } from "./bus.ts";
import type { AgentLike } from "../agents/agent.ts";
import type {
  TaskStatus,
  SystemStatsEvent,
  GoalUpdateEvent,
  QuotaEvent,
} from "../shared/events.ts";
import { RecapCollector, formatRecap } from "./recap.ts";
import { type Memory, formatMemories } from "./memory.ts";
import { type Vcs, slugify } from "./vcs.ts";
import { smokeProjectIsolated, formatSmoke } from "./smoke.ts";
import { lintProject, formatLint } from "./lint.ts";
import { execTests, findTestable } from "./testgate.ts";
import { type LayoutChecker, changedPages, formatLayout } from "./layout.ts";
import { redundantChecks, validatePlan } from "./planlint.ts";
import path from "node:path";
import * as fs from "node:fs";
import type { SkillRegistry } from "../skills/index.ts";
import { ROLES } from "../agents/roles.ts";
import {
  planningPrompt,
  assignmentNudge,
  reviewNudge,
  workerPrompt,
  reviewerPrompt,
  reviewPrompt,
  retryPrompt,
  reflectionPrompt,
  parseLessons,
  managerAnswerPrompt,
  checkInPrompt,
  managerTaskReviewPrompt,
  reworkPrompt,
  seniorReviewPrompt,
  finalReviewPrompt,
  fixPlanPrompt,
} from "../agents/prompts.ts";
import { config } from "../config.ts";
import { costOf } from "../llm/pricing.ts";

export type TaskPriority = "low" | "normal" | "high";

export interface Task {
  id: string;
  title: string;
  details: string;
  assignee: string;
  /** teammate who checks the output before it counts as done */
  reviewedBy?: string;
  /** skill names the manager tagged for this task */
  skills?: string[];
  /** execution order within the goal (default "normal") */
  priority?: TaskPriority;
  /** titles of sibling tasks that must be `done` before this one runs */
  dependsOn?: string[];
  /** model tier the manager picked (unset = the role's default) */
  tier?: "heavy" | "light";
  /** rework cycles done so far */
  revisions: number;
  status: TaskStatus;
  result?: string;
}

const PRIORITY_RANK: Record<TaskPriority, number> = { high: 0, normal: 1, low: 2 };

type ReviewVerdict = { verdict: "approve" | "changes"; feedback?: string; suggestions?: string };

const TREE_SKIP = new Set([".git", "node_modules", ".office", "dist", "build", "out", ".next"]);

/** Errors that retrying can't fix — fail the task now instead of burning attempts. */
const PERMANENT_ERROR =
  /\b(401|403)\b|invalid.?api.?key|insufficient_quota|exceeded your current quota|permission denied|EACCES|ENOSPC|no space left|OFFICE_CLOUD_API_KEY|usage limit|claude-code could not start|not logged in|\/login/i;

/** Two error strings are "the same" if they match once digits/whitespace are
 *  normalised away — so a step-limit or a fixed provider error is caught as a
 *  repeat even when line numbers or timings differ. */
function sameError(a: string, b: string): boolean {
  const norm = (s: string) =>
    s.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 140);
  return norm(a) === norm(b);
}

/** Paths (relative to `base`) of the files under `root`, up to `cap`. */
function listTree(root: string, base: string, cap: number): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (out.length >= cap) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= cap) return;
      if (TREE_SKIP.has(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else out.push(path.relative(base, abs));
    }
  };
  walk(root);
  return out;
}

/** True if any file under `root` was modified at or after `sinceMs`. mtime, not
 *  `git diff`: works without git and sees new untracked files. */
export function changedSince(root: string, sinceMs: number): boolean {
  const walk = (dir: string): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      if (e.name === ".git" || e.name === "node_modules" || e.name === ".office") continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (walk(abs)) return true;
      } else if ((fs.statSync(abs, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= sinceMs) {
        return true;
      }
    }
    return false;
  };
  return walk(root);
}

interface Goal {
  id: string;
  text: string;
  status: TaskStatus;
  commit?: string;
  usage?: GoalUpdateEvent["usage"];
}

export type HireFactory = (opts: {
  id: string;
  roleKey: string;
  desk: string;
  focus?: string;
}) => AgentLike & { register(): void };

/** Desks the office UI keeps free for hired agents. */
export const HIRE_DESKS = ["hire_1", "hire_2", "hire_3", "hire_4", "hire_5", "hire_6"];

/** Two work zones the UI draws. Heavy-tier roles (code / review / build) sit in
 *  `build`, everyone else in `plan`; a hire falls back to any free desk if its
 *  zone is full. Purely organisational — same desks, grouped by role. */
export const HIRE_ZONES = {
  build: ["hire_1", "hire_2", "hire_3"],
  plan: ["hire_4", "hire_5", "hire_6"],
} as const;

/**
 * Coordinates a manager and a set of workers around one goal:
 *   1. the manager plans and calls assign_task -> tasks land in the queue
 *   2. workers run their tasks one at a time (one model in memory on 18 GB)
 *   3. the manager reviews all results and writes a status report
 */
export class Office {
  readonly bus: Bus;
  private readonly memory: Memory | null;
  private readonly vcs: Vcs | null;
  private manager: AgentLike | null = null;
  private workers = new Map<string, AgentLike>();
  private queue: Task[] = [];
  private goals: Goal[] = [];
  private running = false;
  private hireFactory: HireFactory | null = null;
  private readonly hired = new Map<string, string>(); // id -> desk
  private pendingReview: ReviewVerdict | null = null;
  private activeGoalText: string | null = null;
  /** the running goal's id — stamped on every task_update */
  private activeGoalId: string | null = null;
  /** the running goal's worktree — every manager turn works there too, so a
   *  create_project scaffold lands on the goal branch, never on main */
  private activeTree: string | null = null;
  private acceptingTasks = false;
  private askChain: Promise<unknown> = Promise.resolve();
  private lastStats: SystemStatsEvent | null = null;
  /** per-model token tally for the goal currently running (null between goals) */
  private goalUsage: Map<string, { inTok: number; outTok: number; cachedTok: number }> | null =
    null;
  /** tallies the running goal for its end-of-goal recap (null between goals) */
  private recap: RecapCollector | null = null;
  /** last subscription quota report — the recap's "before" */
  private lastQuota: QuotaEvent | null = null;
  /** real-browser layout gate (set via {@link enableLayoutCheck}) */
  private layoutChecker: LayoutChecker | null = null;
  /** folder the Markdown recaps are saved to (set via {@link enableRecapFiles}) */
  private recapDir: string | null = null;
  /** agent id → role key, for the recap (hires keep theirs after dismissal) */
  private readonly roles = new Map<string, string>();
  /** goals finished so far — drives the periodic reflection pass */
  private goalsCompleted = 0;
  /** one-shot LLM call for reflection (set via {@link enableReflection}) */
  private reflectChat: ((prompt: string) => Promise<string>) | null = null;
  /** per-goal opt-in/out of the plan-approval gate, set by {@link submitGoal} */
  private planApprovalByGoal = new Map<string, boolean>();
  /** the plan-approval request currently awaiting a human decision */
  private pendingPlan: {
    requestId: string;
    resolve: (r: { approved: boolean; feedback?: string }) => void;
    timer?: ReturnType<typeof setTimeout>;
  } | null = null;

  private readonly skills: SkillRegistry | null;

  constructor(
    bus: Bus,
    memory: Memory | null = null,
    vcs: Vcs | null = null,
    skills: SkillRegistry | null = null,
  ) {
    this.bus = bus;
    this.memory = memory;
    this.vcs = vcs;
    this.skills = skills;
    this.bus.onEvent((e) => {
      this.recap?.observe(e);
      if (e.type === "quota") this.lastQuota = e;
      if (e.type === "system") {
        this.lastStats = e;
      } else if (e.type === "usage" && this.goalUsage) {
        const m = this.goalUsage.get(e.model) ?? { inTok: 0, outTok: 0, cachedTok: 0 };
        m.inTok += e.inputTokens;
        m.outTok += e.outputTokens;
        m.cachedTok += e.cachedInputTokens ?? 0;
        this.goalUsage.set(e.model, m);
      }
    });
  }

  /** Fold the goal's per-model tallies into one total + a cloud cost estimate. */
  private summariseUsage(ms: number): GoalUpdateEvent["usage"] {
    let inputTokens = 0;
    let outputTokens = 0;
    let costUsd = 0;
    let priced = Object.keys(config.pricing).length > 0;
    const byModel: Record<string, { inputTokens: number; outputTokens: number }> = {};
    for (const [model, u] of this.goalUsage ?? []) {
      inputTokens += u.inTok;
      outputTokens += u.outTok;
      byModel[model] = { inputTokens: u.inTok, outputTokens: u.outTok };
      const cost = costOf(model, u.inTok, u.outTok, u.cachedTok);
      if (cost !== undefined) {
        costUsd += cost;
        priced = true;
      }
    }
    const usage: NonNullable<GoalUpdateEvent["usage"]> = { inputTokens, outputTokens, ms };
    if (priced) usage.costUsd = Math.round(costUsd * 1e6) / 1e6;
    if (Object.keys(byModel).length > 1) usage.byModel = byModel; // only interesting on a failover
    return usage;
  }

  /** Is the machine over threshold? `scale` (<1) tightens it for resume checks. */
  private overloaded(scale = 1): { over: boolean; reason: string } {
    const s = this.lastStats;
    if (!config.loadAdapt || !s) return { over: false, reason: "" };
    const mem = s.memTotalMB ? s.memUsedMB / s.memTotalMB : 0;
    const load = s.cores ? s.load[0] / s.cores : 0;
    if (mem > config.memHigh * scale)
      return { over: true, reason: `RAM ${Math.round(mem * 100)}%` };
    if (s.cpu > config.cpuHigh * 100 * scale) return { over: true, reason: `CPU ${s.cpu}%` };
    if (load > config.loadHigh * scale)
      return { over: true, reason: `load ${s.load[0].toFixed(1)}/${s.cores}c` };
    // macOS throttles the CPU from "serious" on: more LLM turns only make it hotter
    if (s.thermal === "serious" || s.thermal === "critical")
      return { over: true, reason: `thermal ${s.thermal}` };
    return { over: false, reason: "" };
  }

  /** Block before an LLM turn while the machine is pegged — bounded by cooldownMaxMs. */
  private async awaitCapacity(keep: string[]): Promise<void> {
    const entry = this.overloaded(1);
    if (!entry.over) return;
    this.bus.emit({ type: "cooldown", active: true, reason: entry.reason, keep });
    this.bus.emit({
      type: "log",
      level: "warn",
      text: `machine under pressure (${entry.reason}) — team on break, one worker + manager stay`,
    });
    const started = Date.now();
    await new Promise<void>((resolve) => {
      let off = () => {};
      const done = () => {
        clearTimeout(cap);
        off();
        resolve();
      };
      const cap = setTimeout(done, config.cooldownMaxMs);
      off = this.bus.onEvent((e) => {
        if (e.type === "system" && !this.overloaded(config.cooldownResume).over) done();
      });
    });
    this.bus.emit({
      type: "cooldown",
      active: false,
      reason: "",
      keep,
    });
    this.bus.emit({
      type: "log",
      level: "info",
      text: `machine recovered — resuming after ${Math.round((Date.now() - started) / 1000)}s`,
    });
  }

  /** Public entry point: queue a goal and process the backlog in order. */
  submitGoal(text: string, opts: { planApproval?: boolean } = {}): void {
    const goal: Goal = { id: randomUUID(), text: text.trim(), status: "queued" };
    if (!goal.text) return;
    if (opts.planApproval !== undefined) this.planApprovalByGoal.set(goal.id, opts.planApproval);
    this.goals.push(goal);
    this.emitGoal(goal);
    void this.pump();
  }

  /** Called by the server when a human resolves a `plan_review`. */
  resolvePlan(requestId: string, approved: boolean, feedback?: string): void {
    const p = this.pendingPlan;
    if (!p || p.requestId !== requestId) return;
    this.pendingPlan = null;
    if (p.timer) clearTimeout(p.timer);
    this.bus.emit({ type: "plan_resolved", requestId, approved });
    p.resolve({ approved, feedback });
  }

  /** Emit a `plan_review` and wait for {@link resolvePlan}. On timeout it
   *  auto-proceeds (fail-safe = "carry on as today", not "deny"). */
  private awaitPlanApproval(
    goalId: string,
    round: number,
  ): Promise<{ approved: boolean; feedback?: string }> {
    const requestId = randomUUID();
    this.bus.emit({
      type: "plan_review",
      goalId,
      requestId,
      round,
      tasks: this.queue.map((t) => ({
        title: t.title,
        assignee: t.assignee,
        priority: t.priority,
        dependsOn: t.dependsOn,
        reviewedBy: t.reviewedBy,
        tier: t.tier,
      })),
    });
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ms = config.planApprovalTimeout * 1000;
      if (ms > 0) {
        timer = setTimeout(() => {
          if (this.pendingPlan?.requestId !== requestId) return;
          this.pendingPlan = null;
          this.bus.emit({
            type: "log",
            level: "warn",
            text: `plan approval timed out after ${config.planApprovalTimeout}s — proceeding`,
          });
          this.bus.emit({ type: "plan_resolved", requestId, approved: true });
          resolve({ approved: true });
        }, ms);
      }
      this.pendingPlan = { requestId, resolve, timer };
    });
  }

  private emitGoal(goal: Goal): void {
    this.bus.emit({
      type: "goal_update",
      goalId: goal.id,
      text: goal.text,
      status: goal.status,
      commit: goal.commit,
      usage: goal.usage,
    });
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    const goal = this.goals.find((g) => g.status === "queued");
    if (!goal) return;
    this.running = true;
    goal.status = "active";
    this.emitGoal(goal);
    try {
      const ok = await this.runGoal(goal);
      goal.status = ok ? "done" : "failed";
    } catch (err) {
      goal.status = "failed";
      this.bus.emit({ type: "log", level: "error", text: String((err as Error).message) });
      await this.vcs?.abandonGoal(goal.id, config.keepFailedBranches);
    } finally {
      this.emitGoal(goal);
      this.running = false;
      void this.pump();
    }
  }

  /** Revert a merged goal. Wired to the "undo" button in the UI. */
  async undoGoal(goalId: string): Promise<void> {
    const goal = this.goals.find((g) => g.id === goalId);
    if (!goal?.commit || !this.vcs) {
      this.bus.emit({ type: "log", level: "warn", text: "nothing to undo for that goal" });
      return;
    }
    const ok = await this.vcs.revert(goal.commit);
    this.bus.emit({
      type: "log",
      level: ok ? "info" : "warn",
      text: ok
        ? `undid goal "${goal.text.slice(0, 60)}" (revert of ${goal.commit})`
        : `could not revert ${goal.commit} — conflicts`,
    });
  }

  private async recallBlock(query: string): Promise<string> {
    if (!this.memory) return "";
    try {
      return formatMemories(await this.memory.recall(query, config.recallK));
    } catch {
      return "";
    }
  }

  setTeam(team: { manager: AgentLike; workers: AgentLike[] }): void {
    this.roles.set(team.manager.id, "manager");
    // seed workers describe themselves as "<id> (<role>): …"
    for (const w of team.workers) {
      const role = /^\S+ \(([^)]+)\)/.exec(w.describe())?.[1];
      if (role) this.roles.set(w.id, role);
    }
    this.manager = team.manager;
    this.workers = new Map(team.workers.map((w) => [w.id, w]));
  }

  /** Provide the factory the `hire_agent` tool uses to spawn specialists. */
  enableHiring(factory: HireFactory): void {
    this.hireFactory = factory;
  }

  /** Run the layout gate with `checker` (main.ts wires headless Chrome). */
  enableLayoutCheck(checker: LayoutChecker): void {
    this.layoutChecker = checker;
  }

  /** Save each goal's recap as Markdown in `dir`. Without it, recaps are only emitted. */
  enableRecapFiles(dir: string): void {
    this.recapDir = dir;
  }

  /** Wire the one-shot LLM call the periodic reflection pass uses to distil
   *  recent notes into durable insights. Without it, reflection is skipped. */
  enableReflection(chat: (prompt: string) => Promise<string>): void {
    this.reflectChat = chat;
  }

  get workerIds(): string[] {
    return [...this.workers.keys()];
  }

  /** A free desk for a hire: its zone first, then any — or null when all are taken
   *  (two agents on one desk would sit on top of each other in the office). */
  private freeHireDesk(roleKey: string): string | null {
    const taken = new Set(this.hired.values());
    const zone = ROLES[roleKey]?.tier === "heavy" ? HIRE_ZONES.build : HIRE_ZONES.plan;
    return zone.find((d) => !taken.has(d)) ?? HIRE_DESKS.find((d) => !taken.has(d)) ?? null;
  }

  /** Bring a specialist onto the team at runtime. */
  hire(id: string, roleKey: string, focus?: string): AgentLike {
    if (!this.hireFactory) throw new Error("hiring is not enabled");
    id = id
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "");
    if (!id) throw new Error("a non-empty id is required");
    if (id === this.manager?.id || this.workers.has(id)) {
      throw new Error(`"${id}" is already on the team`);
    }
    if (this.hired.size >= config.maxHires) {
      throw new Error(`hire limit reached (OFFICE_MAX_HIRES=${config.maxHires})`);
    }
    const desk = this.freeHireDesk(roleKey);
    if (!desk) {
      throw new Error(`no free desk: all ${HIRE_DESKS.length} hire desks are taken`);
    }
    const agent = this.hireFactory({ id, roleKey, desk, focus });
    this.roles.set(id, roleKey);
    this.workers.set(id, agent);
    this.hired.set(id, desk);
    agent.register();
    this.bus.emit({ type: "log", level: "info", text: `hired ${id} as ${roleKey}` });
    return agent;
  }

  /** Remove a hired agent (seed agents cannot be dismissed). */
  dismiss(id: string): void {
    if (!this.hired.has(id)) throw new Error(`"${id}" was not a hire`);
    this.workers.delete(id);
    this.hired.delete(id);
    this.bus.emit({ type: "agent_dismissed", agent: id });
    this.bus.emit({ type: "log", level: "info", text: `dismissed ${id}` });
  }

  private teamDirectory(): string {
    return [...this.workers.values()].map((w) => `- ${w.describe()}`).join("\n");
  }

  /** Called by the assign_task tool while the manager is planning. */
  enqueue(input: {
    title: string;
    details: string;
    assignee: string;
    reviewedBy?: string;
    skills?: string[];
    priority?: TaskPriority;
    dependsOn?: string[];
    tier?: "heavy" | "light";
  }): Task {
    // tasks can only be added while the manager is planning
    if (!this.acceptingTasks) {
      this.bus.emit({
        type: "log",
        level: "warn",
        text: `assign_task ignored — planning for this goal is closed`,
      });
      return {
        id: randomUUID(),
        status: "failed",
        title: input.title,
        details: input.details,
        assignee: input.assignee,
        revisions: 0,
      };
    }

    // a reviewer can't be the assignee
    const reviewedBy =
      input.reviewedBy && input.reviewedBy !== input.assignee ? input.reviewedBy : undefined;

    // re-assigning the same (assignee, title) updates the task rather than duping it
    const existing = this.queue.find(
      (t) => t.assignee === input.assignee && t.title === input.title && t.status === "queued",
    );
    const priority = input.priority ?? "normal";
    const dependsOn = input.dependsOn?.map((d) => d.trim()).filter(Boolean);

    if (existing) {
      existing.details = input.details;
      existing.reviewedBy = reviewedBy;
      existing.skills = input.skills;
      existing.priority = priority;
      existing.dependsOn = dependsOn;
      existing.tier = input.tier;
      this.emitTask(existing);
      return existing;
    }

    const task: Task = {
      id: randomUUID(),
      status: "queued",
      title: input.title,
      details: input.details,
      assignee: input.assignee,
      reviewedBy,
      skills: input.skills,
      priority,
      dependsOn,
      tier: input.tier,
      revisions: 0,
    };
    this.queue.push(task);
    this.emitTask(task);
    return task;
  }

  private meetingSeq = 0;

  /** Send the participants to the meeting room until `closeMeeting`. */
  private openMeeting(participants: string[], topic: string): string {
    const id = `m${++this.meetingSeq}`;
    this.bus.emit({ type: "meeting", id, participants, topic });
    return id;
  }
  private closeMeeting(id: string): void {
    this.bus.emit({ type: "meeting_end", id });
  }

  /** Recorded by the submit_review tool during a review turn. */
  recordReview(verdict: "approve" | "changes", feedback?: string, suggestions?: string): void {
    this.pendingReview = { verdict, feedback, suggestions };
  }

  /** The ask_manager tool: a worker walks over and asks the manager something.
   *  Serialised — one conversation with the manager at a time (the "queue"). */
  answerQuestion(asker: string, question: string): Promise<string> {
    const run = this.askChain.then(async () => {
      if (!this.manager) return "the manager is not available right now";
      this.bus.emit({ type: "question", from: asker, text: question });
      const meeting = this.openMeeting([asker, this.manager.id], "question");
      let answer: string;
      try {
        answer = await this.manager.runTask(
          managerAnswerPrompt(this.activeGoalText ?? "(no active goal)", asker, question),
          this.activeTree ?? undefined,
        );
      } finally {
        this.closeMeeting(meeting);
      }
      this.bus.emit({ type: "agent_state", agent: this.manager.id, state: "idle" });
      this.bus.emit({ type: "answer", to: asker, text: answer });
      return answer;
    });
    // keep the chain alive but don't let a failure wedge it
    this.askChain = run.catch(() => undefined);
    return run;
  }

  /** A short manager check-in after a task — the manager just glances at the board. */
  private async checkIn(task: Task): Promise<void> {
    if (!this.manager || !config.checkIns || this.managerReviewsTasks) return;
    this.bus.emit({ type: "board", task: task.title, by: this.manager.id, phase: "check" });
    const note = (
      await this.manager.runTask(checkInPrompt(task), this.activeTree ?? undefined)
    ).trim();
    this.bus.emit({ type: "agent_state", agent: this.manager.id, state: "idle" });
    if (note && note.length < 300) {
      this.bus.emit({ type: "log", agent: this.manager.id, level: "info", text: note });
    }
  }

  private emitTask(task: Task): void {
    this.bus.emit({
      type: "task_update",
      taskId: task.id,
      title: task.title,
      assignee: task.assignee,
      status: task.status,
      result: task.result?.slice(0, 300),
      priority: task.priority,
      dependsOn: task.dependsOn,
      tier: task.tier,
      goalId: this.activeGoalId ?? undefined,
      reviewedBy: task.reviewedBy,
      revisions: task.revisions,
    });
  }

  /** The manager verifies each finished task (`OFFICE_MANAGER_REVIEW` tasks / all). */
  private get managerReviewsTasks(): boolean {
    return config.managerReview === "tasks" || config.managerReview === "all";
  }

  /** The manager signs off the whole goal before it merges (final / all). */
  private get managerReviewsGoal(): boolean {
    return config.managerReview === "final" || config.managerReview === "all";
  }

  /** One manager review turn (`prompt` must ask for submit_review). A manager
   *  that errors or never submits counts as approve — verification must not
   *  wedge the office. */
  private async managerVerdict(prompt: string, tree: string): Promise<ReviewVerdict> {
    if (!this.manager) return { verdict: "approve" };
    this.pendingReview = null;
    try {
      await this.awaitCapacity([this.manager.id]);
      await this.manager.runTask(prompt, tree);
    } catch (err) {
      this.bus.emit({
        type: "log",
        level: "warn",
        text: `manager review skipped: ${(err as Error).message.slice(0, 160)}`,
      });
      return { verdict: "approve" };
    } finally {
      this.bus.emit({ type: "agent_state", agent: this.manager.id, state: "idle" });
    }
    const result = this.pendingReview ?? { verdict: "approve" as const };
    this.pendingReview = null;
    return result;
  }

  /** Run a task through the worker, then (if it has a reviewer) a bounded
   *  worker → review → rework loop. Returns false on hard failure. */
  private async runOneTask(
    task: Task,
    goalId: string,
    goalText: string,
    tree: string,
  ): Promise<boolean> {
    const worker = this.workers.get(task.assignee);
    if (!worker) {
      task.status = "failed";
      task.result = `no worker named "${task.assignee}"`;
      this.emitTask(task);
      return false;
    }

    const keep = [this.manager?.id ?? "carol", task.assignee];
    // the worker walks to the board and takes the card
    this.bus.emit({ type: "board", task: task.title, by: task.assignee, phase: "claim" });
    const startedAt = Date.now();
    let feedback: string | undefined;
    let retryNote: string | undefined;
    let attempts = 0;
    const errorsSeen: string[] = [];
    for (;;) {
      task.status = feedback || retryNote ? "revision" : "active";
      this.emitTask(task);
      try {
        await this.awaitCapacity(keep);
        const context = await this.recallBlock(`${task.title}\n${task.details}`);
        const project = await this.projectContext(tree);
        const base = workerPrompt(
          task,
          context,
          this.skills?.resolve(task.skills) ?? "",
          project,
          goalText,
        );
        const prompt = feedback
          ? reworkPrompt(base, feedback)
          : retryNote
            ? retryPrompt(base, retryNote)
            : base;
        task.result = await worker.runTask(prompt, tree, {
          tier: this.authorTier(task),
          escalate: config.escalate && (task.revisions > 0 || !!retryNote),
        });
        retryNote = undefined; // the turn completed
      } catch (err) {
        const msg = String((err as Error).message);
        attempts++;
        const repeat = errorsSeen.some((e) => sameError(e, msg));
        errorsSeen.push(msg);
        const permanent = PERMANENT_ERROR.test(msg);

        if (attempts <= config.taskRetries && !repeat && !permanent) {
          retryNote = msg;
          this.bus.emit({
            type: "log",
            agent: task.assignee,
            level: "warn",
            text: `"${task.title}" errored (attempt ${attempts}) — retrying with a diagnosis: ${msg.slice(0, 140)}`,
          });
          continue;
        }

        task.status = "failed";
        task.result = repeat
          ? `same error twice — likely a permanent blocker, not retrying:\n${msg}`
          : permanent
            ? `permanent error, not retrying:\n${msg}`
            : `failed after ${attempts} attempt(s):\n${msg}`;
        this.bus.emit({
          type: "log",
          agent: task.assignee,
          level: "error",
          text: `task failed: ${task.title} — ${task.result}`,
        });
        this.emitTask(task);
        return false;
      }

      // deterministic gates: any web page must load without throwing, and any
      // script / JSON must parse. A failure is rework; past maxRevisions it
      // fails the task.
      const gateReport = await this.runGates(task, tree, startedAt);
      if (gateReport) {
        if (task.revisions >= config.maxRevisions) {
          task.status = "failed";
          task.result = `deterministic checks still fail after ${task.revisions} revision(s):\n${gateReport}`;
          this.bus.emit({
            type: "log",
            agent: task.assignee,
            level: "error",
            text: `task failed (checks): ${task.title}`,
          });
          this.emitTask(task);
          return false;
        }
        task.revisions++;
        feedback = `Deterministic checks failed. Fix every one of these:\n${gateReport}`;
        continue;
      }

      // past the rework budget, what we have is what ships — but say nobody
      // reviewed this last version, if a review was due
      if (task.revisions >= config.maxRevisions) {
        const reviewDue =
          this.hasSeniorReview(task) ||
          (!!task.reviewedBy && this.workers.has(task.reviewedBy)) ||
          (!!this.manager && this.managerReviewsTasks);
        if (reviewDue) {
          task.result = `${task.result ?? ""}\n(accepted without a final review after ${task.revisions} revision(s))`;
          this.bus.emit({
            type: "log",
            agent: task.assignee,
            level: "warn",
            text: `"${task.title}" accepted without a final review after ${task.revisions} revision(s)`,
          });
        }
        break;
      }

      // senior of the same role reviews the craft (reviewStyle "senior")
      if (this.hasSeniorReview(task)) {
        const role = this.roles.get(task.assignee) ?? "specialist";
        task.status = "reviewing";
        this.emitTask(task);
        const by = `${task.assignee} (senior)`;
        const v = await this.seniorReview(worker, task, role, goalText, tree, goalId);
        this.bus.emit({
          type: "review",
          task: task.title,
          by,
          verdict: v.verdict,
          feedback: v.feedback,
          suggestions: v.suggestions,
        });
        if (v.verdict !== "approve") {
          task.revisions++;
          feedback = v.feedback || "The senior sent this back: fix the defects in the craft.";
          continue;
        }
      }

      const reviewer = task.reviewedBy ? this.workers.get(task.reviewedBy) : undefined;
      if (reviewer) {
        task.status = "reviewing";
        this.emitTask(task);
        const meeting = this.openMeeting(
          [task.assignee, task.reviewedBy!],
          `review: ${task.title}`,
        );
        let reviewed: Awaited<ReturnType<typeof this.runReview>>;
        try {
          reviewed = await this.runReview(reviewer, task, goalText, tree, goalId);
        } finally {
          this.closeMeeting(meeting);
        }
        const { verdict, feedback: fb, suggestions } = reviewed;
        this.bus.emit({
          type: "review",
          task: task.title,
          by: task.reviewedBy!,
          verdict,
          feedback: fb,
          suggestions,
        });
        if (verdict !== "approve") {
          task.revisions++;
          feedback = fb || "Improve the work to fully meet the task.";
          continue;
        }
        if (suggestions) {
          this.bus.emit({
            type: "log",
            agent: task.reviewedBy!,
            level: "info",
            text: `approved "${task.title}" with non-blocking suggestions: ${suggestions.replace(/\s+/g, " ").slice(0, 200)}`,
          });
        }
      }

      // the manager's own checkpoint, on the top-tier model
      if (this.manager && this.managerReviewsTasks) {
        task.status = "reviewing";
        this.emitTask(task);
        const meeting = this.openMeeting(
          [task.assignee, this.manager.id],
          `checkpoint: ${task.title}`,
        );
        let v: Awaited<ReturnType<typeof this.managerVerdict>>;
        try {
          const project = await this.projectContext(tree, goalId);
          v = await this.managerVerdict(managerTaskReviewPrompt(task, goalText, project), tree);
        } finally {
          this.closeMeeting(meeting);
        }
        this.bus.emit({
          type: "review",
          task: task.title,
          by: this.manager.id,
          verdict: v.verdict,
          feedback: v.feedback,
          suggestions: v.suggestions,
        });
        if (v.verdict !== "approve") {
          task.revisions++;
          feedback = v.feedback || "The manager sent this back: make it fully meet the task.";
          continue;
        }
      }
      break;
    }

    task.status = "done";
    this.emitTask(task);
    // the worker moves the card to Done
    this.bus.emit({ type: "board", task: task.title, by: task.assignee, phase: "done" });
    await this.vcs?.commitTask(goalId, task.assignee, task.title);
    await this.memory?.remember({
      kind: "note",
      agent: task.assignee,
      text: `[${task.title}] ${task.result}`.slice(0, 1000),
    });
    return true;
  }

  /** Run every deterministic post-task gate and join their rework reports.
   *  Returns null when everything passes (or a gate is off). Never throws. */
  private async runGates(task: Task, tree: string, since: number): Promise<string | null> {
    // nothing written → the other gates have nothing to check
    if (config.noopGate && ROLES[this.roles.get(task.assignee) ?? ""]?.writeRoots.length) {
      // 1 s slack: on a filesystem with coarse mtimes, fail open rather than fail the task
      if (!changedSince(tree, since - 1000)) {
        return (
          "You created or changed no file. Describing the work is not doing it: " +
          "call write_file / edit_file to produce what the task asks for."
        );
      }
    }
    const reports: string[] = [];
    if (config.smoke) {
      const r = await this.runSmoke(task, tree, since);
      if (r) reports.push(r);
    }
    if (config.lint) {
      const r = this.runLint(task, tree, since);
      if (r) reports.push(r);
    }
    if (config.testGate) {
      const r = await this.runTestGate(task, tree);
      if (r) reports.push(r);
    }
    if (this.layoutChecker && config.layout) {
      const r = await this.runLayout(task, tree, since);
      if (r) reports.push(r);
    }
    return reports.length ? reports.join("\n\n") : null;
  }

  /** Load the pages the task changed in a real browser at each width. Returns
   *  a rework report, or null. Never throws — a broken checker only warns. */
  private async runLayout(task: Task, tree: string, since: number): Promise<string | null> {
    const pages = changedPages(tree, since);
    if (!pages.length) return null;
    let report: string;
    try {
      const issues = await this.layoutChecker!(pages, config.layoutWidths);
      if (!issues.length) return null;
      report = formatLayout(issues, tree);
    } catch (err) {
      this.bus.emit({
        type: "log",
        level: "warn",
        text: `layout check skipped: ${(err as Error).message}`,
      });
      return null;
    }
    this.bus.emit({
      type: "review",
      task: task.title,
      by: "layout",
      verdict: "changes",
      feedback: report.slice(0, 300),
    });
    this.bus.emit({
      type: "log",
      agent: task.assignee,
      level: "warn",
      text: `layout check failed for "${task.title}" — sending back for rework`,
    });
    return `Layout check (pages loaded in a real browser):\n${report}`;
  }

  /** What the deterministic gates already verified — told to reviewers so they
   *  don't hold work back over things only a browser could check. */
  private autoChecksNote(): string {
    const done: string[] = [];
    if (config.smoke) done.push("every page loads without throwing (smoke)");
    if (config.lint) done.push("every JS / JSON / Python file parses (lint)");
    if (this.layoutChecker && config.layout) {
      done.push(
        `every page renders in a real browser at ${config.layoutWidths.join(" / ")}px with no horizontal scroll, no script errors, no cut-off or overlapping controls (layout)`,
      );
    }
    if (config.testGate) done.push("the project's own tests pass (test gate)");
    return done.length ? `Automatic checks this work already passed: ${done.join("; ")}.` : "";
  }

  /** Run the project's own tests in any package it produced. Returns a rework
   *  report on failure, or null. Never throws. Opt-in (`OFFICE_TEST_GATE`). */
  private async runTestGate(task: Task, tree: string): Promise<string | null> {
    let dirs: string[];
    try {
      dirs = findTestable(tree);
    } catch (err) {
      this.bus.emit({
        type: "log",
        level: "warn",
        text: `test gate skipped: ${(err as Error).message}`,
      });
      return null;
    }
    if (!dirs.length) return null;

    const fails: string[] = [];
    for (const dir of dirs) {
      const r = await execTests(dir);
      if (r.ok) continue;
      const where = path.relative(tree, dir) || ".";
      fails.push(
        `✗ ${where} — \`${config.testCmd}\` ${r.timedOut ? "timed out" : `failed (exit ${r.code ?? "?"})`}:\n` +
          r.output.slice(0, 1500),
      );
    }
    if (!fails.length) return null;

    const report = fails.join("\n\n");
    this.bus.emit({
      type: "review",
      task: task.title,
      by: "tests",
      verdict: "changes",
      feedback: report.slice(0, 300),
    });
    this.bus.emit({
      type: "log",
      agent: task.assignee,
      level: "warn",
      text: `tests failed for "${task.title}" — sending back for rework`,
    });
    return report;
  }

  /** Syntax-check every JS / JSON the task just wrote. Returns a rework report
   *  if any file fails to parse, or null. Never throws. */
  private runLint(task: Task, tree: string, since: number): string | null {
    let failed: ReturnType<typeof lintProject>;
    try {
      failed = lintProject(tree, since).filter((r) => !r.ok);
    } catch (err) {
      this.bus.emit({
        type: "log",
        level: "warn",
        text: `lint check skipped: ${(err as Error).message}`,
      });
      return null;
    }
    if (!failed.length) return null;
    const report = formatLint(failed);
    this.bus.emit({
      type: "review",
      task: task.title,
      by: "lint",
      verdict: "changes",
      feedback: report.slice(0, 300),
    });
    this.bus.emit({
      type: "log",
      agent: task.assignee,
      level: "warn",
      text: `lint check failed for "${task.title}" — sending back for rework`,
    });
    return report;
  }

  /** Load every HTML the task just wrote in a headless shim. Returns a rework
   *  report if any page throws on load, or null if they all run (or there are
   *  none). Never throws — a broken checker must not block the office. */
  private async runSmoke(task: Task, tree: string, since: number): Promise<string | null> {
    let failed: Awaited<ReturnType<typeof smokeProjectIsolated>>;
    try {
      const wantsCanvas = /\bcanvas\b/i.test(`${task.title} ${task.details}`);
      failed = (await smokeProjectIsolated(tree, since, { canvas: wantsCanvas })).filter(
        (r) => !r.ok,
      );
    } catch (err) {
      this.bus.emit({
        type: "log",
        level: "warn",
        text: `smoke check skipped: ${(err as Error).message}`,
      });
      return null;
    }
    if (!failed.length) return null;
    const report = formatSmoke(failed);
    this.bus.emit({
      type: "review",
      task: task.title,
      by: "smoke",
      verdict: "changes",
      feedback: report.slice(0, 300),
    });
    this.bus.emit({
      type: "log",
      agent: task.assignee,
      level: "warn",
      text: `smoke check failed for "${task.title}" — sending back for rework`,
    });
    return report;
  }

  /** The draft's tier: the manager's pick, else — in senior style — light
   *  (the senior on the heavy tier catches what the draft misses). */
  private authorTier(task: Task): "heavy" | "light" | undefined {
    if (task.tier) return task.tier;
    return config.reviewStyle === "senior" && this.hasSeniorReview(task) ? "light" : undefined;
  }

  /** Senior style reviews every craft role; QA's own reports and the manager are exempt. */
  private hasSeniorReview(task: Task): boolean {
    if (config.reviewStyle !== "senior") return false;
    const role = (this.roles.get(task.assignee) ?? "").toLowerCase();
    return role !== "qa" && role !== "manager";
  }

  /** A fresh-context review by a senior of the author's role, on the heavy
   *  tier. Errors or no verdict count as approve, like any review. */
  private async seniorReview(
    worker: AgentLike,
    task: Task,
    role: string,
    goalText: string,
    tree: string,
    goalId: string,
  ): Promise<ReviewVerdict> {
    this.pendingReview = null;
    try {
      await this.awaitCapacity([this.manager?.id ?? "carol", task.assignee]);
      const project = await this.projectContext(tree, goalId);
      await worker.runTask(seniorReviewPrompt(task, role, goalText, project), tree, {
        tier: "heavy",
      });
    } catch {
      return { verdict: "approve" };
    }
    const result = this.pendingReview ?? { verdict: "approve" as const };
    this.pendingReview = null;
    return result;
  }

  /** One review turn. A reviewer that errors or never submits counts as approve. */
  private async runReview(
    reviewer: AgentLike,
    task: Task,
    goalText: string,
    tree: string,
    goalId?: string,
  ): Promise<ReviewVerdict> {
    this.pendingReview = null;
    try {
      await this.awaitCapacity([this.manager?.id ?? "carol", task.reviewedBy ?? reviewer.id]);
      const project = await this.projectContext(tree, goalId);
      await reviewer.runTask(reviewerPrompt(task, goalText, project), tree, {
        tier: config.reviewTier,
      });
    } catch {
      return { verdict: "approve" };
    }
    const result = this.pendingReview ?? { verdict: "approve" as const };
    this.pendingReview = null;
    return result;
  }

  /** A compact snapshot of the goal's project — file tree + SPEC/DESIGN text
   *  (+ `git diff --stat` for a review) — pre-loaded into worker/reviewer
   *  prompts so they don't burn a turn calling read_file. Never throws. */
  private async projectContext(tree: string, goalId?: string): Promise<string> {
    const parts: string[] = [];
    try {
      const files = listTree(path.join(tree, "projects"), tree, 60);
      if (files.length) parts.push(`Files:\n${files.join("\n")}`);
      for (const rel of files) {
        if (!/(?:^|\/)(SPEC|DESIGN)\.md$/i.test(rel)) continue;
        try {
          const txt = fs.readFileSync(path.join(tree, rel), "utf8").trim();
          if (txt)
            parts.push(
              `--- ${rel} ---\n${txt.slice(0, 2000)}${txt.length > 2000 ? "\n…(truncated)" : ""}`,
            );
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* no projects/ dir yet */
    }
    // reviews (they pass goalId) learn what the automatic checks already covered
    if (goalId) {
      const note = this.autoChecksNote();
      if (note) parts.push(note);
    }
    if (goalId && this.vcs) {
      try {
        const stat = await this.vcs.diffStat(goalId);
        if (stat) parts.push(`Changes in this task (git diff --stat):\n${stat}`);
      } catch {
        /* ignore */
      }
    }
    return parts.join("\n\n");
  }

  /** Run `tasks` one at a time — highest priority first, respecting dependsOn
   *  (`finished` carries succeeded titles across fix-up rounds). Returns the
   *  number of tasks that failed. */
  private async executeTasks(
    tasks: Task[],
    finished: Set<string>,
    goal: Goal,
    tree: string,
  ): Promise<number> {
    let failures = 0;
    const failed = new Set<string>(); // lowercased titles of tasks that failed or were skipped
    const pending = [...tasks];
    const blockedBy = (t: Task) => t.dependsOn?.find((d) => failed.has(d.toLowerCase()));
    const depsMet = (t: Task) => (t.dependsOn ?? []).every((d) => finished.has(d.toLowerCase()));

    while (pending.length) {
      const ready = pending.filter(depsMet);
      let task: Task;
      if (ready.length) {
        // best priority; ties keep queue order (filter + reduce are stable)
        task = ready.reduce((best, t) =>
          PRIORITY_RANK[t.priority ?? "normal"] < PRIORITY_RANK[best.priority ?? "normal"]
            ? t
            : best,
        );
      } else {
        // an unmet / missing / circular dependency — don't stall the goal
        task = pending[0];
        if (!blockedBy(task))
          this.bus.emit({
            type: "log",
            level: "warn",
            text: `"${task.title}" has unmet dependencies (${(task.dependsOn ?? []).join(", ")}) — running it anyway`,
          });
      }
      pending.splice(pending.indexOf(task), 1);

      // a failed dependency can't be satisfied — skip without spending a model turn
      const blocker = blockedBy(task);
      if (blocker) {
        task.status = "failed";
        task.result = `skipped: depends on "${blocker}", which failed`;
        this.emitTask(task);
        this.bus.emit({
          type: "log",
          level: "warn",
          text: `skipped "${task.title}": its dependency "${blocker}" failed`,
        });
        failed.add(task.title.toLowerCase());
        failures++;
        continue;
      }

      const ok = await this.runOneTask(task, goal.id, goal.text, tree);
      if (ok) finished.add(task.title.toLowerCase());
      else {
        failed.add(task.title.toLowerCase());
        failures++;
      }
      await this.checkIn(task);
    }
    return failures;
  }

  /** The manager's final acceptance review, with up to `finalReviewRounds`
   *  fix-up rounds on rejection. Returns the failure count it ends with:
   *  0 = accepted, >0 = fix tasks failed or the result is still rejected. */
  private async acceptGoal(goal: Goal, tree: string, finished: Set<string>): Promise<number> {
    const manager = this.manager!;
    for (let round = 1; ; round++) {
      this.bus.emit({ type: "board", task: "final review", by: manager.id, phase: "check" });
      const project = await this.projectContext(tree, goal.id);
      const v = await this.managerVerdict(
        finalReviewPrompt(goal.text, this.queue, project, round),
        tree,
      );
      this.bus.emit({
        type: "review",
        task: "final review",
        by: manager.id,
        verdict: v.verdict,
        feedback: v.feedback,
        suggestions: v.suggestions,
      });
      if (v.verdict === "approve") return 0;

      const findings = v.feedback || "the result does not meet the goal yet";
      if (round > config.finalReviewRounds) {
        this.bus.emit({
          type: "log",
          agent: manager.id,
          level: "error",
          text: `final review still rejects the result after ${round - 1} fix-up round(s) — not delivering`,
        });
        return 1;
      }

      this.bus.emit({
        type: "log",
        agent: manager.id,
        level: "warn",
        text: `final review: changes needed — planning fix-up round ${round}`,
      });
      const before = this.queue.length;
      this.acceptingTasks = true;
      try {
        await manager.runTask(fixPlanPrompt(goal.text, findings, this.teamDirectory()), tree);
      } finally {
        this.acceptingTasks = false;
        this.bus.emit({ type: "agent_state", agent: manager.id, state: "idle" });
      }
      const fixes = this.queue.slice(before);
      if (!fixes.length) {
        this.bus.emit({
          type: "log",
          level: "warn",
          text: "final review rejected the result but no fix-up tasks were assigned",
        });
        return 1;
      }
      const failed = await this.executeTasks(fixes, finished, goal, tree);
      if (failed) return failed;
    }
  }

  /** Run one goal: plan → execute tasks → review → merge. Returns false if
   *  the manager assigned nothing or any task failed. */
  private async runGoal(goal: Goal): Promise<boolean> {
    if (!this.manager) throw new Error("office has no team");
    this.goalUsage = new Map();
    this.recap = new RecapCollector(this.lastQuota);
    const goalStart = Date.now();
    let outcome: "done" | "failed" = "failed";
    try {
      this.queue = [];
      this.activeGoalText = goal.text;
      this.activeGoalId = goal.id;
      this.bus.emit({ type: "log", level: "info", text: `goal: ${goal.text}` });

      // isolated worktree for this goal (or the shared workspace if VCS is off)
      const tree = this.vcs
        ? await this.vcs.startGoal(goal.id, slugify(goal.text))
        : config.workspace;
      this.activeTree = tree;

      // 1. plan — seed the manager with what the office already knows
      this.acceptingTasks = true;
      const planContext = this.memory ? formatMemories(this.memory.blackboard(12)) : "";
      await this.manager.runTask(
        planningPrompt(goal.text, this.teamDirectory(), planContext),
        tree,
      );
      this.bus.emit({ type: "agent_state", agent: this.manager.id, state: "idle" });

      // 1b. if the manager hired specialists but queued them no work, prompt once more
      const idleHires = [...this.hired.keys()].filter(
        (id) => !this.queue.some((t) => t.assignee === id),
      );
      if (idleHires.length) {
        await this.manager.runTask(assignmentNudge(idleHires), tree);
        this.bus.emit({ type: "agent_state", agent: this.manager.id, state: "idle" });
      }

      // 1c. reviewers on the team but nothing set to be reviewed → prompt once
      if (this.hired.size > 0 && !this.queue.some((t) => t.reviewedBy)) {
        await this.manager.runTask(reviewNudge([...this.hired.keys()]), tree);
        this.bus.emit({ type: "agent_state", agent: this.manager.id, state: "idle" });
      }

      this.acceptingTasks = false; // planning window closed

      if (this.queue.length === 0) {
        this.bus.emit({
          type: "log",
          level: "warn",
          text: "goal failed: manager assigned no tasks",
        });
        await this.vcs?.abandonGoal(goal.id, config.keepFailedBranches);
        return false;
      }

      // 1c-bis. deterministic sanity check on the plan — warnings only, never blocks
      for (const w of validatePlan(this.queue, goal.text, this.workers.keys())) {
        this.bus.emit({ type: "log", level: "warn", text: `plan check: ${w}` });
      }

      // 1c-ter. a "verify" task by the reviewer of that same work is a second
      //         review — mark it covered instead of running it
      for (const t of redundantChecks(this.queue)) {
        t.status = "done";
        t.result = `not needed — ${t.assignee} already reviews this work as its reviewer`;
        this.emitTask(t);
        this.bus.emit({
          type: "log",
          agent: this.manager.id,
          level: "info",
          text: `skipped "${t.title}": ${t.assignee} already reviews that work`,
        });
      }

      // 1d. optional human gate on the plan before anything runs. Off by default;
      //     a rejection with feedback triggers a bounded re-plan, then proceeds.
      const wantApproval = this.planApprovalByGoal.get(goal.id) ?? config.planApproval === "ask";
      this.planApprovalByGoal.delete(goal.id);
      if (wantApproval) {
        for (let round = 1; ; round++) {
          const decision = await this.awaitPlanApproval(goal.id, round);
          if (decision.approved) break;
          if (round >= config.planApprovalMaxRounds) {
            this.bus.emit({
              type: "log",
              level: "warn",
              text: `plan rejected ${round}× — proceeding with the current plan`,
            });
            break;
          }
          this.bus.emit({
            type: "log",
            level: "info",
            text: `re-planning the goal: ${decision.feedback ?? "(no feedback given)"}`,
          });
          this.queue = [];
          this.acceptingTasks = true;
          await this.manager.runTask(
            `${planningPrompt(goal.text, this.teamDirectory(), planContext)}\n\n` +
              `The previous plan was REJECTED. Produce a revised plan addressing:\n` +
              `${decision.feedback ?? "make it better"}`,
            tree,
          );
          this.bus.emit({ type: "agent_state", agent: this.manager.id, state: "idle" });
          this.acceptingTasks = false;
          if (this.queue.length === 0) {
            this.bus.emit({
              type: "log",
              level: "warn",
              text: "re-plan produced no tasks — abandoning the goal",
            });
            await this.vcs?.abandonGoal(goal.id, config.keepFailedBranches);
            return false;
          }
        }
      }

      // 2. execute, sequentially — highest priority first, respecting dependsOn
      const finished = new Set<string>(); // lowercased titles of tasks that succeeded
      for (const t of this.queue) if (t.status === "done") finished.add(t.title.toLowerCase());
      let failures = await this.executeTasks(
        this.queue.filter((t) => t.status !== "done"),
        finished,
        goal,
        tree,
      );

      // 2b. the manager's acceptance check before delivery; a rejection buys
      //     bounded fix-up rounds, still rejected after those = the goal fails
      if (failures === 0 && this.managerReviewsGoal) {
        failures = await this.acceptGoal(goal, tree, finished);
      }

      // 3. status report — from the results by default (no model call)
      let report: string;
      if (config.statusReport === "llm") {
        const reviewContext = await this.recallBlock(goal.text);
        report = await this.manager.runTask(
          reviewPrompt(goal.text, this.queue, reviewContext),
          tree,
        );
        this.bus.emit({ type: "agent_state", agent: this.manager.id, state: "idle" });
      } else {
        report = plainReport(this.queue);
        this.bus.emit({
          type: "agent_message",
          agent: this.manager.id,
          target: "all",
          text: report,
        });
      }
      await this.memory?.remember({
        kind: "decision",
        agent: this.manager.id,
        text: `Goal "${goal.text}" (${failures ? `${failures} task(s) failed` : "ok"}) — ${report}`.slice(
          0,
          1000,
        ),
      });

      // 3b. reflection — every N goals, distil recent notes into durable insights
      this.goalsCompleted++;
      if (
        config.reflectEvery > 0 &&
        this.memory &&
        this.reflectChat &&
        this.goalsCompleted % config.reflectEvery === 0
      ) {
        try {
          const added = await this.memory.reflect(
            async (notes) =>
              parseLessons(
                await this.reflectChat!(reflectionPrompt(goal.text, formatMemories(notes))),
              ),
            { agent: this.manager.id },
          );
          if (added.length) {
            this.bus.emit({
              type: "log",
              level: "info",
              text: `reflection: recorded ${added.length} insight(s)`,
            });
          }
        } catch (err) {
          this.bus.emit({
            type: "log",
            level: "warn",
            text: `reflection skipped: ${(err as Error).message}`,
          });
        }
      }

      // 4. commit the goal — merge whatever succeeded, keep the branch if it failed
      if (this.vcs) {
        if (failures === 0) {
          const { merged, commit } = await this.vcs.finishGoal(goal.id, goal.text);
          if (merged) goal.commit = commit;
          else {
            // the work is fine but didn't reach main — that's not "done"
            failures++;
            this.bus.emit({
              type: "log",
              level: "error",
              text: "goal finished but could not be merged into main — its branch is kept for review",
            });
          }
        } else {
          this.bus.emit({
            type: "log",
            level: "warn",
            text: `goal had ${failures} failed task(s) — branch kept, not merged`,
          });
          await this.vcs.abandonGoal(goal.id, true);
        }
      }

      if (failures === 0) outcome = "done";
      return failures === 0;
    } finally {
      // also on an early return or a throw (e.g. the manager's provider is down
      // mid-plan): no stray planning window, no ghost hires holding desks
      this.acceptingTasks = false;
      this.activeGoalText = null;
      // 5. send the hired specialists home — the office is back to just the manager
      if (!config.keepHires) {
        for (const id of [...this.hired.keys()]) this.dismiss(id);
      }
      this.activeTree = null;
      this.activeGoalId = null;
      goal.usage = this.summariseUsage(Date.now() - goalStart);
      this.goalUsage = null;
      this.emitRecap(goal, outcome, Date.now() - goalStart);
    }
  }

  /** Build the goal's recap, save a Markdown copy (if enabled), and emit it. Never throws — a report must not fail a goal. */
  private emitRecap(goal: Goal, status: "done" | "failed", ms: number): void {
    const collector = this.recap;
    this.recap = null;
    if (!collector) return;
    try {
      const recap = collector.build({
        goalId: goal.id,
        text: goal.text,
        status,
        ms,
        commit: goal.commit,
        tasks: this.queue.map((t) => ({
          title: t.title,
          assignee: t.assignee,
          status: t.status,
          revisions: t.revisions,
          tier: t.tier,
          ...(t.status === "failed" && t.result ? { error: t.result.slice(0, 400) } : {}),
        })),
        roleOf: (id) => this.roles.get(id) ?? "",
        settings: {
          profile: config.profile,
          reviewStyle: config.reviewStyle,
          managerReview: config.managerReview,
          maxRevisions: config.maxRevisions,
        },
      });
      if (this.recapDir) {
        try {
          fs.mkdirSync(this.recapDir, { recursive: true });
          const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
          const file = path.join(this.recapDir, `${stamp}-${slugify(goal.text)}.md`);
          fs.writeFileSync(file, formatRecap(recap));
          recap.file = file;
        } catch {
          /* the event still carries everything */
        }
      }
      this.bus.emit(recap);
    } catch (err) {
      this.bus.emit({
        type: "log",
        level: "warn",
        text: `recap skipped: ${(err as Error).message}`,
      });
    }
  }
}

/** The end-of-goal status report, from the results — no model call. */
export function plainReport(tasks: Task[]): string {
  const done = tasks.filter((t) => t.status === "done").length;
  const line = (t: Task) => {
    const res = (t.result ?? "").replace(/\s+/g, " ").trim();
    const first = res.split(/(?<=[.!?])\s/)[0] ?? "";
    const tail = first ? ` — ${first.slice(0, 160)}` : "";
    return `${t.status === "done" ? "✓" : "✗"} ${t.title} (${t.assignee})${tail}`;
  };
  return [`${done}/${tasks.length} task(s) done.`, ...tasks.map(line)].join("\n");
}
