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
  "render.fx.js",
  "render.iso.js",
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

test("smooth: straight legs that never cross a blocked tile, ending where bfs ends", () => {
  const start = { c: world.DOOR.c, r: world.DOOR.r };
  let shorter = 0;
  for (const [id, d] of Object.entries(world.DESKS) as Array<[string, any]>) {
    const grid = world.bfs(start, { c: d.seatC, r: d.seatR });
    const legs = world.smooth(start, grid);
    assert.deepEqual(legs.at(-1), grid.at(-1), `${id}: same destination`);
    assert.ok(legs.length <= grid.length);
    if (legs.length < grid.length) shorter++;
    let prev = start;
    for (const p of legs) {
      const adjacent = Math.abs(p.c - prev.c) + Math.abs(p.r - prev.r) === 1;
      assert.ok(
        adjacent || world.clearLine(prev, p),
        `${id}: leg ${prev.c},${prev.r}→${p.c},${p.r} is blocked`,
      );
      prev = p;
    }
  }
  assert.ok(shorter > 0, "at least one route cuts across the room");
  // straight through the meeting table: not a shortcut
  const T = world.TABLE;
  assert.equal(world.clearLine({ c: T.c0 - 1, r: T.r0 }, { c: T.c1 + 1, r: T.r0 }), false);
  assert.deepEqual(world.smooth(start, []), []);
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
    const spot = world.BREAK_TILES.find((t: any) => t.c === brk.c && t.r === brk.r);
    assert.equal(brk.face, spot.face || "down", "looking the way the spot says (at the kitchen)");
    const lib = behaviour.goalTile(mkAgent("a", { libraryUntil: now + 500 }), now, agents);
    assert.ok(
      world.LIBRARY_TILES.some((t: any) => t.c === lib.c && t.r === lib.r),
      "a reading spot in front of a shelf",
    );
    const shelf = world.LIBRARY_SHELVES.find((sh: any) => sh.r === lib.r)!;
    assert.equal(lib.face, shelf.c < lib.c ? "left" : "right", "facing the shelf");
    assert.equal(Math.abs(shelf.c - lib.c), 1, "right next to it");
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

test("every sofa tile is a lounge seat: an idle stroll can end there, sitting down", () => {
  assert.ok(world.LOUNGE_TILES.length >= 2, "the shipped plan has a sofa");
  for (const t of world.LOUNGE_TILES) {
    assert.ok(world.solidAt(t.c, t.r), "nobody walks across the sofa");
    const route = world.bfs({ c: world.DOOR.c, r: world.DOOR.r }, { c: t.c, r: t.r });
    assert.deepEqual([route.at(-1).c, route.at(-1).r], [t.c, t.r], "but it can be sat on");
  }
  const t = world.LOUNGE_TILES[0];
  const a = mkAgent("a");
  Object.assign(a, { col: t.c, row: t.r, moving: false });
  assert.equal(behaviour.isSeated(a, 1000), true);
  const chosen = new Set<string>();
  seeded(() => {
    for (let i = 0; i < 200; i++) {
      const b = mkAgent("b", { state: "idle", desk: "" });
      const g = behaviour.wanderTile(b, 1000);
      chosen.add(`${g.c},${g.r}`);
    }
  });
  assert.ok(
    world.LOUNGE_TILES.some((l: any) => chosen.has(`${l.c},${l.r}`)),
    "idle strolls sometimes go to the sofa",
  );
});

test("a request walks to the tray; the board is worked from in front of the north wall", () => {
  seeded(() => {
    const now = 1000;
    const inbox = world.INBOX;
    assert.ok(inbox, "the layout has a requests tray");
    assert.ok(world.solidAt(inbox.c, inbox.r), "the tray blocks its tile");
    const at = behaviour.goalTile(mkAgent("a", { inboxUntil: now + 500 }), now, new Map());
    assert.deepEqual(tileOf(at), [inbox.c, inbox.r - 1], "standing in front of it");
    assert.ok(world.walkable(at.c, at.r));
    for (const t of world.BOARD_TILES) {
      assert.equal(t.r, 1, "the first row, under the board");
      assert.ok(t.c >= world.BOARD.c0 && t.c < world.BOARD.c0 + world.BOARD.cols);
      assert.ok(world.walkable(t.c, t.r));
    }
  });
});

test("a huddle: the others stand on free walkable tiles next to the anchor, one each", () => {
  seeded(() => {
    const anchor = mkAgent("anchor");
    anchor.col = world.DESKS.hire_1.seatC;
    anchor.row = world.DESKS.hire_1.seatR;
    const spots = [1, 2, 3].map((slot) => behaviour.huddleSpot(anchor, slot));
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

test("a meeting: participants take distinct seats around the table, facing it, reachable from the door", () => {
  seeded(() => {
    const now = 1000;
    const { TABLE, DOOR } = world;
    const seats = [0, 1].map((slot) =>
      behaviour.goalTile(
        mkAgent(`p${slot}`, { meetingUntil: now + 4000, meetingSlot: slot }),
        now,
        new Map(),
      ),
    );
    assert.notDeepEqual([seats[0].c, seats[0].r], [seats[1].c, seats[1].r], "two seats");
    for (const s of seats) {
      assert.ok(world.walkable(s.c, s.r), "seat is walkable");
      const touchesTable =
        s.c >= TABLE.c0 - 1 && s.c <= TABLE.c1 + 1 && s.r >= TABLE.r0 - 1 && s.r <= TABLE.r1 + 1;
      assert.ok(touchesTable, "next to the table");
      const path = world.bfs({ c: DOOR.c, r: DOOR.r }, { c: s.c, r: s.r });
      assert.ok(path && path.length > 0, "a path from the door");
    }
    // every seat around the table is a real, walkable tile
    for (const s of behaviour.meetingSeats()) assert.ok(world.walkable(s.c, s.r));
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

test("step: an idle agent strolls around without ever stepping onto a blocked tile (a sofa seat aside)", () => {
  seeded(() => {
    const a = mkAgent("wanderer", { state: "idle", role: "writer", desk: "hire_5" });
    const agents = new Map([["wanderer", a]]);
    let now = 1000;
    const visited = new Set<string>();
    for (let i = 0; i < 6000; i++) {
      now += 16.7;
      behaviour.step(a, now, 16.7, agents);
      visited.add(`${a.col},${a.row}`);
      const seat = world.LOUNGE_TILES.some((t: any) => t.c === a.col && t.r === a.row);
      assert.ok(seat || world.walkable(a.col, a.row), `stood on a blocked tile ${a.col},${a.row}`);
    }
    assert.ok(visited.size > 5, `it actually wandered (${visited.size} tiles)`);
  });
});

// ── particles (render.fx.js) ─────────────────────────────────────────────

const { fx } = R;

test("fx particles: capped, aged, moved by gravity, and removed when dead", () => {
  const ps = fx.createParticles(3);
  for (let i = 0; i < 5; i++) ps.emit({ x: 0, y: 0, vx: 10, vy: -20, life: 1, size: 3, color: 1 });
  assert.equal(ps.list.length, 3, "the pool is bounded");
  ps.step(500);
  assert.equal(ps.list.length, 3);
  assert.ok(Math.abs(ps.list[0].x - 5) < 1e-9 && Math.abs(ps.list[0].y + 10) < 1e-9);
  ps.step(600);
  assert.equal(ps.list.length, 0, "everything is dead after 1.1 s");

  const fall = fx.createParticles();
  fall.emit({ x: 0, y: 0, vx: 0, vy: 0, life: 2, size: 3, color: 1, gravity: 100 });
  fall.step(1000);
  assert.ok(fall.list[0].vy > 99 && fall.list[0].y > 0, "gravity pulls it down");
});

test("fx burst: sparks fly upward first, then fall", () => {
  const rnd = (() => {
    let s = 1;
    return () => {
      s = (s * 16807) % 2147483647;
      return s / 2147483647;
    };
  })();
  const ps = fx.createParticles();
  fx.burst(ps.emit, 100, 100, rnd, 16);
  assert.equal(ps.list.length, 16);
  assert.ok(
    ps.list.every((p: any) => p.gravity > 0 && p.life > 0.6 && p.vy < 0),
    "sparks go up first",
  );
});

// ── isometric view (render.iso.js) ───────────────────────────────────────
const iso = R.iso;

test("iso: project and unproject are inverses on the floor plane", () => {
  for (const [tx, ty] of [
    [0, 0],
    [3.5, 7.25],
    [19, 12],
  ]) {
    const p = iso.project(tx, ty);
    const u = iso.unproject(p.x, p.y);
    assert.ok(Math.abs(u.tx - tx) < 1e-9 && Math.abs(u.ty - ty) < 1e-9, `${tx},${ty}`);
  }
});

test("iso: the whole floor plan, walls included, fits inside the scene", () => {
  const { COLS, ROWS } = world;
  for (const [tx, ty, z] of [
    [0, 0, iso.WALL_H],
    [COLS, 0, 0],
    [0, ROWS, 0],
    [COLS, ROWS, 0],
  ]) {
    const p = iso.project(tx, ty, z);
    assert.ok(p.x >= 0 && p.x <= iso.WORLD_W, `x of ${tx},${ty}`);
    assert.ok(p.y >= 0 && p.y <= iso.WORLD_H, `y of ${tx},${ty}`);
  }
});

test("iso: +x runs down-right, +y down-left, height goes up", () => {
  const o = iso.project(5, 5);
  assert.ok(iso.project(6, 5).x > o.x && iso.project(6, 5).y > o.y);
  assert.ok(iso.project(5, 6).x < o.x && iso.project(5, 6).y > o.y);
  assert.ok(iso.project(5, 5, 10).y < o.y);
});

test("iso skyFor: the sky follows the hour (night, dawn, day, dusk), wrapping around the clock", () => {
  const phase = (h: number) => iso.skyFor(h).phase;
  assert.equal(phase(3), "night");
  assert.equal(phase(6), "dawn");
  assert.equal(phase(12), "day");
  assert.equal(phase(16.9), "day");
  assert.equal(phase(17), "dusk");
  assert.equal(phase(19), "dusk");
  assert.equal(phase(20), "night");
  assert.equal(phase(27), "night", "27 wraps to 3");
  assert.equal(phase(-1), "night", "-1 wraps to 23");
  assert.equal(iso.skyFor(2).stars, true);
  assert.equal(iso.skyFor(12).stars, false);
  assert.ok(iso.skyFor(12).shaftAlpha > iso.skyFor(2).shaftAlpha, "daylight beats moonlight");
});

test("iso: nearer boxes sort after farther ones", () => {
  assert.ok(iso.depthKey(5, 5, 6, 6) > iso.depthKey(3, 2, 4, 3));
});

test("world: objects drawn from an image point at a file that exists; shelves still get a reading spot", () => {
  const drawn = [
    ...world.PROPS,
    ...world.PLANTS,
    ...world.LIBRARY_SHELVES,
    world.WATER,
    world.SNACK,
    world.TABLE,
    world.INBOX,
  ].filter((o: any) => o.image);
  assert.ok(drawn.length >= 20, "the packsmith pictures are wired in");
  for (const o of drawn)
    for (const file of world.imageFiles(o)) {
      assert.ok(world.isImgPath(file), `${file} is a picture`);
      assert.ok(fs.existsSync(path.join(ROOT, "public", file)), `${file} is in public/`);
    }
  for (const s of world.LIBRARY_SHELVES)
    assert.ok(world.LIBRARY_TILES.some((t: any) => t.r === s.r && Math.abs(t.c - s.c) === 1));
});

test("world: a sofa's image names one picture per seat", () => {
  const sofa = { sprite: "sofa", w: 3, image: "a/sofa.png" };
  assert.deepEqual(world.imageFiles(sofa), [
    "a/sofa-left.png",
    "a/sofa-mid.png",
    "a/sofa-right.png",
  ]);
  assert.deepEqual(world.imageFiles({ sprite: "bin", w: 1, image: "a/bin.png" }), ["a/bin.png"]);
  assert.deepEqual(world.imageFiles({ sprite: "bin", w: 1, image: "" }), []);
});

test("iso: the chair and desk pictures are in public/", () => {
  for (const file of [...Object.values(iso.CHAIR_IMG), ...Object.values(iso.DESK_IMG)] as string[])
    assert.ok(fs.existsSync(path.join(ROOT, "public", file)), `${file} is in public/`);
});

test("iso: prop sprites are recognised by file stem", () => {
  assert.equal(iso.propName("/assets/pixel-agents/furniture/SOFA_SIDE.png"), "sofa_side");
  assert.equal(iso.propName("plant"), "");
});

test("status chips: crowded offices show a dot, the full line only where it is needed", () => {
  const w = (state: string) => ({ state });
  const view = (over: any = {}) => ({ selectedId: null, hoverId: null, activeCount: 4, ...over });
  assert.equal(labels.showChip(w("idle"), "a", view({ selectedId: "a" })), false, "idle: never");
  assert.equal(labels.showChip(w("working"), "a", view()), false, "crowd: a dot only");
  assert.equal(labels.showChip(w("working"), "a", view({ selectedId: "a" })), true, "selected");
  assert.equal(labels.showChip(w("working"), "a", view({ hoverId: "a" })), true, "hovered");
  assert.equal(labels.showChip(w("blocked"), "a", view()), true, "needs approval");
  assert.equal(labels.showChip(w("waiting"), "a", view()), true, "waiting");
  assert.equal(labels.showChip(w("working"), "a", view({ activeCount: 2 })), true, "quiet office");
});

test("pet: roams to walkable places, rests there, naps on the rug, and never gets stuck", () => {
  seeded(() => {
    const pet: any = { role: "pet", state: "idle" };
    behaviour.init(pet, "pet");
    pet.petRestUntil = -1;
    const worker = mkAgent("w", { desk: "hire_1", state: "working" });
    const agents = new Map([["w", worker]]);
    let now = 1000;
    const visited = new Set<string>();
    let naps = 0;
    for (let i = 0; i < 60000; i++) {
      behaviour.step(pet, now, 16, agents);
      assert.ok(
        world.walkable(pet.col, pet.row) || (pet.col === world.DOOR.c && pet.row === world.DOOR.r),
      );
      visited.add(`${pet.col},${pet.row}`);
      if (pet.petTarget?.nap && pet.col === pet.petTarget.c && pet.row === pet.petTarget.r) naps++;
      now += 16;
    }
    assert.ok(visited.size > 20, `it walks around (${visited.size} tiles)`);
    assert.ok(naps > 0, "it naps on the rug sometimes");
    assert.ok(["up", "down", "left", "right"].includes(pet.facing));
  });
});
