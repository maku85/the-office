// What the agents do on the floor: where they go (their desk, the board, the
// break room, the library, the sofa, a huddle, the door) and how they walk there. Pure
// movement logic — no drawing — so it loads in Node for tests.
//   state in: a.state / a.role / a.desk / a.onBreak / a.boardUntil / a.inboxUntil / a.libraryUntil
//             / a.meetingUntil / a.meetingWith / a.leaving
//   state out: a.col / a.row / a.px / a.py / a.path / a.facing / a.moving / a.animT

(function (ns) {
  const {
    COLS,
    ROWS,
    DESKS,
    BREAK_TILES,
    LOUNGE_TILES,
    LIBRARY_TILES,
    BOARD_TILES,
    INBOX,
    WATER,
    DOOR,
    TABLE,
    walkable,
    bfs,
    smooth,
    PX,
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
      } else if (LOUNGE_TILES.length && Math.random() < 0.25) {
        // a sit on the sofa, a little longer than a stroll
        a.wanderTarget = LOUNGE_TILES[(Math.random() * LOUNGE_TILES.length) | 0];
        a.wanderT += 6000;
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
  /** Seats around the meeting table: the walkable tiles touching it, the south
   *  side first (that is where the room's doors are), each facing the table.
   *  A pair takes opposite sides of the table, facing each other. */
  function seatGroups() {
    const all = [];
    const add = (c, r, face) => {
      if (walkable(c, r)) all.push({ c, r, face });
    };
    for (let c = TABLE.c0; c <= TABLE.c1; c++) add(c, TABLE.r1 + 1, "up");
    const south = all.length;
    for (let c = TABLE.c0; c <= TABLE.c1; c++) add(c, TABLE.r0 - 1, "down");
    for (let r = TABLE.r0; r <= TABLE.r1; r++) add(TABLE.c0 - 1, r, "right");
    for (let r = TABLE.r0; r <= TABLE.r1; r++) add(TABLE.c1 + 1, r, "left");
    return { all, south };
  }
  function meetingSeats() {
    return seatGroups().all;
  }
  function meetingSeat(slot) {
    const { all: seats, south } = seatGroups();
    if (!seats.length) return null;
    const n = seats.length;
    // 0 → the first seat, 1 → across the table from it (else halfway round), then the rest
    const across = south < n ? south : Math.floor(n / 2);
    const order = [0, across, ...seats.keys()];
    const picked = [];
    for (const i of order) if (!picked.includes(i)) picked.push(i);
    return seats[picked[slot % picked.length]];
  }

  /** Sitting down: at their own desk's chair, or on a chair at the meeting table
   *  while a meeting is on. */
  function isSeated(a, now) {
    if (a.moving) return false;
    if (a.meetingUntil && now < a.meetingUntil)
      return meetingSeats().some((s) => s.c === a.col && s.r === a.row);
    if (LOUNGE_TILES.some((t) => t.c === a.col && t.r === a.row)) return true;
    const d = DESKS[a.desk];
    return (
      !!d &&
      a.col === d.seatC &&
      a.row === d.seatR &&
      ["working", "thinking", "idle", "done"].includes(a.state)
    );
  }

  /** The office pet roams on its own: it strolls somewhere, sits there for a
   *  while, then picks another place — now and then the rug (where it naps for
   *  much longer) or the foot of a desk where somebody is working. Pure: it just
   *  answers "where to now", step() does the walking. */
  function petGoal(a, now, agents) {
    const here = (t) => t && a.col === t.c && a.row === t.r;
    // still on its way (but never stuck for ever on an unreachable tile)
    if (a.petTarget && !here(a.petTarget) && now - a.petTargetAt < 20000) return a.petTarget;
    if (!a.petRestUntil) {
      const nap = a.petTarget && a.petTarget.nap;
      a.petRestUntil = now + (nap ? 15000 + Math.random() * 15000 : 2500 + Math.random() * 5500);
    }
    if (now < a.petRestUntil)
      return { c: a.col, r: a.row, face: (a.petTarget && a.petTarget.face) || "down" };
    a.petRestUntil = 0;
    a.petTargetAt = now;
    const roll = Math.random();
    let target = null;
    if (roll < 0.3 && BREAK_TILES.length) {
      const t = BREAK_TILES[(Math.random() * BREAK_TILES.length) | 0];
      target = { c: t.c, r: t.r, face: "down", nap: true };
    } else if (roll < 0.55 && agents) {
      // sit by a desk where somebody is working
      const workers = [...agents.values()].filter(
        (o) => o !== a && o.desk && DESKS[o.desk] && !o.leaving && BUSY_STATES.includes(o.state),
      );
      const o = workers[(Math.random() * workers.length) | 0];
      if (o) {
        const d = DESKS[o.desk];
        const spot = [
          [d.seatC - 1, d.seatR],
          [d.seatC + 1, d.seatR],
          [d.seatC, d.seatR + (d.face === "up" ? 1 : -1)],
        ].find(([c, r]) => walkable(c, r));
        if (spot) target = { c: spot[0], r: spot[1], face: "up" };
      }
    } else if (roll < 0.65) {
      target = { c: WATER.c - 1, r: WATER.r, face: "down" };
    }
    if (!target || !walkable(target.c, target.r)) {
      let c,
        r,
        n = 0;
      do {
        c = 1 + ((Math.random() * (COLS - 2)) | 0);
        r = 1 + ((Math.random() * (ROWS - 2)) | 0);
      } while (!walkable(c, r) && ++n < 25);
      target = { c, r, face: Math.random() < 0.5 ? "down" : "up" };
    }
    a.petTarget = target;
    return target;
  }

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
    if (a.role === "pet") return petGoal(a, now, agents);
    if (a.leaving) return { c: DOOR.c, r: DOOR.r, face: "down" };
    if (a.boardUntil && now < a.boardUntil) {
      const t = BOARD_TILES[(a.boardSlot || 0) % BOARD_TILES.length];
      return { c: t.c, r: t.r, face: "down" };
    }
    if (INBOX && a.inboxUntil && now < a.inboxUntil) {
      return { c: INBOX.c, r: INBOX.r - 1, face: "down" }; // in front of the tray
    }
    if (a.onBreak) {
      const t = BREAK_TILES[(a.breakSlot || 0) % BREAK_TILES.length];
      return { c: t.c, r: t.r, face: t.face || "down" };
    }
    if (a.libraryUntil && now < a.libraryUntil) {
      const t = LIBRARY_TILES[(a.libSlot || 0) % LIBRARY_TILES.length];
      return { c: t.c, r: t.r, face: t.face };
    }
    if (a.meetingUntil && now < a.meetingUntil) {
      // a real meeting walks to the table; with no seat to be had, huddle:
      const seat = meetingSeat(a.meetingSlot || 0);
      if (seat) return seat;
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
      const from = { c: a.col, r: a.row };
      a.path = smooth(from, bfs(from, { c: goal.c, r: goal.r }));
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
        // a straight leg crosses several tiles: keep col/row on the one underfoot, so a
        // re-route mid-leg starts from where they really are
        a.col = Math.floor(a.px / PX);
        a.row = Math.floor(a.py / PX);
      }
      a.moving = true;
      a.animT += dt;
    } else {
      a.moving = false;
      if (goal.face) a.facing = goal.face;
    }
  }

  ns.behaviour = {
    BUSY_STATES,
    init,
    wanderTile,
    huddleSpot,
    petGoal,
    meetingSeats,
    isSeated,
    meetingSeat,
    goalTile,
    step,
  };
})((window.OfficeRender = window.OfficeRender || {}));
