import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkExpect,
  loadSuite,
  parseVariant,
  summarize,
  type RunSummary,
} from "../scripts/bench-lib.ts";
import { tmpDir } from "./helpers.ts";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test("bench: the shipped suite loads, ids unique, every goal has output checks", () => {
  const suite = loadSuite(path.join(ROOT, "scripts/bench-suite.json"));
  assert.ok(suite.length >= 3);
  for (const g of suite) assert.ok(g.expect?.length, `${g.id} has no checks`);
});

test("bench: loadSuite rejects a malformed or duplicated goal", async () => {
  const dir = await tmpDir("bench-suite");
  const write = (v: unknown) => {
    const f = path.join(dir, "s.json");
    fs.writeFileSync(f, JSON.stringify(v));
    return f;
  };
  assert.throws(() => loadSuite(write([])), /non-empty/);
  assert.throws(() => loadSuite(write([{ id: "a" }])), /"id" and "goal"/);
  assert.throws(
    () =>
      loadSuite(
        write([
          { id: "a", goal: "x" },
          { id: "a", goal: "y" },
        ]),
      ),
    /duplicate/,
  );
});

test("bench: parseVariant reads 'name' and 'name:K=V,K=V'", () => {
  assert.deepEqual(parseVariant("base"), { name: "base", env: {} });
  assert.deepEqual(parseVariant("esc:OFFICE_ESCALATE=top, OFFICE_MAX_REVISIONS=2"), {
    name: "esc",
    env: { OFFICE_ESCALATE: "top", OFFICE_MAX_REVISIONS: "2" },
  });
  assert.throws(() => parseVariant(":A=1"), /missing a name/);
  assert.throws(() => parseVariant("x:oops"), /not K=V/);
});

test("bench: checkExpect — missing file, missing text (case-insensitive), path escape", async () => {
  const ws = await tmpDir("bench-ws");
  fs.mkdirSync(path.join(ws, "projects/a"), { recursive: true });
  fs.writeFileSync(
    path.join(ws, "projects/a/index.html"),
    "<h1>Hello Office</h1><BUTTON>t</BUTTON>",
  );
  assert.deepEqual(
    checkExpect(ws, [{ file: "projects/a/index.html", contains: ["hello office", "<button"] }]),
    [],
  );
  assert.deepEqual(
    checkExpect(ws, [
      { file: "projects/a/index.html", contains: ["<form"] },
      { file: "projects/b/x.js" },
      { file: "../outside.txt" },
    ]),
    [
      'projects/a/index.html: no "<form"',
      "projects/b/x.js: missing",
      "../outside.txt: outside the workspace",
    ],
  );
});

test("bench: summarize — per goal × variant, medians, verified ≤ done, an 'all' row per variant", () => {
  const run = (goal: string, variant: string, over: Partial<RunSummary>): RunSummary => ({
    goal,
    variant,
    outcome: "done",
    verified: true,
    gateFails: 0,
    ...over,
  });
  const rows = summarize([
    run("hello", "a", { ms: 100, inTok: 10 }),
    run("hello", "a", { ms: 300, inTok: 30, verified: false }),
    run("hello", "b", { outcome: "failed", verified: false, gateFails: 2 }),
    run("form", "a", { ms: 50, quotaPts: 3 }),
  ]);
  const at = (g: string, v: string) => rows.find((r) => r.goal === g && r.variant === v)!;
  assert.deepEqual(
    [at("hello", "a").runs, at("hello", "a").done, at("hello", "a").verified, at("hello", "a").ms],
    [2, 2, 1, 200],
  );
  assert.deepEqual(
    [at("hello", "b").done, at("hello", "b").gates, at("hello", "b").ms],
    [0, 2, undefined],
  );
  assert.equal(
    rows.find((r) => r.goal === "form" && r.variant === "b"),
    undefined,
    "no empty rows",
  );
  assert.deepEqual([at("all", "a").runs, at("all", "a").quota, at("all", "a").ms], [3, 3, 100]);
});
