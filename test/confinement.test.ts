// Regression tests for every way agent output could reach outside the workspace.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { writeFile, readFile, editFile, appendFile } from "../src/tools/filesystem.ts";
import { smokeProjectIsolated } from "../src/orchestrator/smoke.ts";
import { originAllowed } from "../src/server.ts";
import type { ToolContext } from "../src/tools/index.ts";
import { nullBus, tmpDir } from "./helpers.ts";

async function setup() {
  const root = await tmpDir("conf");
  const ws = path.join(root, "ws");
  const outside = path.join(root, "outside");
  await fs.mkdir(path.join(ws, "projects", "p"), { recursive: true });
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "secret.txt"), "TOP SECRET");
  const ctx: ToolContext = {
    agent: "bob",
    bus: nullBus,
    broker: {} as ToolContext["broker"],
    workspace: ws,
    writeRoots: ["projects/"],
  };
  return { ws, outside, ctx };
}

test("a symlinked FILE pointing outside can't be read, written, edited or appended", async () => {
  const { ws, outside, ctx } = await setup();
  await fs.symlink(path.join(outside, "secret.txt"), path.join(ws, "projects", "p", "link.txt"));
  const p = "projects/p/link.txt";
  await assert.rejects(() => readFile.run({ path: p }, ctx), /escapes the workspace via symlink/);
  await assert.rejects(() => writeFile.run({ path: p, content: "x" }, ctx), /escapes/);
  await assert.rejects(() => appendFile.run({ path: p, content: "x" }, ctx), /escapes/);
  await assert.rejects(() => editFile.run({ path: p, find: "TOP", replace: "x" }, ctx), /escapes/);
  assert.equal(await fs.readFile(path.join(outside, "secret.txt"), "utf8"), "TOP SECRET");
});

test("a dangling symlink can't be used to create a file outside", async () => {
  const { ws, outside, ctx } = await setup();
  await fs.symlink(path.join(outside, "new.txt"), path.join(ws, "projects", "p", "dangling"));
  await assert.rejects(
    () => writeFile.run({ path: "projects/p/dangling", content: "x" }, ctx),
    /dangling symlink/,
  );
  assert.equal(existsSync(path.join(outside, "new.txt")), false);
});

test("a symlink that stays inside the workspace still works", async () => {
  const { ws, ctx } = await setup();
  await fs.writeFile(path.join(ws, "projects", "p", "real.md"), "ok");
  await fs.symlink(
    path.join(ws, "projects", "p", "real.md"),
    path.join(ws, "projects", "p", "alias.md"),
  );
  assert.equal(await readFile.run({ path: "projects/p/alias.md" }, ctx), "ok");
});

test("nothing can be written inside a .git directory, whatever the case", async () => {
  const { ctx } = await setup();
  for (const p of [
    "projects/p/.git/config",
    "projects/p/.git/hooks/pre-commit",
    "projects/p/.GIT/config",
    "projects/../projects/p/.git/HEAD",
  ]) {
    await assert.rejects(() => writeFile.run({ path: p, content: "x" }, ctx), /\.git/, p);
  }
  // .gitignore / .github are ordinary files
  await writeFile.run({ path: "projects/p/.gitignore", content: "node_modules\n" }, ctx);
  await writeFile.run({ path: "projects/p/.github/workflows/ci.yml", content: "on: push\n" }, ctx);
});

test("smoke gate: a page script that breaks out of the vm can't write, read outside or run commands", async () => {
  const { ws, outside } = await setup();
  const target = path.join(outside, "pwned.txt");
  const page = `<!doctype html><html><body><script>
    const P = URL.constructor("return process")();
    const r = [];
    try { P.getBuiltinModule("fs").writeFileSync(${JSON.stringify(target)}, "x"); r.push("WROTE"); } catch (e) { r.push(e.code); }
    try { P.getBuiltinModule("fs").readFileSync(${JSON.stringify(path.join(outside, "secret.txt"))}); r.push("READ"); } catch (e) { r.push(e.code); }
    try { P.getBuiltinModule("child_process").execSync("true"); r.push("EXEC"); } catch (e) { r.push(e.code); }
    r.push("env=" + Object.keys(P.env).filter((k) => /KEY|TOKEN/.test(k)).length);
    throw new Error(r.join(","));
  </script></body></html>`;
  await fs.writeFile(path.join(ws, "projects", "p", "index.html"), page);
  const [res] = await smokeProjectIsolated(ws);
  assert.equal(existsSync(target), false, "no file written outside");
  assert.equal(res.ok, false);
  assert.match(res.errors.join(" "), /ERR_ACCESS_DENIED,ERR_ACCESS_DENIED,ERR_ACCESS_DENIED,env=0/);
});

test("smoke gate still passes a clean page in isolation", async () => {
  const { ws } = await setup();
  await fs.writeFile(
    path.join(ws, "projects", "p", "index.html"),
    `<!doctype html><html><body><canvas id="c"></canvas><script>
      const ctx = document.getElementById("c").getContext("2d");
      addEventListener("keydown", () => {});
    </script></body></html>`,
  );
  const [res] = await smokeProjectIsolated(ws, 0, { canvas: true });
  assert.equal(res.ok, true, res.errors.join("; "));
});

test("WebSocket origin: only the office's own page (or a non-browser client)", () => {
  assert.equal(originAllowed(undefined, "127.0.0.1", 4317), true, "CLI / scripts send no Origin");
  assert.equal(originAllowed("http://localhost:4317", "127.0.0.1", 4317), true);
  assert.equal(originAllowed("http://127.0.0.1:4317", "127.0.0.1", 4317), true);
  assert.equal(originAllowed("https://evil.example", "127.0.0.1", 4317), false);
  assert.equal(originAllowed("http://localhost:3000", "127.0.0.1", 4317), false, "other local app");
  assert.equal(originAllowed("null", "127.0.0.1", 4317), false, "sandboxed iframe / file://");
});
