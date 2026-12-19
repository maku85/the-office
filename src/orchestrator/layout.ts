/**
 * Layout gate: load each HTML page a task produced in a real headless Chrome at
 * a few viewport widths and report what a reader would see broken — horizontal
 * scrolling, runtime errors, controls cut off the screen or stacked on top of
 * each other. Catches what reading the code can't (a CSS rule silently
 * overridden by a later one, a header too short for its button…).
 *
 * Isolation: pages run in Chrome's sandboxed renderer — a real security
 * boundary, unlike `node:vm` — with every network request blocked and a
 * throwaway profile. file:// pages can load their own sibling files only.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

export interface LayoutIssue {
  page: string;
  width: number;
  problems: string[];
}

export type LayoutChecker = (pages: string[], widths: number[]) => Promise<LayoutIssue[]>;

/** The Chrome / Chromium executable: OFFICE_CHROME, then the usual install paths. */
export function findChrome(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.OFFICE_CHROME) return env.OFFICE_CHROME;
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

/** HTML pages under `root` modified at or after `sinceMs` (max `cap`). */
export function changedPages(root: string, sinceMs: number, cap = 5): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= cap) return;
      if (e.name === ".git" || e.name === "node_modules" || e.name === ".office") continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.html?$/i.test(e.name)) {
        try {
          if (fs.statSync(p).mtimeMs >= sinceMs) out.push(p);
        } catch {
          /* gone */
        }
      }
    }
  };
  walk(root);
  return out;
}

/** Runs inside the page with the emulated device width `W`. Returns
 *  human-readable problems ([] = fine). Compares against `W`, not innerWidth:
 *  on a phone an over-wide page makes Chrome zoom out, so innerWidth grows to
 *  match the page and the overflow would hide from a naive check. */
const IN_PAGE = (deviceWidth: number) => `((W) => {
  const iw = Math.min(innerWidth, W), out = [];
  const name = (e) => {
    let s = e.tagName.toLowerCase();
    if (e.id) s += "#" + e.id;
    else if (typeof e.className === "string" && e.className.trim()) s += "." + e.className.trim().split(/\\s+/).slice(0, 2).join(".");
    const t = (e.innerText || e.value || e.getAttribute("aria-label") || "").trim().replace(/\\s+/g, " ");
    return t ? s + ' "' + t.slice(0, 30) + '"' : s;
  };
  // without it a phone lays the page out ~980px wide, whatever the CSS says
  if (W < 980 && !document.querySelector('meta[name="viewport"]'))
    out.push('no <meta name="viewport" content="width=device-width, initial-scale=1"> in <head> — phones render the page at desktop width; add it before changing any CSS');
  const sw = document.documentElement.scrollWidth;
  if (sw > iw + 1) {
    const wide = [...document.body.querySelectorAll("*")]
      .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.right > iw + 1; })
      .filter((e, _, all) => !all.some((o) => o !== e && o.contains(e)))
      .slice(0, 3).map(name);
    out.push("horizontal scroll: the page is " + sw + "px wide in a " + iw + "px viewport" + (wide.length ? " (sticking out: " + wide.join(", ") + ")" : ""));
  }
  const visible = (e) => {
    const r = e.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1 || r.bottom <= 0 || r.right <= 0) return false;
    const cs = getComputedStyle(e);
    return cs.visibility !== "hidden" && cs.display !== "none";
  };
  const controls = [...document.querySelectorAll("a[href],button,input:not([type=hidden]),select,textarea,[role=button]")].filter(visible).slice(0, 200);
  for (const c of controls) {
    const r = c.getBoundingClientRect();
    if (r.top < -1 && window.scrollY === 0) out.push("cut off at the top of the screen: " + name(c));
    else if (r.left < -1) out.push("cut off at the left edge: " + name(c));
    else if (r.right > iw + 1 && sw <= iw + 1) out.push("cut off at the right edge: " + name(c));
  }
  let overlaps = 0;
  for (let i = 0; i < controls.length && overlaps < 3; i++) {
    for (let j = i + 1; j < controls.length && overlaps < 3; j++) {
      const a = controls[i], b = controls[j];
      if (a.contains(b) || b.contains(a)) continue;
      const p = a.getBoundingClientRect(), q = b.getBoundingClientRect();
      const w = Math.min(p.right, q.right) - Math.max(p.left, q.left);
      const h = Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top);
      if (w <= 2 || h <= 2) continue;
      const smaller = Math.min(p.width * p.height, q.width * q.height);
      if (w * h > smaller * 0.25) { out.push("overlapping controls: " + name(a) + " and " + name(b)); overlaps++; }
    }
  }
  return out;
})(${deviceWidth})`;

interface Cdp {
  call(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  on(event: string, fn: (params: Record<string, unknown>) => void): void;
  close(): void;
}

function connect(url: string): Promise<Cdp> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map<number, (r: Record<string, unknown>) => void>();
    const listeners = new Map<string, Array<(p: Record<string, unknown>) => void>>();
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.id !== undefined) pending.get(msg.id)?.(msg.result ?? { error: msg.error });
      else for (const fn of listeners.get(msg.method) ?? []) fn(msg.params ?? {});
    });
    ws.on("error", reject);
    ws.on("open", () =>
      resolve({
        call: (method, params = {}) =>
          new Promise((r) => {
            pending.set(++id, r);
            ws.send(JSON.stringify({ id, method, params }));
          }),
        on: (event, fn) => listeners.set(event, [...(listeners.get(event) ?? []), fn]),
        close: () => ws.close(),
      }),
    );
  });
}

function launch(chrome: string, profile: string): Promise<{ proc: ChildProcess; port: number }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      chrome,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--mute-audio",
        "about:blank",
      ],
      {
        stdio: ["ignore", "ignore", "pipe"],
        // only what Chrome needs to start — no API keys in its environment
        env: { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
      },
    );
    let err = "";
    // a cold start on a CI runner already takes ~10 s; on timeout kill it, or the orphan keeps
    // this process alive (the caller never got `proc` to clean up)
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error("Chrome did not start in 30s"));
    }, 30_000);
    proc.stderr!.setEncoding("utf8");
    proc.stderr!.on("data", (chunk: string) => {
      err += chunk;
      const m = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(err);
      if (m) {
        clearTimeout(timer);
        resolve({ proc, port: Number(m[1]) });
      }
    });
    proc.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited (${code}) before it was ready`));
    });
  });
}

/** A {@link LayoutChecker} driving one headless Chrome for the whole batch. */
export function makeChromeLayoutChecker(chrome: string, timeoutMs = 60_000): LayoutChecker {
  return async (pages, widths) => {
    if (!pages.length) return [];
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "office-layout-"));
    let proc: ChildProcess | undefined;
    const killer = setTimeout(() => proc?.kill("SIGKILL"), timeoutMs);
    try {
      const started = await launch(chrome, profile);
      proc = started.proc;
      const targets = (await (
        await fetch(`http://127.0.0.1:${started.port}/json/list`)
      ).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
      const page = targets.find((t) => t.type === "page");
      if (!page) throw new Error("no page target in Chrome");
      const cdp = await connect(page.webSocketDebuggerUrl);
      let errors: string[] = [];
      cdp.on("Runtime.exceptionThrown", (p) => {
        const d = p.exceptionDetails as { exception?: { description?: string }; text?: string };
        errors.push((d.exception?.description ?? d.text ?? "error").split("\n")[0]);
      });
      cdp.on("Log.entryAdded", (p) => {
        const e = p.entry as { level: string; text: string; source: string };
        // our own network block shows up as console errors — not the page's fault
        if (e.level === "error" && e.source !== "network") errors.push(e.text.split("\n")[0]);
      });
      await cdp.call("Runtime.enable");
      await cdp.call("Log.enable");
      await cdp.call("Page.enable");
      await cdp.call("Network.enable");
      await cdp.call("Network.setBlockedURLs", {
        urls: ["http://*", "https://*", "ws://*", "wss://*"],
      });

      const issues: LayoutIssue[] = [];
      for (const file of pages) {
        for (const width of widths) {
          errors = [];
          await cdp.call("Emulation.setDeviceMetricsOverride", {
            width,
            height: 900,
            deviceScaleFactor: 1,
            mobile: width < 768,
          });
          const loaded = new Promise<void>((r) => {
            cdp.on("Page.loadEventFired", () => r());
            setTimeout(r, 5000);
          });
          await cdp.call("Page.navigate", { url: `file://${file}` });
          await loaded;
          await new Promise((r) => setTimeout(r, 400)); // let load-time scripts settle
          const res = (await cdp.call("Runtime.evaluate", {
            expression: IN_PAGE(width),
            returnByValue: true,
          })) as { result?: { value?: string[] } };
          const problems = [
            ...new Set(errors.map((e) => `script error: ${e.slice(0, 200)}`)),
            ...(res.result?.value ?? []),
          ];
          if (problems.length) issues.push({ page: file, width, problems });
        }
      }
      cdp.close();
      return issues;
    } finally {
      clearTimeout(killer);
      if (proc && proc.exitCode === null) {
        const exited = new Promise((r) => proc!.once("exit", r));
        proc.kill("SIGKILL");
        await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
      }
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      } catch {
        /* a temp dir — the OS cleans it up */
      }
    }
  };
}

/** Rework report, grouped by page: "✗ projects/x/index.html @ 360px — …". */
export function formatLayout(issues: LayoutIssue[], root: string): string {
  return issues
    .map(
      (i) =>
        `✗ ${path.relative(root, i.page)} at ${i.width}px wide:\n${i.problems.map((p) => `  - ${p}`).join("\n")}`,
    )
    .join("\n");
}
