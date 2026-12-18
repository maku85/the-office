import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan } from "../src/orchestrator/planlint.ts";

test("a clean plan produces no warnings", () => {
  const w = validatePlan(
    [
      { title: "write SPEC", assignee: "analyst" },
      {
        title: "build the app",
        assignee: "developer",
        reviewedBy: "qa",
        dependsOn: ["write SPEC"],
      },
    ],
    "build a small web app",
    ["analyst", "developer", "qa"],
  );
  assert.deepEqual(w, []);
});

test("flags an unknown assignee", () => {
  const w = validatePlan([{ title: "t", assignee: "ghost" }], "note something down", ["bob"]);
  assert.deepEqual(w, ['task "t" is assigned to "ghost", who is not on the team']);
});

test("flags reviewedBy == assignee", () => {
  const w = validatePlan([{ title: "t", assignee: "bob", reviewedBy: "bob" }], "x", ["bob"]);
  assert.ok(w.some((s) => /reviewedBy == assignee/.test(s)));
});

test("flags duplicate titles (case-insensitive)", () => {
  const w = validatePlan(
    [
      { title: "Build It", assignee: "bob" },
      { title: "build it", assignee: "bob" },
    ],
    "x",
    ["bob"],
  );
  assert.ok(w.some((s) => /duplicate task title/.test(s)));
});

test("flags a dependsOn that names no task in the plan", () => {
  const w = validatePlan([{ title: "build", assignee: "bob", dependsOn: ["the spec"] }], "x", [
    "bob",
  ]);
  assert.ok(w.some((s) => /dependsOn "the spec"/.test(s)));
});

test("flags a build goal with no developer task", () => {
  const w = validatePlan([{ title: "write docs", assignee: "writer" }], "build a snake game", [
    "writer",
  ]);
  assert.ok(w.some((s) => /no task went to a developer/.test(s)));
});

test("a non-build goal is not expected to have a developer task", () => {
  const w = validatePlan(
    [{ title: "research options", assignee: "researcher" }],
    "compare three approaches and write notes",
    ["researcher"],
  );
  assert.deepEqual(w, []);
});

test("redundantChecks: a 'verify' task by the reviewer of that work is a second review", async () => {
  const { redundantChecks } = await import("../src/orchestrator/planlint.ts");
  const build = { title: "Build landing", assignee: "developer", reviewedBy: "qa" };
  const spec = { title: "SPEC e DESIGN", assignee: "designer" };
  // depends on the build qa already reviews → redundant
  const verify = { title: "Verifica QA landing", assignee: "qa", dependsOn: ["Build landing"] };
  assert.deepEqual(redundantChecks([spec, build, verify]), [verify]);
  // no dependsOn: redundant only if qa reviews every other task
  const loose = { title: "QA check", assignee: "qa" };
  assert.deepEqual(redundantChecks([build, loose]), [loose]);
  // SPEC / DESIGN are the yardstick, not work to check: depending on them changes nothing
  assert.deepEqual(redundantChecks([spec, build, loose]), [loose]);
  const vsSpec = {
    title: "QA review of build against SPEC",
    assignee: "qa",
    dependsOn: ["SPEC e DESIGN", "Build landing"],
  };
  assert.deepEqual(redundantChecks([spec, build, vsSpec]), [vsSpec]);
  // other unreviewed work (a README) still keeps the QA task
  const readme = { title: "README", assignee: "writer" };
  assert.deepEqual(
    redundantChecks([spec, build, readme, loose]),
    [],
    "qa doesn't review the README",
  );
  // work nobody reviews still gets its QA task; non-check titles are never dropped
  assert.deepEqual(
    redundantChecks([
      { title: "Build", assignee: "dev" },
      { title: "Test plan", assignee: "qa", dependsOn: ["Build"] },
    ]),
    [],
  );
  assert.deepEqual(
    redundantChecks([
      build,
      { title: "Write REVIEW.md template", assignee: "writer", dependsOn: ["Build landing"] },
    ]),
    [],
    "only the reviewer's own task counts",
  );
});
