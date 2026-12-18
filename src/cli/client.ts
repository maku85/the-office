import WebSocket from "ws";
import type { ClientMessage, OfficeEvent } from "../shared/events.ts";
import { Board, type GoalSummary, formatEvent } from "./events.ts";

/** A connection to a running office, the same WebSocket the web UI uses. */
export interface Session {
  board: Board;
  /** the events the server replayed on connect */
  snapshot: OfficeEvent[];
  send(msg: ClientMessage): void;
  /** every event after the snapshot; returns an unsubscribe */
  onEvent(fn: (e: OfficeEvent) => void): () => void;
  close(): void;
}

export function connect(port: number, timeoutMs = 5000): Promise<Session> {
  return new Promise((resolve, reject) => {
    // no Origin header: a non-browser client, which the server accepts
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const board = new Board();
    const listeners = new Set<(e: OfficeEvent) => void>();
    let ready = false;
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`no office answered on port ${port} within ${timeoutMs / 1000}s`));
    }, timeoutMs);

    ws.on("message", (raw) => {
      let msg: OfficeEvent | { type: "snapshot"; events: OfficeEvent[] };
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === "snapshot") {
        for (const e of msg.events) board.observe(e);
        if (ready) return;
        ready = true;
        clearTimeout(timer);
        resolve({
          board,
          snapshot: msg.events,
          send: (m) => ws.send(JSON.stringify(m)),
          onEvent: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          close: () => ws.close(),
        });
        return;
      }
      board.observe(msg);
      for (const fn of [...listeners]) fn(msg);
    });
    ws.on("error", (err) => {
      clearTimeout(timer);
      if (!ready) reject(new Error(`cannot reach the office on port ${port}: ${err.message}`));
    });
  });
}

export interface RunOptions {
  timeoutMs: number;
  /** approve every approval request (default: deny, so nothing runs unattended) */
  allowApprovals?: boolean;
  /** approve a plan that waits for review (default: leave it for a human) */
  approvePlan?: boolean;
  onLine?: (line: string) => void;
}

export interface RunResult {
  summary: GoalSummary;
  timedOut: boolean;
}

/** Send a goal and follow it to its end (done / failed) or the timeout. */
export function runGoal(session: Session, text: string, opts: RunOptions): Promise<RunResult> {
  const goalText = text.trim();
  session.board.reset();
  return new Promise((resolve) => {
    const t0 = Date.now();
    let goalId: string | null = null;
    let finished = false;
    const finish = (timedOut: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      off();
      resolve({ summary: session.board.summary(), timedOut });
    };
    const timer = setTimeout(() => finish(true), opts.timeoutMs);
    const off = session.onEvent((e) => {
      const line = formatEvent(e);
      if (line)
        opts.onLine?.(`${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s ${line}`);
      if (e.type === "approval_request") {
        session.send({
          type: "approval_decision",
          requestId: e.requestId,
          approved: !!opts.allowApprovals,
        });
      } else if (e.type === "plan_review" && opts.approvePlan) {
        session.send({ type: "plan_decision", requestId: e.requestId, approved: true });
      } else if (e.type === "goal_update") {
        if (!goalId && e.text.trim() === goalText) goalId = e.goalId;
        if (goalId && e.goalId === goalId && (e.status === "done" || e.status === "failed")) {
          // let the trailing events (recap, usage) land
          setTimeout(() => finish(false), 150);
        }
      }
    });
    session.send({ type: "command", text: goalText });
  });
}
