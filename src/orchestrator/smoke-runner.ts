/**
 * Child-process entry for the smoke gate. Reads `{ root, since, expect }` as
 * JSON on stdin, prints the results as JSON on stdout. Started by
 * `smokeProjectIsolated` under Node's permission model, so agent-written page
 * scripts that break out of the `vm` shim still can't write anything, spawn
 * processes, or read outside the project.
 */
import { smokeProject } from "./smoke.ts";

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  const { root, since, expect } = JSON.parse(input);
  process.stdout.write(JSON.stringify(smokeProject(root, since, expect)));
});
