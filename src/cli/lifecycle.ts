import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
export const STATE_DIR = path.join(ROOT, ".office-cli");
export const STATE_FILE = path.join(STATE_DIR, "state.json");
export const DEFAULT_PORT = 4317;

/** What `up` leaves behind so the other commands know which server to talk to. */
export interface ServerState {
  pid: number;
  port: number;
  workspace: string;
  log: string;
  startedAt: string;
  /** the script the process runs — used to make sure a pid is still our server */
  entry: string;
}

export function readState(file = STATE_FILE): ServerState | null {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8")) as ServerState;
    return s && typeof s.pid === "number" && typeof s.port === "number" ? s : null;
  } catch {
    return null;
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Is `pid` still the server we started? A stale state file could name a pid the
 *  system has handed to something else — never signal that. Where `ps` is not
 *  available the pid alone has to do. */
export function isOurServer(pid: number, entry: string): boolean {
  if (!alive(pid)) return false;
  try {
    const cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return cmd.includes(entry);
  } catch {
    return process.platform === "win32";
  }
}

/** The server state if its process is still there; a stale file is removed. */
export function liveState(file = STATE_FILE): ServerState | null {
  const s = readState(file);
  if (!s) return null;
  if (isOurServer(s.pid, s.entry)) return s;
  fs.rmSync(file, { force: true });
  return null;
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

/** The first free port from `from` upward. */
export async function freePort(from: number, tries = 25): Promise<number> {
  for (let p = from; p < from + tries; p++) if (await portFree(p)) return p;
  throw new Error(`no free port between ${from} and ${from + tries - 1}`);
}

export interface UpOptions {
  port?: number;
  /** default: a fresh throwaway directory */
  workspace?: string;
  /** extra environment for the server (OFFICE_PROFILE, OFFICE_MODEL_HEAVY, …) */
  env?: Record<string, string>;
  /** the server entry (tests start a fake one) */
  entry?: string;
  nodeArgs?: string[];
  stateFile?: string;
  logFile?: string;
  readyTimeoutMs?: number;
}

/** Start the office server in the background and wait until it answers. */
export async function up(opts: UpOptions = {}): Promise<ServerState> {
  const stateFile = opts.stateFile ?? STATE_FILE;
  const running = liveState(stateFile);
  if (running) {
    throw new Error(
      `an office is already running (pid ${running.pid}, port ${running.port}) — \`office down\` first`,
    );
  }
  const port = await freePort(opts.port ?? DEFAULT_PORT);
  const workspace = opts.workspace ?? fs.mkdtempSync(path.join(os.tmpdir(), "the-office-"));
  fs.mkdirSync(workspace, { recursive: true });
  const dir = path.dirname(stateFile);
  fs.mkdirSync(dir, { recursive: true });
  const log = opts.logFile ?? path.join(dir, "server.log");
  const out = fs.openSync(log, "w");

  const entry = opts.entry ?? path.join(ROOT, "src", "main.ts");
  const args = opts.nodeArgs ?? [
    "--env-file-if-exists=.env",
    "--experimental-strip-types",
    "--experimental-sqlite",
    "--no-warnings",
  ];
  const child = spawn(process.execPath, [...args, entry], {
    cwd: ROOT,
    detached: true,
    stdio: ["ignore", out, out],
    env: {
      ...process.env,
      // the demo goal would run unasked; a headless run starts empty
      OFFICE_AUTOTASK: "0",
      OFFICE_APPROVAL_TIMEOUT: process.env.OFFICE_APPROVAL_TIMEOUT ?? "5",
      ...opts.env,
      OFFICE_PORT: String(port),
      OFFICE_WORKSPACE: workspace,
    },
  });
  child.unref();
  fs.closeSync(out);
  if (!child.pid) throw new Error("the server did not start");

  const state: ServerState = {
    pid: child.pid,
    port,
    workspace,
    log,
    startedAt: new Date().toISOString(),
    entry,
  };
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

  const deadline = Date.now() + (opts.readyTimeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    if (!alive(child.pid)) {
      fs.rmSync(stateFile, { force: true });
      throw new Error(`the server exited at start-up — see ${log}\n${tail(log, 12)}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      if (res.ok) return state;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  await down({ stateFile });
  throw new Error(`the server did not answer in time — see ${log}\n${tail(log, 12)}`);
}

/** Stop the background server (SIGINT, then SIGKILL if it hangs). True if one was running. */
export async function down(opts: { stateFile?: string; graceMs?: number } = {}): Promise<boolean> {
  const stateFile = opts.stateFile ?? STATE_FILE;
  const s = liveState(stateFile);
  if (!s) return false;
  try {
    process.kill(s.pid, "SIGINT");
  } catch {
    /* already gone */
  }
  const deadline = Date.now() + (opts.graceMs ?? 10_000);
  while (Date.now() < deadline && alive(s.pid)) await new Promise((r) => setTimeout(r, 100));
  if (alive(s.pid)) {
    try {
      process.kill(s.pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  fs.rmSync(stateFile, { force: true });
  return true;
}

/** The "models (…) → manager: …" line the server prints at boot — what will do the work. */
export function modelsLine(log: string): string | null {
  try {
    return (
      fs
        .readFileSync(log, "utf8")
        .split("\n")
        .find((l) => l.startsWith("models ")) ?? null
    );
  } catch {
    return null;
  }
}

export function tail(file: string, lines: number): string {
  try {
    return fs.readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}
