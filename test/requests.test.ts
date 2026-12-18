import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Bus } from "../src/orchestrator/bus.ts";
import { RequestBoard } from "../src/orchestrator/requests.ts";
import { makeRequestFeature } from "../src/tools/requests.ts";
import type { OfficeEvent, RequestEvent } from "../src/shared/events.ts";

function setup(limits = { perAgent: 2, total: 3 }, file: string | null = null) {
  const bus = new Bus();
  const events: OfficeEvent[] = [];
  bus.onEvent((e) => events.push(e));
  const remembered: Array<{ agent?: string; text: string; kind: string }> = [];
  const memory = { remember: async (m: any) => void remembered.push(m) } as any;
  const board = new RequestBoard(bus, memory, limits, file);
  const requests = () => events.filter((e): e is RequestEvent => e.type === "request");
  return { bus, board, events, requests, remembered };
}

test("a request needs a known kind, a title and a reason", () => {
  const { board, requests } = setup();
  assert.match(board.submit("bob", "wish", "a thing", "because"), /unknown kind/);
  assert.match(board.submit("bob", "tool", "  ", "because"), /title/);
  assert.match(board.submit("bob", "tool", "a thing", ""), /why/);
  assert.equal(requests().length, 0, "nothing reached the UI");
  assert.match(
    board.submit("bob", "tool", "A fetch tool", "I cannot read docs"),
    /sent to the human/,
  );
  const [r] = requests();
  assert.equal(r.status, "open");
  assert.deepEqual(r.by, ["bob"]);
  assert.equal(r.kind, "tool");
});

test("text from a model is cleaned and capped", () => {
  const { board, requests } = setup();
  board.submit(
    "bob",
    "info",
    `x\u0000y\n\n${"t".repeat(400)}`,
    `<img src=x onerror=alert(1)>${"w".repeat(900)}`,
  );
  const [r] = requests();
  assert.ok(
    [...r.title].every((ch) => ch.charCodeAt(0) >= 32),
    "no control characters",
  );
  assert.ok(r.title.length <= 120 && r.why.length <= 600);
  assert.ok(r.why.startsWith("<img"), "kept as text — the UI never renders it as HTML");
});

test("the same request is one request, with every asker listed", () => {
  const { board, requests } = setup();
  board.submit("bob", "tool", "A  fetch tool!", "docs");
  assert.match(board.submit("alice", "tool", "a fetch tool", "also docs"), /added you/);
  assert.match(board.submit("alice", "tool", "A fetch tool", "again"), /already requested/);
  assert.equal(board.list().length, 1);
  assert.deepEqual(requests().at(-1)!.by, ["bob", "alice"]);
});

test("open requests are capped per agent and in total; a decision frees room", () => {
  const { board } = setup({ perAgent: 2, total: 3 });
  board.submit("bob", "tool", "one", "w");
  board.submit("bob", "tool", "two", "w");
  assert.match(board.submit("bob", "tool", "three", "w"), /already have 2 open/);
  board.submit("alice", "tool", "four", "w");
  assert.match(board.submit("carol", "tool", "five", "w"), /board is full/);
  const first = board.list()[0];
  assert.ok(board.decide(first.id, "declined"));
  assert.match(board.submit("carol", "tool", "five", "w"), /sent to the human/);
});

test("deciding records the outcome and tells the askers through memory", async () => {
  const { board, requests, remembered } = setup();
  board.submit("bob", "access", "Staging key", "to test the deploy");
  board.submit("alice", "access", "staging KEY", "same");
  const id = board.list()[0].id;
  assert.equal(board.decide("nope", "accepted"), false);
  assert.equal(board.decide(id, "bogus" as any), false);
  assert.ok(board.decide(id, "accepted", "  it is in .env  "));
  const last = requests().at(-1)!;
  assert.equal(last.status, "accepted");
  assert.equal(last.answer, "it is in .env");
  await Promise.resolve();
  assert.deepEqual(remembered.map((m) => m.agent).sort(), ["alice", "bob"]);
  assert.ok(
    remembered.every((m) => m.kind === "decision" && /accepted: it is in \.env/.test(m.text)),
  );
  assert.ok(board.decide(id, "done"), "accepted → done");
});

test("requests survive a restart and are replayed to a new UI", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "office-req-"));
  const file = path.join(dir, ".office", "requests.json");
  try {
    const a = setup(undefined, file);
    a.board.submit("bob", "process", "Shorter specs", "they cost tokens");
    const b = setup(undefined, file);
    assert.equal(b.board.list().length, 1);
    assert.equal(b.requests().length, 0, "loading is silent");
    b.board.replay();
    assert.equal(b.requests().length, 1);
    fs.writeFileSync(file, "{ not json");
    assert.equal(setup(undefined, file).board.list().length, 0, "a damaged file starts empty");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("request_feature only leaves a note: it carries the calling agent's name and runs nothing", async () => {
  const { board, requests } = setup();
  const tool = makeRequestFeature(board);
  assert.equal(tool.permission, undefined);
  const out = await tool.run(
    { kind: "tool", title: "Install ripgrep", why: "searching is slow" },
    { agent: "qa", bus: new Bus(), broker: null as any, workspace: "/nonexistent", writeRoots: [] },
  );
  assert.match(out, /sent to the human/);
  assert.equal(requests()[0].from, "qa");
});
