/** A tiny argv parser: `office <command> [positional…] [--flag] [--name value]`. */
export interface Parsed {
  cmd: string;
  args: string[];
  flags: Record<string, string | true | string[]>;
}

/** Flags that take a value; every other `--flag` is a switch. A flag given more
 *  than once keeps all its values (`--env A=1 --env B=2`). */
export function parseArgs(argv: string[], withValue: ReadonlySet<string>): Parsed {
  const out: Parsed = { cmd: "", args: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      let value: string | true = true;
      if (eq > 0) value = a.slice(eq + 1);
      else if (withValue.has(name) && i + 1 < argv.length) value = argv[++i];
      const prev = out.flags[name];
      if (prev === undefined) out.flags[name] = value;
      else out.flags[name] = [...(Array.isArray(prev) ? prev : [String(prev)]), String(value)];
    } else if (!out.cmd) out.cmd = a;
    else out.args.push(a);
  }
  return out;
}

export const flagStr = (p: Parsed, name: string): string | undefined => {
  const v = p.flags[name];
  const one = Array.isArray(v) ? v[v.length - 1] : v;
  return typeof one === "string" ? one : undefined;
};
export const flagList = (p: Parsed, name: string): string[] => {
  const v = p.flags[name];
  if (v === undefined || v === true) return [];
  return Array.isArray(v) ? v : [v];
};
export const flagOn = (p: Parsed, name: string): boolean => p.flags[name] !== undefined;
