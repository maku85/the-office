import path from "node:path";
import type { PermRule, PermRequest } from "./permissions.ts";

/** Commands refused outright, approval or not. */
export const SHELL_HARD_BLOCK: RegExp[] = [
  /\brm\s+-[a-z]*r/i,
  /\bmkfs\b/i,
  /\bdd\b\s+if=/i,
  /:\(\)\s*\{.*\}\s*;/, // fork bomb
  /\b(shutdown|reboot|halt)\b/i,
  />\s*\/dev\/(sd|disk|null\/)/i,
  /\b(curl|wget|fetch)\b[^|]*\|\s*(sh|bash|zsh)\b/i,
  /\bsudo\b/i,
];

/** Shell metacharacters — anything with these is never auto-allowed. */
const META = /[|;&`$><\n]|\$\(/;

/** Touch nothing on disk and print no secrets: always safe to auto-run.
 *  (Not `env` / `printenv`: they print API keys. Not `npm test`: it runs code.) */
const SHELL_SAFE = /^(pwd|whoami|date|hostname|uname|id|echo|node\s+(-v|--version))(\s|$)/;

/** Read-only git: auto-runs when no argument can reach outside the repo. */
const GIT_READ = /^git\s+(status|log|show|diff|rev-parse)(\s|$)/;

/** Git flags that read / write arbitrary paths or run configured programs. */
const GIT_DENY =
  /^(-c|-C|--no-index|--output.*|--ext-diff|--textconv|--git-dir.*|--work-tree.*|--exec-path.*|--config-env.*|--upload-pack.*|--receive-pack.*|--exec.*)$/;

/** Read files and nothing else: auto-run only if every path stays in the
 *  workspace. (No `sort -o`, `uniq in out`, `tree -o`, `file -C` or
 *  `rg --pre`: those write files or run programs.) */
const SHELL_READERS = /^(ls|cat|head|tail|wc|nl|grep|stat|cut|diff)(\s|$)/;

/** A short flag with no attached value (`-la`, `-n5`) or a long flag. An
 *  attached value (`-f/etc/x`) could smuggle a path past the checks. */
const PLAIN_FLAG = /^(-[a-zA-Z]+|-[a-zA-Z]?\d+|--[a-z][a-z0-9-]*)$/;

/** True if a simple command reads nothing outside `cwd`. */
export function commandStaysInside(cmd: string, cwd: string): boolean {
  if (META.test(cmd)) return false;
  for (const tok of cmd.split(/\s+/).slice(1)) {
    if (!tok) continue;
    if (tok.startsWith("-")) {
      if (!PLAIN_FLAG.test(tok)) return false;
      continue;
    }
    if (tok.includes("~") || tok.includes("..")) return false;
    if (path.isAbsolute(tok)) return false;
    const resolved = path.resolve(cwd, tok);
    if (resolved !== cwd && !resolved.startsWith(cwd + path.sep)) return false;
  }
  return true;
}

/** True if a read-only git command can't be pointed outside the repo. Revision
 *  syntax (`HEAD~1`, `main..dev`) is fine — git refuses paths outside the
 *  repository unless a denied flag (`--no-index`, `-C`, …) says otherwise. */
export function gitStaysInside(cmd: string): boolean {
  if (META.test(cmd)) return false;
  for (const tok of cmd.split(/\s+/).slice(2)) {
    if (!tok) continue;
    if (GIT_DENY.test(tok.split("=")[0]) || GIT_DENY.test(tok)) return false;
    if (path.isAbsolute(tok) || tok.startsWith("~")) return false;
  }
  return true;
}

function shellDecision(r: PermRequest): "allow" | "deny" | "ask" {
  const cmd = r.detail.trim();
  if (SHELL_HARD_BLOCK.some((re) => re.test(cmd))) return "deny";
  if (SHELL_SAFE.test(cmd) && !META.test(cmd)) return "allow";
  if (GIT_READ.test(cmd) && gitStaysInside(cmd)) return "allow";
  if (SHELL_READERS.test(cmd) && r.cwd && commandStaysInside(cmd, r.cwd)) return "allow";
  return "ask";
}

export const defaultRules: PermRule[] = [
  {
    name: "run_shell",
    match: (r) => (r.tool === "run_shell" ? shellDecision(r) : null),
  },
];
