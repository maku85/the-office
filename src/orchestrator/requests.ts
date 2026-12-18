import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Bus } from "./bus.ts";
import type { Memory } from "./memory.ts";
import type { RequestEvent, RequestKind, RequestStatus } from "../shared/events.ts";

const KINDS: RequestKind[] = ["tool", "access", "info", "process"];

export interface RequestLimits {
  /** open requests one agent may have at once */
  perAgent: number;
  /** open requests in total */
  total: number;
}

/** Strip control characters and cap the length: this text comes from a model. */
function clean(text: unknown, max: number): string {
  let out = "";
  for (const ch of String(text ?? "")) {
    const code = ch.charCodeAt(0);
    out += code < 32 || code === 127 ? " " : ch;
  }
  return out.replace(/\s+/g, " ").trim().slice(0, max);
}
const norm = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * What the agents would like from the human. A request is text and nothing
 * else — no tool is installed, no permission granted, no code run because an
 * agent asked. The human accepts, declines or marks it done, with an optional
 * reply that the asking agent finds in its memory afterwards.
 *
 * Guard rails: a request needs a title and a reason; the same thing asked twice
 * while open is one request (with every asker listed); each agent and the board
 * have a cap on open requests, so a stuck model cannot flood the human.
 * Persisted to a small JSON file so open requests survive a restart.
 */
export class RequestBoard {
  private items = new Map<string, RequestEvent>();
  private bus: Bus;
  private memory: Memory | null;
  private limits: RequestLimits;
  private file: string | null;

  constructor(
    bus: Bus,
    memory: Memory | null = null,
    limits: RequestLimits = { perAgent: 5, total: 20 },
    file: string | null = null,
  ) {
    this.bus = bus;
    this.memory = memory;
    this.limits = limits;
    this.file = file;
    this.load();
  }

  list(): RequestEvent[] {
    return [...this.items.values()];
  }

  /** Re-emit what is on the board so a fresh UI sees it. */
  replay(): void {
    for (const r of this.items.values()) this.bus.emit({ ...r });
  }

  /** An agent asks. Returns the text the agent sees. */
  submit(from: string, kindRaw: unknown, titleRaw: unknown, whyRaw: unknown): string {
    const kind = KINDS.includes(kindRaw as RequestKind) ? (kindRaw as RequestKind) : null;
    if (!kind) return `unknown kind "${clean(kindRaw, 20)}". Use one of: ${KINDS.join(", ")}.`;
    const title = clean(titleRaw, 120);
    const why = clean(whyRaw, 600);
    if (!title) return "a request needs a short title";
    if (!why) return "say why: what would this let you do that you cannot do now?";

    const open = this.list().filter((r) => r.status === "open");
    const same = open.find((r) => norm(r.title) === norm(title));
    if (same) {
      if (same.by.includes(from)) return `already requested (${same.id.slice(0, 6)}), still open`;
      same.by.push(from);
      this.touch(same);
      return `already requested by ${same.from}; added you to it (${same.id.slice(0, 6)})`;
    }
    if (open.filter((r) => r.from === from).length >= this.limits.perAgent) {
      return `you already have ${this.limits.perAgent} open requests — wait for an answer`;
    }
    if (open.length >= this.limits.total) {
      return "the request board is full — the human has not caught up yet";
    }
    const req: RequestEvent = {
      type: "request",
      id: randomUUID(),
      from,
      kind,
      title,
      why,
      status: "open",
      by: [from],
    };
    this.items.set(req.id, req);
    this.touch(req);
    return `request ${req.id.slice(0, 6)} sent to the human; carry on without it. Do not wait for the answer.`;
  }

  /** The human decides; a decided request can be decided again (accepted → done).
   *  Returns false for an unknown id or status. */
  decide(id: string, status: Exclude<RequestStatus, "open">, answerRaw?: unknown): boolean {
    const req = this.items.get(id);
    if (!req || !["accepted", "declined", "done"].includes(status)) return false;
    req.status = status;
    const answer = clean(answerRaw, 600);
    req.answer = answer || undefined;
    this.touch(req);
    // the asking agents find the outcome when they recall
    const note = `Request "${req.title}" was ${status}${answer ? `: ${answer}` : ""}.`;
    for (const agent of req.by) {
      void this.memory?.remember({ kind: "decision", agent, text: note, importance: 0.8 });
    }
    return true;
  }

  private touch(req: RequestEvent): void {
    this.save();
    this.bus.emit({ ...req, by: [...req.by] });
  }

  private save(): void {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.list(), null, 2));
      fs.renameSync(tmp, this.file);
    } catch {
      /* a request that cannot be saved still works for this session */
    }
  }

  private load(): void {
    if (!this.file) return;
    try {
      const rows = JSON.parse(fs.readFileSync(this.file, "utf8")) as RequestEvent[];
      for (const r of rows) {
        if (r && typeof r.id === "string" && KINDS.includes(r.kind) && Array.isArray(r.by)) {
          this.items.set(r.id, { ...r, type: "request" });
        }
      }
    } catch {
      /* no file yet, or unreadable: start empty */
    }
  }
}
