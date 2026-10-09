// The pure parts of the office renderer — floor-plan decoding, pathfinding,
// label fitting, the clickable-scene registry, agent movement — run in Node
// exactly the way the layout files do: plain scripts evaluated against a fake
// `window`. (Drawing needs a canvas and is covered by the browser, not here.)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILES = [
  "office.layout.js",
  "office.validate.js",
  "render.world.js",
  "render.sprites.js",
  "render.labels.js",
  "render.agents.js",
  "render.input.js",
];

function loadRender(): any {
  const win: Record<string, any> = {};
  for (const f of FILES) {
    new Function("window", fs.readFileSync(path.join(ROOT, "public", f), "utf8"))(win);
  }
  return win.OfficeRender;
}
const R = loadRender();
const { world, labels, input, behaviour } = R;

/** Run `fn` with a seeded Math.random, restoring the real one after. */
function seeded<T>(fn: () => T): T {
  const real = Math.random;
  let s = 42;
  Math.random = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  try {
    return fn();
  } finally {
    Math.random = real;
  }
}

// ── world: floor plan, grid, pathfinding ─────────────────────────────────

test("every desk seat is reachable from the door, over walkable tiles only", () => {
  const desks = Object.entries(world.DESKS) as Array<[string, any]>;
  assert.ok(desks.length >= 7, "the shipped plan has the manager + hire desks");
  for (const [id, d] of desks) {
    const route = world.bfs({ c: world.DOOR.c, r: world.DOOR.r }, { c: d.seatC, r: d.seatR });
    assert.ok(route.length > 0, `no path from the door to ${id}`);
    const last = route.at(-1);
    assert.deepEqual([last.c, last.r], [d.seatC, d.seatR], `${id}: the path ends at the seat`);
    for (const t of route.slice(0, -1)) {
      assert.ok(world.walkable(t.c, t.r), `${id}: the path crosses a blocked tile ${t.c},${t.r}`);
    }
  }
});

test("bfs: already there → empty path; unreachable → empty path; steps are 4-connected", () => {
  assert.deepEqual(world.bfs({ c: 3, r: 3 }, { c: 3, r: 3 }), []);
  assert.deepEqual(world.bfs(world.DOOR, { c: -5, r: -5 }), []);
  const d: any = Object.values(world.DESKS)[0];
  const route = world.bfs(world.DOOR, { c: d.seatC, r: d.seatR });
  let prev = { c: world.DOOR.c, r: world.DOOR.r };
  for (const t of route) {
    assert.equal(Math.abs(t.c - prev.c) + Math.abs(t.r - prev.r), 1, "one tile at a time");
    prev = t;
  }
});

test("solidAt / walkable: walls, desks and the map edge block; the door and floor don't", () => {
  const { grid, COLS, ROWS } = world;
  assert.equal(world.solidAt(-1, 0), true);
  assert.equal(world.solidAt(COLS, ROWS), true);
  assert.equal(world.walkable(-1, 0), false);
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      if (grid[r][c] === "#") assert.equal(world.walkable(c, r), false, `wall ${c},${r}`);
    }
  }
  for (const d of Object.values(world.DESKS) as any[]) {
    assert.equal(world.solidAt(d.deskC, d.deskR), true, "a desk blocks");
  }
  assert.equal(world.walkable(world.DOOR.c, world.DOOR.r), true, "the door is walkable");
});

test("tileMask: the N/E/S/W bits match an independent count of same-material neighbours", () => {
  const { grid, COLS, ROWS, tileMask, WALL_GLYPHS } = world;
  const at = (c: number, r: number) =>
    c >= 0 && r >= 0 && c < COLS && r < ROWS && WALL_GLYPHS.has(grid[r][c]);
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const want =
        (at(c, r - 1) ? 1 : 0) |
        (at(c + 1, r) ? 2 : 0) |
        (at(c, r + 1) ? 4 : 0) |
        (at(c - 1, r) ? 8 : 0);
      assert.equal(tileMask(c, r, WALL_GLYPHS), want, `tile ${c},${r}`);
    }
  }
});

// ── labels: fit / claim ──────────────────────────────────────────────────

/** A fake 2D context: every character is 6px wide. */
const fakeCtx = () => {
  const ctx = {
    calls: 0,
    measureText(t: string) {
      ctx.calls++;
      return { width: t.length * 6 };
    },
  };
  return ctx as any;
};

/** The original one-character-at-a-time truncation, as the reference. */
function fitLinear(ctx: any, text: string, maxW: number): string {
  if (ctx.measureText(text).width <= maxW) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > maxW) t = t.slice(0, -1);
  return `${t.trimEnd()}…`;
}

test("fit: same result as truncating one character at a time, for every length and width", () => {
  const text = "working on “Build index.html + style.css + main.js” right now";
  for (let len = 0; len <= text.length; len += 3) {
    for (let maxW = 6; maxW <= 400; maxW += 7) {
      const s = text.slice(0, len);
      assert.equal(
        labels.fit(fakeCtx(), s, maxW),
        fitLinear(fakeCtx(), s, maxW),
        `len ${len} maxW ${maxW}`,
      );
    }
  }
});

test("fit: a huge string costs a handful of measurements, never one per character", () => {
  const ctx = fakeCtx();
  const out = labels.fit(ctx, "x".repeat(200_000), 134);
  assert.ok(ctx.calls <= 12, `${ctx.calls} measureText calls`);
  assert.ok(out.endsWith("…") && ctx.measureText(out).width <= 134);
});

test("claim: a label that overlaps an earlier one is stepped aside; frames start clean", () => {
  labels.beginFrame();
  assert.equal(labels.claim(100, 200, 60, 14, -15), 200);
  assert.equal(labels.claim(110, 200, 60, 14, -15), 185, "overlapping → moved up one step");
  assert.equal(labels.claim(400, 200, 60, 14, -15), 200, "elsewhere → stays");
  labels.beginFrame();
  assert.equal(labels.claim(100, 200, 60, 14, -15), 200, "a new frame forgets the old boxes");
});

// ── input: the clickable-scene registry ──────────────────────────────────

test("hotspots: the highest priority under the pointer wins; misses fall through", () => {
  const h = input.createHotspots();
  const everywhere = () => "bg";
  h.add({
    name: "board",
    priority: 10,
    hit: (x: number) => (x < 100 ? "board" : null),
    title: "Open the board",
    click() {},
  });
  h.add({
    name: "agent",
    priority: 20,
    hit: (x: number, y: number) => (x < 50 && y < 50 ? "bob" : null),
    click() {},
  });
  h.add({ name: "bg", priority: -1, hit: everywhere, cursor: "default", click() {} });

  assert.equal(h.pick(10, 10).spot.name, "agent", "a character in front of the board wins");
  assert.equal(h.pick(10, 10).target, "bob");
  assert.equal(h.pick(80, 10).spot.name, "board");
  assert.equal(h.pick(80, 10).title, "Open the board");
  assert.equal(h.pick(80, 10).cursor, "pointer", "pointer is the default cursor");
  assert.equal(h.pick(500, 500).spot.name, "bg");
  assert.equal(h.pick(500, 500).cursor, "default");
});

test("hotspots: removable, title may be a function of the target, falsy targets are misses", () => {
  const h = input.createHotspots();
  const off = h.add({ name: "a", hit: () => "x", title: (t: string) => `open ${t}`, click() {} });
  assert.equal(h.pick(0, 0).title, "open x");
  off();
  assert.equal(h.pick(0, 0), null);
  for (const miss of [null, undefined, false]) {
    h.add({ name: "m", hit: () => miss, click() {} });
  }
  assert.equal(h.pick(0, 0), null);
  h.add({ name: "zero", hit: () => 0, click() {} });
  assert.equal(h.pick(0, 0).target, 0, "0 is a real target (an index)");
});

test("hotspots: equal priorities keep registration order", () => {
  const h = input.createHotspots();
  h.add({ name: "first", hit: () => 1, click() {} });
  h.add({ name: "second", hit: () => 1, click() {} });
  assert.equal(h.pick(0, 0).spot.name, "first");
});

// ── behaviour: where agents go and how they walk ─────────────────────────

const mkAgent = (id: string, extra: Record<string, any> = {}) => {
  const a: Record<string, any> = {};
  behaviour.init(a, id); // resets the movement state, so set the scenario after it
  Object.assign(
    a,
    {
      role: "developer",
      desk: "hire_1",
      state: "working",
      meetingUntil: 0,
      meetingWith: null,
      meetingSlot: 0,
    },
    extra,
  );
  return a;
};
const tileOf = (t: any) => [t.c, t.r];

test("a new agent starts at the door with no route", () => {
  const a = mkAgent("bob");
  assert.deepEqual([a.col, a.row], [world.DOOR.c, world.DOOR.r]);
  assert.equal(a.px, world.cx(world.DOOR.c));
  assert.deepEqual(a.path, []);
  assert.equal(a.moving, false);
});

test("goalTile priorities: leaving → door, board, break room, library, desk when busy", () => {
  seeded(() => {
    const now = 1000;
    const agents = new Map();
    const desk = world.DESKS.hire_1;
    assert.deepEqual(tileOf(behaviour.goalTile(mkAgent("a", { leaving: true }), now, agents)), [
      world.DOOR.c,
      world.DOOR.r,
    ]);
    const boardAgent = mkAgent("a", { boardUntil: now + 500 });
    const onBoard = behaviour.goalTile(boardAgent, now, agents);
    const slot = world.BOARD_TILES[boardAgent.boardSlot % world.BOARD_TILES.length];
    assert.deepEqual(tileOf(onBoard), [slot.c, slot.r], "the agent's own spot at the board");
    assert.equal(onBoard.face, "down");
    // an expired visit is over: back to the desk
    assert.deepEqual(
      tileOf(behaviour.goalTile(mkAgent("a", { boardUntil: now - 1 }), now, agents)),
      [desk.seatC, desk.seatR],
    );
    const brk = behaviour.goalTile(mkAgent("a", { onBreak: true }), now, agents);
    assert.ok(
      world.BREAK_TILES.some((t: any) => t.c === brk.c && t.r === brk.r),
      "a break-room tile",
    );
    const lib = behaviour.goalTile(mkAgent("a", { libraryUntil: now + 500 }), now, agents);
    assert.equal(lib.face, "right");
    assert.deepEqual(tileOf(behaviour.goalTile(mkAgent("a"), now, agents)), [
      desk.seatC,
      desk.seatR,
    ]);
    // the manager always sits at their desk, even idle
    const mgr = mkAgent("carol", { role: "manager", desk: "desk_manager", state: "idle" });
    const md = world.DESKS.desk_manager;
    assert.deepEqual(tileOf(behaviour.goalTile(mgr, now, agents)), [md.seatC, md.seatR]);
  });
});

test("a huddle: the others stand on free walkable tiles next to the anchor, one each", () => {
  seeded(() => {
    const now = 1000;
    const anchor = mkAgent("anchor");
    anchor.col = world.DESKS.hire_1.seatC;
    anchor.row = world.DESKS.hire_1.seatR;
    const agents = new Map([["anchor", anchor]]);
    const spots = [1, 2, 3].map((slot) => {
      const a = mkAgent(`p${slot}`, {
        meetingUntil: now + 4000,
        meetingWith: "anchor",
        meetingSlot: slot,
      });
      return behaviour.goalTile(a, now, agents);
    });
    for (const s of spots) {
      assert.ok(world.walkable(s.c, s.r));
      assert.equal(
        Math.abs(s.c - anchor.col) <= 1 && Math.abs(s.r - anchor.row) <= 1,
        true,
        "adjacent",
      );
    }
    assert.equal(new Set(spots.map((s) => `${s.c},${s.r}`)).size, 3, "no two on the same tile");
  });
});

test("step: a working agent walks from the door to their desk and sits down", () => {
  seeded(() => {
    const a = mkAgent("bob");
    const agents = new Map([["bob", a]]);
    const desk = world.DESKS.hire_1;
    let now = 1000;
    for (let i = 0; i < 3000 && !(a.col === desk.seatC && a.row === desk.seatR && !a.moving); i++) {
      now += 16.7;
      behaviour.step(a, now, 16.7, agents);
    }
    assert.deepEqual([a.col, a.row], [desk.seatC, desk.seatR]);
    assert.equal(a.moving, false);
    assert.equal(a.facing, desk.face);
  });
});

test("step: an idle agent strolls around without ever stepping onto a blocked tile", () => {
  seeded(() => {
    const a = mkAgent("wanderer", { state: "idle", role: "writer", desk: "hire_5" });
    const agents = new Map([["wanderer", a]]);
    let now = 1000;
    const visited = new Set<string>();
    for (let i = 0; i < 6000; i++) {
      now += 16.7;
      behaviour.step(a, now, 16.7, agents);
      visited.add(`${a.col},${a.row}`);
      assert.ok(world.walkable(a.col, a.row), `stood on a blocked tile ${a.col},${a.row}`);
    }
    assert.ok(visited.size > 5, `it actually wandered (${visited.size} tiles)`);
  });
});
