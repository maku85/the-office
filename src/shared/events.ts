/**
 * The event contract between the agent engine and the office visualisation.
 *
 * The engine only ever emits these; it has no idea it is being drawn as
 * pixel-art people. The UI is free to interpret them however it likes.
 */

export type AgentId = string;

export type AgentState = "idle" | "thinking" | "working" | "waiting" | "blocked" | "done";

export interface AgentRegisteredEvent {
  type: "agent_registered";
  agent: AgentId;
  role: string;
  /** Where this agent sits in the office (desk id understood by the UI). */
  desk: string;
  /** Provider/model label, e.g. `ollama:qwen3:8b`. */
  model?: string;
}

export interface AgentModelEvent {
  type: "agent_model";
  agent: AgentId;
  /** the model now serving this agent (bare id, e.g. `qwen3:8b`) */
  model: string;
  /** why it changed: a failover chain moved on (budget / quota / error), or
   *  the task runs on another tier (the manager's pick, or a rework escalation) */
  reason: "budget" | "quota" | "error" | "tier";
}

export interface AgentStateEvent {
  type: "agent_state";
  agent: AgentId;
  state: AgentState;
  /** Short label of what the agent is doing right now. */
  task?: string;
  /** 0..1, when the agent chooses to self-report. */
  progress?: number;
}

export interface AgentMessageEvent {
  type: "agent_message";
  agent: AgentId;
  target?: AgentId | "all";
  text: string;
}

export interface ToolCallEvent {
  type: "tool_call";
  agent: AgentId;
  tool: string;
  args: unknown;
  callId: string;
}

export interface ToolResultEvent {
  type: "tool_result";
  agent: AgentId;
  tool: string;
  callId: string;
  ok: boolean;
  summary: string;
}

export interface ApprovalRequestEvent {
  type: "approval_request";
  agent: AgentId;
  requestId: string;
  action: string;
  detail: string;
}

export interface ApprovalResolvedEvent {
  type: "approval_resolved";
  requestId: string;
  approved: boolean;
}

export interface LogEvent {
  type: "log";
  agent?: AgentId;
  level: "info" | "warn" | "error";
  text: string;
}

export type TaskStatus = "queued" | "active" | "reviewing" | "revision" | "done" | "failed";

export interface TaskUpdateEvent {
  type: "task_update";
  taskId: string;
  title: string;
  assignee: AgentId;
  status: TaskStatus;
  result?: string;
  /** low · normal · high — drives execution order within a goal */
  priority?: "low" | "normal" | "high";
  /** titles of tasks that must finish first */
  dependsOn?: string[];
  /** model tier the manager picked for this task (unset = the role's default) */
  tier?: "heavy" | "light";
  /** the goal this task belongs to */
  goalId?: string;
  /** teammate who checks it before it counts */
  reviewedBy?: AgentId;
  /** rework cycles so far */
  revisions?: number;
}

export interface ReviewEvent {
  type: "review";
  task: string;
  by: AgentId;
  verdict: "approve" | "changes";
  /** blocking problems — a numbered "what — where" list, present on "changes" */
  feedback?: string;
  /** non-blocking nice-to-haves — recorded but never sent back for rework */
  suggestions?: string;
}

export interface QuestionEvent {
  type: "question";
  from: AgentId;
  text: string;
}

export interface SkillUseEvent {
  type: "skill_use";
  agent: AgentId;
  skill: string;
  found: boolean;
}

export interface BoardEvent {
  type: "board";
  task: string;
  by: AgentId;
  /** post: manager pins a card · claim: worker takes it · done: worker finishes · check: manager glances */
  phase: "post" | "claim" | "done" | "check";
}

export interface AnswerEvent {
  type: "answer";
  to: AgentId;
  text: string;
}

export interface GoalUpdateEvent {
  type: "goal_update";
  goalId: string;
  text: string;
  status: TaskStatus;
  /** short merge commit, once the goal is merged into main */
  commit?: string;
  /** cumulative model usage for the goal, present on the terminal update.
   *  `byModel` is only set when more than one model contributed (a failover). */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    ms: number;
    costUsd?: number;
    byModel?: Record<string, { inputTokens: number; outputTokens: number }>;
  };
}

/** One agent's model spend for a single task/turn-loop. */
export interface UsageEvent {
  type: "usage";
  agent: AgentId;
  /** provider label, e.g. `cloud:gemini-2.5-flash` */
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** the part of `inputTokens` read from the prompt cache */
  cachedInputTokens?: number;
  /** estimated $ for the task, when the model has a known price */
  costUsd?: number;
  /** wall-clock for the task */
  ms: number;
  /** model turns taken */
  turns: number;
}

/** Subscription quota as Claude Code last reported it (utilization 0..1,
 *  resetsAt in unix seconds). */
export interface QuotaEvent {
  type: "quota";
  source: "claude-code";
  status: string;
  fiveHour?: { utilization: number; resetsAt: number };
  sevenDay?: { utilization: number; resetsAt: number };
}

/** End-of-goal report: who worked on it, on which models, for how long, with
 *  how many tokens and at what cost. Emitted once per goal, done or failed. */
export interface GoalRecapEvent {
  type: "goal_recap";
  goalId: string;
  text: string;
  status: "done" | "failed";
  /** wall-clock for the whole goal */
  ms: number;
  commit?: string;
  /** where the Markdown copy was saved, if it was */
  file?: string;
  /** the settings the goal ran with — labels A/B comparisons */
  settings?: {
    profile: string;
    reviewStyle: "peer" | "senior";
    managerReview: string;
    maxRevisions: number;
  };
  totals: {
    agents: number;
    models: number;
    /** agent runs (one per task attempt, review, check-in, answer…) */
    runs: number;
    turns: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    /** absent when no model used had a known price */
    costUsd?: number;
  };
  agents: Array<{
    agent: AgentId;
    role: string;
    /** provider labels this agent ran on */
    models: string[];
    runs: number;
    turns: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    costUsd?: number;
    /** summed run time (active, not wall-clock) */
    ms: number;
    tasksDone: number;
    tasksFailed: number;
  }>;
  models: Array<{
    model: string;
    agents: AgentId[];
    runs: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    costUsd?: number;
  }>;
  tasks: Array<{
    title: string;
    assignee: AgentId;
    status: TaskStatus;
    revisions: number;
    tier?: "heavy" | "light";
    /** why it failed (the task's last error / gate report), failed tasks only */
    error?: string;
  }>;
  reviews: { approved: number; changesRequested: number };
  /** Claude subscription utilization (0..1) before → after, for Claude Code runs */
  quota?: {
    fiveHour: { start?: number; end?: number };
    sevenDay: { start?: number; end?: number };
  };
}

/** One model turn of an agent — what the agent card shows live. */
export interface AgentTurnEvent {
  type: "agent_turn";
  agent: AgentId;
  /** provider label, e.g. `anthropic:claude-sonnet-5-5` */
  model: string;
  /** 1-based turn within the current task */
  turn: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  /** estimated $ of this turn; absent when the model has no known price */
  costUsd?: number;
  /** reasoning trace / summary, when the model exposes one (capped) */
  thinking?: string;
  /** the visible text the model wrote this turn (capped) */
  text?: string;
  /** running totals for this agent since the office started */
  total: { inputTokens: number; outputTokens: number; costUsd?: number; turns: number };
}

export interface AgentDismissedEvent {
  type: "agent_dismissed";
  agent: AgentId;
}

export interface CooldownEvent {
  type: "cooldown";
  active: boolean;
  reason: string;
  /** agents that stay working (manager + the current worker) */
  keep: AgentId[];
}

export type ThermalState = "nominal" | "fair" | "serious" | "critical";

export interface SystemStatsEvent {
  type: "system";
  cpu: number; // %
  cores: number;
  load: [number, number, number];
  memUsedMB: number;
  memTotalMB: number;
  procRssMB: number;
  swapUsedMB: number | null;
  swapTotalMB: number | null;
  tempC: number | null;
  /** macOS thermal pressure (no sudo needed, unlike a °C reading); null elsewhere */
  thermal: ThermalState | null;
  models: Array<{ name: string; sizeMB: number; vramMB: number }>;
  platform: string;
  uptimeS: number;
}

/** A short gathering: the UI sends these avatars to the meeting room. */
export interface MeetingEvent {
  type: "meeting";
  participants: AgentId[];
  topic: string;
  /** When set, the meeting lasts until a `meeting_end` with the same id (the UI
   *  still lets go after a safety cap). Without it: a short huddle. */
  id?: string;
}

/** The meeting `id` is over: its participants head back to their desks. */
export interface MeetingEndEvent {
  type: "meeting_end";
  id: string;
}

export type MemoryKind = "fact" | "decision" | "note" | "insight";

export interface PlanReviewEvent {
  type: "plan_review";
  goalId: string;
  requestId: string;
  /** 1-based; > 1 means the previous plan was rejected and this is a re-plan */
  round: number;
  tasks: Array<{
    title: string;
    assignee: string;
    priority?: "low" | "normal" | "high";
    dependsOn?: string[];
    reviewedBy?: string;
    tier?: "heavy" | "light";
  }>;
}

export interface PlanResolvedEvent {
  type: "plan_resolved";
  requestId: string;
  approved: boolean;
}

export interface MemoryNoteEvent {
  type: "memory_note";
  id: number;
  kind: MemoryKind;
  agent?: AgentId;
  text: string;
}

export type OfficeEvent =
  | AgentRegisteredEvent
  | AgentModelEvent
  | AgentStateEvent
  | AgentMessageEvent
  | ToolCallEvent
  | ToolResultEvent
  | ApprovalRequestEvent
  | ApprovalResolvedEvent
  | LogEvent
  | TaskUpdateEvent
  | ReviewEvent
  | QuestionEvent
  | AnswerEvent
  | SkillUseEvent
  | BoardEvent
  | GoalUpdateEvent
  | UsageEvent
  | AgentTurnEvent
  | QuotaEvent
  | GoalRecapEvent
  | AgentDismissedEvent
  | SystemStatsEvent
  | CooldownEvent
  | MeetingEvent
  | MeetingEndEvent
  | PlanReviewEvent
  | PlanResolvedEvent
  | MemoryNoteEvent
  | RequestEvent;

/** Sent once when a UI client connects, so it can catch up. */
export interface SnapshotMessage {
  type: "snapshot";
  events: OfficeEvent[];
}

export type ServerMessage = OfficeEvent | SnapshotMessage;

/* ---- messages the UI sends back ---- */

export interface ApprovalDecisionMessage {
  type: "approval_decision";
  requestId: string;
  approved: boolean;
  /** approve/deny this action for the rest of the session without asking again */
  remember?: boolean;
}

export interface CommandMessage {
  type: "command";
  text: string;
  /** opt this one goal into the plan-approval gate (see OFFICE_PLAN_APPROVAL) */
  planApproval?: boolean;
}

export interface UndoGoalMessage {
  type: "undo_goal";
  goalId: string;
}

export type RequestKind = "tool" | "access" | "info" | "process";
export type RequestStatus = "open" | "accepted" | "declined" | "done";

/** An agent asks the human for something it cannot give itself: a new tool, an
 *  access or a piece of information only they have, a change to how work is done.
 *  Text only — nothing in the office acts on a request; the human decides. */
export interface RequestEvent {
  type: "request";
  id: string;
  /** the agent that asked first */
  from: AgentId;
  kind: RequestKind;
  title: string;
  why: string;
  status: RequestStatus;
  /** the human's reply, once decided */
  answer?: string;
  /** every agent that asked for the same thing, `from` included */
  by: AgentId[];
}

export interface RequestDecisionMessage {
  type: "request_decision";
  id: string;
  status: Exclude<RequestStatus, "open">;
  answer?: string;
}

export interface PlanDecisionMessage {
  type: "plan_decision";
  requestId: string;
  approved: boolean;
  /** what to change, when rejecting — fed back into a re-planning turn */
  feedback?: string;
}

export type ClientMessage =
  | ApprovalDecisionMessage
  | CommandMessage
  | UndoGoalMessage
  | PlanDecisionMessage
  | RequestDecisionMessage;
