/**
 * Drive the office from the command line: `pnpm office <command>` — start the
 * server in the background, send goals, answer approvals and requests, watch.
 * `pnpm office help` lists the commands. The logic lives in src/cli/.
 */
import { run } from "../src/cli/main.ts";

const code = await run(process.argv.slice(2), {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
});
process.exit(code);
