import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {
  changedPages,
  findChrome,
  formatLayout,
  makeChromeLayoutChecker,
  type LayoutChecker,
} from "../src/orchestrator/layout.ts";
import { Office } from "../src/orchestrator/office.ts";
import type { AgentLike } from "../src/agents/agent.ts";
import { config } from "../src/config.ts";
import { pastClockTick, recordingBus, tick, tmpDir, until } from "./helpers.ts";

test("changedPages: only HTML touched since the cutoff, skipping .git / node_modules", async () => {
  const dir = await tmpDir("layout");
  await fs.mkdir(path.join(dir, "projects", "a"), { recursive: true });
  await fs.mkdir(path.join(dir, "node_modules", "x"), { recursive: true });
  await fs.writeFile(path.join(dir, "projects", "a", "old.html"), "<p>");
  const cutoff = Date.now() + 50;
  await new Promise((r) => setTimeout(r, 80));
  await fs.writeFile(path.join(dir, "projects", "a", "index.html"), "<p>");
  await fs.writeFile(path.join(dir, "projects", "a", "notes.md"), "x");
  await fs.writeFile(path.join(dir, "node_modules", "x", "index.html"), "<p>");
  assert.deepEqual(
    changedPages(dir, cutoff).map((p) => path.relative(dir, p)),
    ["projects/a/index.html"],
  );
});

test("formatLayout groups problems per page and width, relative to the tree", () => {
  const out = formatLayout(
    [{ page: "/t/projects/a/index.html", width: 360, problems: ["horizontal scroll", "x"] }],
    "/t",
  );
  assert.equal(out, "✗ projects/a/index.html at 360px wide:\n  - horizontal scroll\n  - x");
});

/** Office with one worker that writes a page each run. */
async function officeWith(checker: LayoutChecker) {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const dir = await tmpDir("layout-office");
  const prevWs = config.workspace;
  const prevSmoke = config.smoke;
  config.workspace = dir;
  // these test the layout gate: the real smoke child would only add seconds on a CI runner
  config.smoke = false;
  office.enableLayoutCheck(checker);
  const prompts: string[] = [];
  const bob: AgentLike = {
    id: "bob",
    describe: () => "bob (developer)",
    async runTask(p) {
      prompts.push(p);
      await pastClockTick();
      await fs.mkdir(path.join(dir, "projects", "p"), { recursive: true });
      await fs.writeFile(path.join(dir, "projects", "p", "index.html"), "<!doctype html><p>hi");
      return "built";
    },
  };
  const manager: AgentLike = {
    id: "carol",
    describe: () => "carol (manager)",
    async runTask(p) {
      if (/A new goal has come in/.test(p)) {
        office.enqueue({ title: "build", details: "do it", assignee: "bob" });
      }
      return "ok";
    },
  };
  office.setTeam({ manager, workers: [bob] });
  const restore = () => {
    config.workspace = prevWs;
    config.smoke = prevSmoke;
  };
  return { office, events, prompts, restore };
}

test("layout gate: a broken layout goes back for rework with the report, then passes", async () => {
  let calls = 0;
  const checker: LayoutChecker = async (pages, widths) => {
    calls++;
    assert.deepEqual(widths, config.layoutWidths);
    return calls === 1
      ? [{ page: pages[0], width: 360, problems: ["cut off at the top of the screen: a.btn"] }]
      : [];
  };
  const { office, events, prompts, restore } = await officeWith(checker);
  try {
    office.submitGoal("g");
    await tick(250);
  } finally {
    restore();
  }
  assert.equal(prompts.length, 2, "one rework");
  assert.match(prompts[1], /Layout check \(pages loaded in a real browser\)/);
  assert.match(prompts[1], /projects\/p\/index\.html at 360px wide:\n {2}- cut off at the top/);
  assert.ok(
    events.some((e) => e.type === "review" && e.by === "layout" && e.verdict === "changes"),
  );
});

test("layout gate: a checker that crashes only warns — it never blocks the task", async () => {
  const { office, events, prompts, restore } = await officeWith(async () => {
    throw new Error("Chrome did not start");
  });
  const skipped = () =>
    events.some(
      (e) => e.type === "log" && /layout check skipped: Chrome did not start/.test(e.text),
    );
  try {
    office.submitGoal("g");
    await until(skipped);
  } finally {
    restore();
  }
  assert.equal(prompts.length, 1);
  assert.ok(
    events.some(
      (e) => e.type === "log" && /layout check skipped: Chrome did not start/.test(e.text),
    ),
  );
});

const chrome = findChrome();
test("real Chrome: flags horizontal scroll, a cut-off button, overlap and script errors — and passes a clean page", {
  skip: !chrome && "no Chrome installed",
  timeout: 60_000,
}, async () => {
  const dir = await tmpDir("layout-chrome");
  const bad = path.join(dir, "bad.html");
  await fs.writeFile(
    bad,
    `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
      <style>
        body{margin:0} header{height:40px;display:flex;align-items:center;position:sticky;top:0}
        .tall{height:80px} .wide{width:900px;height:10px;background:red}
        .a{position:absolute;left:10px;top:200px;width:120px;height:40px}
        .b{position:absolute;left:30px;top:210px;width:120px;height:40px}
      </style></head><body>
      <header><button class="tall">Parla con noi</button></header>
      <div class="wide"></div>
      <a class="a" href="#x">One</a><a class="b" href="#y">Two</a>
      <script>undefinedFunction();</script></body></html>`,
  );
  const good = path.join(dir, "good.html");
  await fs.writeFile(
    good,
    `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
      <style>body{margin:0;font:16px system-ui} main{max-width:600px;margin:auto;padding:16px}</style>
      </head><body><main><h1>Hi</h1><a href="#c">Contact</a> <button>Go</button>
      <img src="https://example.com/x.png" alt=""></main></body></html>`,
  );
  const noViewport = path.join(dir, "noviewport.html");
  await fs.writeFile(
    noViewport,
    "<!doctype html><html><head></head><body><h1>Hi</h1></body></html>",
  );
  const issues = await makeChromeLayoutChecker(chrome!)([bad, good, noViewport], [360]);
  assert.equal(issues.length, 2, JSON.stringify(issues));
  assert.match(issues[1].problems.join("\n"), /no <meta name="viewport"/);
  const text = issues[0].problems.join("\n");
  assert.equal(issues[0].page, bad);
  assert.match(text, /horizontal scroll: the page is 900px wide in a 360px viewport/);
  assert.match(text, /cut off at the top of the screen: button.tall "Parla con noi"/);
  assert.match(text, /overlapping controls: a.a "One" and a.b "Two"/);
  assert.match(text, /script error: .*undefinedFunction/);
});
