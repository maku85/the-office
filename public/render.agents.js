// What the agents do on the floor: where they go (their desk, the board, the
// break room, the library, a huddle, the door) and how they walk there. Pure
// movement logic — no drawing — so it loads in Node for tests.
//   state in: a.state / a.role / a.desk / a.onBreak / a.boardUntil / a.libraryUntil
//             / a.meetingUntil / a.meetingWith / a.leaving
//   state out: a.col / a.row / a.px / a.py / a.path / a.facing / a.moving / a.animT

(function (ns) {
  const {
    COLS,
    ROWS,
    DESKS,
    BREAK_TILES,
    LIBRARY_TILES,
    BOARD_TILES,
    WATER,
    DOOR,
    walkable,
    bfs,
    cx,
    cy,
  } = ns.world;

  const BUSY_STATES = ["working", "thinking", "blocked", "waiting"];

  /** Movement / wander state for an agent seen for the first time (at the door). */
  function init(a, id) {
    a.col = DOOR.c;
    a.row = DOOR.r;
    a.px = cx(DOOR.c);
    a.py = cy(DOOR.r);
    a.facing = "up";
    a.path = [];
    a.animT = 0;
    a.moving = false;
    a.goalKey = "";
    a.onBreak = false;
    a.breakSlot = 0;
    a.libraryUntil = 0;
    a.librarySkill = "";
    a.libSlot = (id.charCodeAt(0) || 0) % LIBRARY_TILES.length;
    a.boardUntil = 0;
    a.boardSlot = (id.charCodeAt(0) || 1) % BOARD_TILES.length;
    a.wanderT = 0;
    a.wanderTarget = null;
    a.wanderMoves = 0;
    a.wanderCap = 2 + ((Math.random() * 3) | 0);
    a.restUntil = 0;
    a.currentTool = null;
    a.toolUntil = 0;
  }

  /** where an idle worker strolls when they have nothing to do — a few moves,
   *  then back to the desk for a sit-down rest, then off again */
  function wanderTile(a, now) {
    const d = DESKS[a.desk];
    if (a.restUntil && now < a.restUntil && d) {
      return { c: d.seatC, r: d.seatR, face: d.face };
    }
    if (!a.wanderT || now > a.wanderT) {
      a.wanderT = now + 3000 + Math.random() * 6000;
      if (d && ++a.wanderMoves >= a.wanderCap) {
        a.wanderMoves = 0;
        a.wanderCap = 2 + ((Math.random() * 3) | 0);
        a.restUntil = now + 6000 + Math.random() * 9000;
        a.wanderTarget = { c: d.seatC, r: d.seatR, face: d.face };
      } else if (Math.random() < 0.28) {
        a.wanderTarget = BREAK_TILES[(Math.random() * BREAK_TILES.length) | 0];
      } else if (Math.random() < 0.2) {
        a.wanderTarget = { c: WATER.c - 1, r: WATER.r };
      } else {
        let c,
          r,
          n = 0;
        do {
          c = 1 + ((Math.random() * (COLS - 2)) | 0);
          r = 1 + ((Math.random() * (ROWS - 2)) | 0);
        } while (!walkable(c, r) && ++n < 25);
        a.wanderTarget = { c, r };
      }
    }
    return a.wanderTarget || { c: DOOR.c, r: DOOR.r - 1 };
  }

  // a free tile next to `anchor` to stand on during a huddle — deterministic
  // per slot so two participants don't pick the same one; face the anchor
  const HUDDLE_RING = [
    { dc: 0, dr: 1 },
    { dc: 1, dr: 0 },
    { dc: -1, dr: 0 },
    { dc: 0, dr: -1 },
    { dc: 1, dr: 1 },
    { dc: -1, dr: 1 },
    { dc: 1, dr: -1 },
    { dc: -1, dr: -1 },
  ];
  function huddleSpot(anchor, slot) {
    const free = [];
    for (const o of HUDDLE_RING) {
      const c = anchor.col + o.dc,
        r = anchor.row + o.dr;
      if (walkable(c, r)) {
        free.push({
          c,
          r,
          face: o.dr > 0 ? "up" : o.dr < 0 ? "down" : o.dc > 0 ? "left" : "right",
        });
      }
    }
    return free.length ? free[(slot - 1) % free.length] : { c: anchor.col, r: anchor.row };
  }

  function goalTile(a, now, agents) {
    if (a.leaving) return { c: DOOR.c, r: DOOR.r, face: "down" };
    if (a.boardUntil && now < a.boardUntil) {
      const t = BOARD_TILES[(a.boardSlot || 0) % BOARD_TILES.length];
      return { c: t.c, r: t.r, face: "down" };
    }
    if (a.onBreak) {
      const t = BREAK_TILES[(a.breakSlot || 0) % BREAK_TILES.length];
      return { c: t.c, r: t.r, face: "down" };
    }
    if (a.libraryUntil && now < a.libraryUntil) {
      const t = LIBRARY_TILES[(a.libSlot || 0) % LIBRARY_TILES.length];
      return { c: t.c, r: t.r, face: "right" };
    }
    if (a.meetingUntil && now < a.meetingUntil) {
      // huddle: participant 0 holds at their desk, the others cluster around them
      const anchor = a.meetingWith && agents && agents.get(a.meetingWith);
      if (!anchor || anchor === a || anchor.col === undefined) {
        const dd = DESKS[a.desk];
        return dd ? { c: dd.seatC, r: dd.seatR, face: dd.face } : { c: a.col, r: a.row };
      }
      return huddleSpot(anchor, a.meetingSlot || 1);
    }
    const d = DESKS[a.desk];
    // busy at a desk; the manager always has a desk; everyone else roams when idle
    if ((BUSY_STATES.includes(a.state) || a.role === "manager") && d) {
      a.wanderTarget = null;
      return { c: d.seatC, r: d.seatR, face: d.face };
    }
    return wanderTile(a, now);
  }

  function step(a, now, dt, agents) {
    const goal = goalTile(a, now, agents);
    const gk = goal.c + "," + goal.r;
    if (gk !== a.goalKey) {
      a.goalKey = gk;
      a.path = bfs({ c: a.col, r: a.row }, { c: goal.c, r: goal.r });
    }
    const speed = 3.4 * (dt / 16.7);
    if (a.path.length) {
      const nx = cx(a.path[0].c),
        ny = cy(a.path[0].r);
      const ddx = nx - a.px,
        ddy = ny - a.py;
      const dist = Math.hypot(ddx, ddy);
      a.facing =
        Math.abs(ddx) > Math.abs(ddy) ? (ddx < 0 ? "left" : "right") : ddy < 0 ? "up" : "down";
      if (dist <= speed) {
        a.px = nx;
        a.py = ny;
        a.col = a.path[0].c;
        a.row = a.path[0].r;
        a.path.shift();
      } else {
        a.px += (ddx / dist) * speed;
        a.py += (ddy / dist) * speed;
      }
      a.moving = true;
      a.animT += dt;
    } else {
      a.moving = false;
      if (goal.face) a.facing = goal.face;
    }
  }

  ns.behaviour = { BUSY_STATES, init, wanderTile, huddleSpot, goalTile, step };
})((window.OfficeRender = window.OfficeRender || {}));
