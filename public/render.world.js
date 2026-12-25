// The office floor plan decoded into runtime data, plus the walkable grid and
// pathfinding. Pure — no DOM, no canvas — so it also loads in Node for tests:
//   new Function("window", src)(win)   →   win.OfficeRender.world
// The FLOOR PLAN itself is data (office.layout.js, loaded first): rearrange the
// office by editing that file, not this one.

(function (ns) {
  const TILE = 16;
  const SCALE = 3;
  const PX = TILE * SCALE;

  // ── decode the floor plan from office.layout.js ──────────────────────────
  const L = window.OFFICE_LAYOUT || { tiles: ["#"], objects: [], zones: [] };
  const MAP = L.tiles;
  const COLS = MAP[0].length;
  const ROWS = MAP.length;
  const SOLID = new Set(["#", "w"]); // # wall  ·  w meeting wall
  const WALK = new Set([".", "m", "d"]); // . floor  ·  m carpet  ·  d door

  const _objs = L.objects || [];
  const _pick = (type) => _objs.filter((o) => o.type === type);
  const _one = (type, fallback) => _pick(type)[0] || fallback;

  const DESKS = {};
  for (const d of _pick("desk")) {
    // desk ids are a contract with the engine (agent_registered.desk)
    DESKS[d.id] = { deskC: d.col, deskR: d.row, seatC: d.seat[0], seatR: d.seat[1], face: d.face };
  }
  // image (on any object but a desk): a picture drawn instead of the built-in drawing
  const PLANTS = _pick("plant").map((p) => ({ c: p.col, r: p.row, image: p.image || "" }));
  const WATER = ((w) => ({ c: w.col, r: w.row, image: w.image || "" }))(
    _one("water", { col: 0, row: 0 }),
  );
  const SNACK = ((s) => ({ c: s.col, r: s.row, face: s.face, image: s.image || "" }))(
    _one("snack", { col: 0, row: 0 }),
  );
  // standing spots; `face` = which way people look while there (default down)
  const BREAK_TILES = _pick("break").map((b) => ({ c: b.col, r: b.row, face: b.face }));
  // the requests tray: where an agent drops a note for the human (request_feature)
  const INBOX = ((i) => (i ? { c: i.col, r: i.row, image: i.image || "" } : null))(
    _one("inbox", null),
  );
  // library: bookshelves against a wall, the reading spot one tile to their left
  const LIBRARY_SHELVES = _pick("shelf").map((s) => ({
    c: s.col,
    r: s.row,
    image: s.image || "",
  }));
  // the reading spot is the tile in front of a shelf — towards the middle of the room
  const LIBRARY_TILES = LIBRARY_SHELVES.map((s) => {
    const west = s.c < COLS / 2;
    return { c: s.c + (west ? 1 : -1), r: s.r, face: west ? "left" : "right" };
  });
  const TABLE = ((t) => ({
    c0: t.rect[0],
    r0: t.rect[1],
    c1: t.rect[2],
    r1: t.rect[3],
    image: t.image || "",
  }))(_one("table", { rect: [0, 0, 0, 0] }));
  const DOOR = ((d) => ({ c: d.col, r: d.row }))(_one("door", { col: 0, row: 0 }));

  // kanban board on the north wall: `panel` is where it's drawn, `cells` where
  // a worker stands to post / take a card
  const _board = _one("board", { panel: [0, 0], cells: [] });
  const BOARD = { c0: _board.panel[0], cols: _board.panel[1] };
  const BOARD_TILES = _board.cells.map(([c, r]) => ({ c, r }));

  // decorative props: { type:"prop", sprite, col, row, w?, h?, solid? }. `sprite`
  // is the key of a prop render.iso.js draws (fridge, cactus, clock…) or an image
  // path. `solid` blocks pathfinding. Loaded images live in PROP_IMG.
  const isImgPath = (s) => /[/]/.test(s) || /\.(png|webp|gif|jpe?g)$/i.test(s || "");
  const PROPS = _pick("prop").map((p) => ({
    c: p.col,
    r: p.row,
    w: p.w || 1,
    h: p.h || 1,
    sprite: p.sprite || "",
    image: p.image || "",
    solid: !!p.solid,
    face: p.face, // "east" turns a drawn prop to face +x (default: south)
  }));
  // a sofa's image names its seats, drawn one by one: sofa.png → sofa-left/-mid/-right.png
  const seatImage = (p, i) =>
    p.image.replace(/(\.\w+)$/, `-${i === 0 ? "left" : i === p.w - 1 ? "right" : "mid"}$1`);
  /** every picture file an object is drawn from */
  const imageFiles = (p) =>
    !p.image
      ? []
      : p.sprite === "sofa"
        ? [...new Set(Array.from({ length: p.w }, (_, i) => seatImage(p, i)))]
        : [p.image];
  // the lounge: every tile of a sofa is a seat, looking out of its front (down)
  const LOUNGE_TILES = PROPS.filter((p) => p.sprite === "sofa").flatMap((p) =>
    Array.from({ length: p.w }, (_, i) => ({ c: p.c + i, r: p.r, face: "down" })),
  );
  const PROP_IMG = {};
  const PROP_SOLID = new Set();
  for (const p of PROPS) {
    if (!p.solid) continue;
    for (let dc = 0; dc < p.w; dc++)
      for (let dr = 0; dr < p.h; dr++) PROP_SOLID.add(`${p.c + dc},${p.r + dr}`);
  }

  // role zones (mirrors HIRE_ZONES in office.ts): a faint labelled wash behind
  // a group of hire desks
  const ZONES = (L.zones || []).map((z) => ({
    desks: z.desks,
    c0: z.rect[0],
    r0: z.rect[1],
    c1: z.rect[2],
    r1: z.rect[3],
    label: z.label,
    tint: z.tint,
  }));

  // sanity-check the floor plan (warnings only — see office.validate.js)
  if (window.OFFICE_LAYOUT && typeof window.validateOfficeLayout === "function") {
    for (const w of window.validateOfficeLayout(window.OFFICE_LAYOUT)) {
      console.warn(`[office.layout] ${w}`);
    }
  }

  /* ---------- grid + pathfinding ---------- */

  const grid = MAP.map((r) => r.split(""));
  function solidAt(cc, rr) {
    if (cc < 0 || rr < 0 || cc >= COLS || rr >= ROWS) return true;
    const ch = grid[rr][cc];
    if (SOLID.has(ch)) return true;
    if (PROP_SOLID.has(cc + "," + rr)) return true;
    if (cc >= TABLE.c0 && cc <= TABLE.c1 && rr >= TABLE.r0 && rr <= TABLE.r1) return true;
    if (cc === WATER.c && rr === WATER.r) return true;
    if (INBOX && cc === INBOX.c && rr === INBOX.r) return true;
    for (const pl of PLANTS) if (pl.c === cc && pl.r === rr) return true;
    for (const s of LIBRARY_SHELVES) if (s.c === cc && s.r === rr) return true;
    for (const k in DESKS) if (DESKS[k].deskC === cc && DESKS[k].deskR === rr) return true;
    return false;
  }
  function walkable(cc, rr) {
    if (cc < 0 || rr < 0 || cc >= COLS || rr >= ROWS) return false;
    return WALK.has(grid[rr][cc]) && !solidAt(cc, rr);
  }

  function bfs(start, goal) {
    if (start.c === goal.c && start.r === goal.r) return [];
    const key = (c, r) => c + "," + r;
    const q = [start];
    const prev = new Map([[key(start.c, start.r), null]]);
    while (q.length) {
      const cur = q.shift();
      if (cur.c === goal.c && cur.r === goal.r) {
        const path = [];
        let node = cur;
        let k = key(node.c, node.r);
        while (node) {
          path.unshift(node);
          const pr = prev.get(k);
          if (!pr) break;
          node = pr;
          k = key(pr.c, pr.r);
        }
        return path.slice(1);
      }
      for (const [dc, dr] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const nc = cur.c + dc,
          nr = cur.r + dr,
          k = key(nc, nr);
        if (prev.has(k)) continue;
        if (!walkable(nc, nr) && !(nc === goal.c && nr === goal.r)) continue;
        prev.set(k, cur);
        q.push({ c: nc, r: nr });
      }
    }
    return [];
  }
  const cx = (c) => c * PX + PX / 2;
  const cy = (r) => r * PX + PX / 2;

  /** Can someone walk straight from tile a's centre to tile b's? Samples the segment
   *  and keeps a body's half-width clear of anything solid, so a shortcut never
   *  clips a corner. Tiles a and b themselves don't count (a seat can be the goal). */
  const BODY = 0.25;
  function clearLine(a, b) {
    const ax = a.c + 0.5,
      ay = a.r + 0.5;
    const dx = b.c + 0.5 - ax,
      dy = b.r + 0.5 - ay;
    const n = Math.ceil(Math.hypot(dx, dy) / 0.1);
    for (let i = 1; i < n; i++) {
      const x = ax + (dx * i) / n,
        y = ay + (dy * i) / n;
      for (const [ox, oy] of [
        [-BODY, -BODY],
        [BODY, -BODY],
        [-BODY, BODY],
        [BODY, BODY],
      ]) {
        const c = Math.floor(x + ox),
          r = Math.floor(y + oy);
        if ((c === a.c && r === a.r) || (c === b.c && r === b.r)) continue;
        if (!walkable(c, r)) return false;
      }
    }
    return true;
  }
  /** A grid route (from bfs) with every waypoint dropped that a straight walk can skip:
   *  people cut across the room instead of zig-zagging tile by tile. */
  function smooth(start, path) {
    const pts = [start, ...path];
    const out = [];
    let i = 0;
    while (i < pts.length - 1) {
      let j = pts.length - 1;
      while (j > i + 1 && !clearLine(pts[i], pts[j])) j--;
      out.push(pts[j]);
      i = j;
    }
    return out;
  }

  ns.world = {
    TILE,
    SCALE,
    PX,
    COLS,
    ROWS,
    grid,
    DESKS,
    PLANTS,
    WATER,
    SNACK,
    BREAK_TILES,
    LOUNGE_TILES,
    INBOX,
    LIBRARY_SHELVES,
    LIBRARY_TILES,
    TABLE,
    DOOR,
    BOARD,
    BOARD_TILES,
    PROPS,
    PROP_IMG,
    ZONES,
    isImgPath,
    seatImage,
    imageFiles,
    solidAt,
    walkable,
    bfs,
    clearLine,
    smooth,
    cx,
    cy,
  };
})((window.OfficeRender = window.OfficeRender || {}));
