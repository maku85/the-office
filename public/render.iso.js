// The office renderer: an isometric view. The engine only emits events; the agents'
// movement (render.agents.js), the camera and hotspots (render.input.js) and the
// labels (render.labels.js) are shared modules — this file is the projection and the
// art. Agents keep walking on the top-down world grid; every position is projected
// 2:1 onto the screen here.
//
// The look is toon: flat colours, one solid ink outline, drawn straight onto the
// canvas at screen resolution. Furniture is built from procedural solids (boxes
// with a lit top and two shaded sides), the floor from diamonds, and the people
// from inked shapes in their agent's palette (drawPerson).
//
// Pure geometry (project / unproject / depth keys) lives in `ns.iso` and is
// tested in Node; the renderer itself needs a canvas.

(function (ns) {
  const { world, sprites, labels, input, behaviour } = ns;
  const { PX, COLS, ROWS } = world;

  /* ---------- pure geometry ---------- */

  const TW = 64; // diamond width of one tile, in world units
  const TH = 32; // and its height (2:1)
  const WALL_H = 56; // back walls
  // the chairs come with desks and the meeting table, not from the layout: their pictures
  // (packsmith's chair-*) are fixed here, and a missing one falls back to the drawing
  const CHAIR_IMG = {
    seat: "assets/packsmith/chair-seat.png",
    back: "assets/packsmith/chair-back.png", // the sitter faces down, the back behind them
    backUp: "assets/packsmith/chair-back-up.png", // the sitter faces up, the back toward us
  };
  // the working desks likewise (packsmith's workdesk*, nook-*), for desks facing up: what
  // changes (the screen, the lamps' light) is still drawn on top
  const DESK_IMG = {
    open: "assets/packsmith/workdesk.png",
    lamp: "assets/packsmith/workdesk-lamp.png", // every other free-standing desk has a lamp
    nook: "assets/packsmith/workdesk-nook.png",
    nookBack: "assets/packsmith/nook-back.png",
    nookFront: "assets/packsmith/nook-front.png",
  };
  const OX = (ROWS * TW) / 2;
  const OY = WALL_H + 4;
  const WORLD_W = (COLS + ROWS) * (TW / 2);
  const WORLD_H = OY + (COLS + ROWS) * (TH / 2) + 4;

  /** tile coordinates (floats) + height z → scene position */
  function project(tx, ty, z = 0) {
    return { x: OX + (tx - ty) * (TW / 2), y: OY + (tx + ty) * (TH / 2) - z };
  }
  /** scene position on the floor plane → tile coordinates */
  function unproject(x, y) {
    const a = (x - OX) / (TW / 2);
    const b = (y - OY) / (TH / 2);
    return { tx: (a + b) / 2, ty: (b - a) / 2 };
  }
  /** painter's-algorithm key of an axis-aligned box: bigger = nearer the viewer */
  function depthKey(x0, y0, x1, y1) {
    return (x0 + x1 + y0 + y1) / 2;
  }
  /** lowercase file stem of a prop sprite path, "" for atlas keys */
  function propName(sprite) {
    const m = /([^/]+?)\.(png|webp|gif|jpe?g)$/i.exec(sprite || "");
    return m ? m[1].toLowerCase() : "";
  }

  /** The sky for an hour of the day (0-24, wraps): colours, whether stars show, and how
   *  strong the light through the windows is. */
  function skyFor(hour) {
    const h = ((Math.floor(hour) % 24) + 24) % 24;
    if (h >= 6 && h < 8)
      return {
        phase: "dawn",
        top: "#7aa7d9",
        bottom: "#ffcf99",
        shaft: 0xffd9a0,
        shaftAlpha: 0.13,
        stars: false,
      };
    if (h >= 8 && h < 17)
      return {
        phase: "day",
        top: "#6db6f2",
        bottom: "#cfeaff",
        shaft: 0xfff2c9,
        shaftAlpha: 0.17,
        stars: false,
      };
    if (h >= 17 && h < 20)
      return {
        phase: "dusk",
        top: "#3b3f87",
        bottom: "#ff9b66",
        shaft: 0xffb070,
        shaftAlpha: 0.13,
        stars: false,
      };
    return {
      phase: "night",
      top: "#070b1c",
      bottom: "#1b2750",
      shaft: 0x7aa2ff,
      shaftAlpha: 0.07,
      stars: true,
    };
  }

  ns.iso = {
    skyFor,
    TW,
    TH,
    WALL_H,
    WORLD_W,
    WORLD_H,
    project,
    unproject,
    depthKey,
    propName,
    CHAIR_IMG,
    DESK_IMG,
  };

  /* ---------- palette ---------- */

  const { shade, palFor, palForModel } = sprites;
  const { DIM, tag, nameTag, statusChip, bubble } = labels;

  const FLOOR_A = "#f2dca8";
  const FLOOR_B = "#ead196";
  const CARPET = "#3d5a80";
  const CARPET_LIT = "#4d70a0";
  const WALL_BACK = "#fff4dc"; // north / west walls (wallpaper)
  const WALL_LOW = "#e9dcb8"; // meeting-room and front walls
  const WOOD = "#e07a3f";
  const STATE_COLOR = {
    idle: "#8b93a3",
    thinking: "#93c5fd",
    working: "#6ee7b7",
    waiting: "#fbbf24",
    blocked: "#f87171",
    done: "#a7f3d0",
  };
  const READ_TOOLS = /read|list|search|recall|fetch|find|browse|ask_|use_skill|review|get_/i;
  const BOARD_BUCKET = { queued: 0, active: 1, reviewing: 1, revision: 1, failed: 1, done: 2 };
  const BOARD_Z = 14; // the kanban board hangs on the north wall: bottom edge …
  const BOARD_TOP = 44; // … and top edge
  const SS = 2; // sprite scale: 1 art pixel = 2 world units
  const IMG_PX = 0.5; // image props: 128 px across a tile's diamond (TW = 64 world units)

  /* ---------- renderer ---------- */

  function OfficeIsoRenderer(canvas, onWake, onSelect, onBoard) {
    const { DESKS, PLANTS, WATER, SNACK, BREAK_TILES, LIBRARY_SHELVES, TABLE, DOOR, BOARD } = world;
    const { INBOX } = world;
    const { PROPS, PROP_IMG, ZONES, isImgPath, seatImage, grid } = world;
    const wake = typeof onWake === "function" ? onWake : () => {};
    let k = 1;
    canvas.width = WORLD_W;
    canvas.height = WORLD_H;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    const g = ctx; // the scene is drawn straight onto the canvas, at screen resolution
    labels.setWorldWidth(WORLD_W);

    function resize(cssW, cssH, dpr = 1) {
      const fill = Math.min(cssW / WORLD_W, cssH / WORLD_H);
      if (!(fill > 0)) return;
      const s = fill * dpr;
      const bw = Math.round(WORLD_W * s);
      const bh = Math.round(WORLD_H * s);
      if (bw === canvas.width && bh === canvas.height) return;
      k = s;
      labels.setScale(Math.max(1, Math.min(1.5, dpr / s)));
      canvas.width = bw;
      canvas.height = bh;
      canvas.style.width = `${bw / dpr}px`;
      canvas.style.height = `${bh / dpr}px`;
      ctx.imageSmoothingEnabled = false;
      wake();
    }

    sprites.loadPropImages(
      [
        ...PROPS,
        ...LIBRARY_SHELVES,
        ...PLANTS,
        WATER,
        SNACK,
        TABLE,
        ...(INBOX ? [INBOX] : []),
        ...[...Object.values(CHAIR_IMG), ...Object.values(DESK_IMG)].map((image) => ({ image })),
      ],
      PROP_IMG,
      isImgPath,
      wake,
    );

    /* ---------- camera + clicks ---------- */

    let hoverId = null; // the agent under the pointer (shows its full status chip)
    let activeCount = 0; // agents at work this frame
    let selectedId = null;
    let lastAgents = null;
    const footOf = (a) => project(a.px / PX, a.py / PX);

    function agentAt(wx, wy) {
      if (!lastAgents) return null;
      let hit = null;
      let best = 26;
      for (const [id, a] of lastAgents) {
        if (a.px === undefined || a.leaving) continue;
        const f = footOf(a);
        const d = Math.hypot(f.x - wx, f.y - 24 - wy);
        if (d < best) {
          best = d;
          hit = id;
        }
      }
      return hit;
    }

    /** The board hangs on the plane y = 1 (the inner face of the north wall): the
     *  plane's origin on screen, so that (u along the wall, v up) → screen. */
    const boardOrigin = () => project(BOARD.c0, 1, 0);
    function boardHit(wx, wy) {
      const o = boardOrigin();
      const u = wx - o.x;
      const v = o.y + u / 2 - wy; // height above the floor along the wall
      return u >= 0 && u <= BOARD.cols * (TW / 2) && v >= BOARD_Z && v <= BOARD_TOP;
    }

    const hotspots = input.createHotspots();
    hotspots.add({
      name: "agent",
      priority: 20,
      hit: agentAt,
      click: (id) => {
        cam.followId = id === cam.followId ? null : id;
        selectedId = cam.followId;
        if (onSelect) onSelect(selectedId);
      },
    });
    if (onBoard) {
      hotspots.add({
        name: "board",
        priority: 10,
        hit: (wx, wy) => (boardHit(wx, wy) ? "board" : null),
        title: "Open the task board",
        click: () => onBoard(),
      });
    }
    const camera = input.createCamera({
      canvas,
      worldW: WORLD_W,
      worldH: WORLD_H,
      wake,
      onHover: (w) => {
        const hit = hotspots.pick(w.x, w.y);
        const over = hit && hit.spot.name === "agent" ? hit.target : null;
        if (over !== hoverId) {
          hoverId = over;
          wake();
        }
        canvas.style.cursor = hit ? hit.cursor : "grab";
        canvas.title = hit ? hit.title : "";
      },
      onTap: (w) => {
        const hit = hotspots.pick(w.x, w.y);
        if (hit) hit.spot.click(hit.target);
        else {
          cam.followId = null;
          selectedId = null;
          if (onSelect) onSelect(null);
        }
      },
    });
    const cam = camera.state;

    /* ---------- drawing primitives (all in tile units, on the half-res layer) ---------- */

    function poly(pts, fill, stroke) {
      g.beginPath();
      pts.forEach((p, i) => {
        const x = p.x;
        const y = p.y;
        if (i) g.lineTo(x, y);
        else g.moveTo(x, y);
      });
      g.closePath();
      g.fillStyle = fill;
      g.fill();
      if (stroke) {
        g.strokeStyle = stroke;
        g.lineWidth = LINE;
        g.stroke();
      }
    }
    const P = project;
    /** floor diamond covering tiles [x0,x1) × [y0,y1) at height z */
    const flat = (x0, y0, x1, y1, z, fill, stroke) =>
      poly([P(x0, y0, z), P(x1, y0, z), P(x1, y1, z), P(x0, y1, z)], fill, stroke);
    /** face on the plane y = y (looks towards +y, the lower-left side) */
    const yface = (y, x0, x1, z0, z1, fill) =>
      poly([P(x0, y, z1), P(x1, y, z1), P(x1, y, z0), P(x0, y, z0)], fill);
    /** face on the plane x = x (looks towards +x, the lower-right side) */
    const xface = (x, y0, y1, z0, z1, fill) =>
      poly([P(x, y0, z1), P(x, y1, z1), P(x, y1, z0), P(x, y0, z0)], fill);
    const OUTLINE = "#262a36"; // toon ink: one solid line weight everywhere
    const LINE = 1.2;
    /** a solid: lit top, two shaded sides, a soft shadow on the floor when it stands on it */
    function box(x0, y0, x1, y1, z0, z1, base, outline = OUTLINE) {
      if (z0 === 0 && outline)
        flat(x0 + 0.03, y0 + 0.03, x1 + 0.16, y1 + 0.16, 0, "rgba(0,0,0,0.2)");
      const left = shade(base, -12);
      const right = shade(base, -26);
      yface(y1, x0, x1, z0, z1, left);
      xface(x1, y0, y1, z0, z1, right);
      flat(x0, y0, x1, y1, z1, base, outline);
      if (outline) {
        g.strokeStyle = outline;
        g.lineWidth = LINE;
        g.beginPath();
        const pts = [P(x0, y1, z1), P(x0, y1, z0), P(x1, y1, z0), P(x1, y0, z0), P(x1, y0, z1)];
        pts.forEach((p, i) => {
          if (i) g.lineTo(p.x, p.y);
          else g.moveTo(p.x, p.y);
        });
        g.stroke();
      }
    }
    /** an ellipse standing on the screen at a tile position (leaves, bubbles, …) */
    function blob(tx, ty, z, r, fill) {
      const p = P(tx, ty, z);
      g.beginPath();
      g.ellipse(p.x, p.y, r, r * 0.85, 0, 0, Math.PI * 2);
      g.fillStyle = fill;
      g.fill();
    }
    /** a leaf: an ellipse rooted at (tx,ty,z), pointing `ang` radians, `len` long */
    function leaf(tx, ty, z, len, ang, fill) {
      const p = P(tx, ty, z);
      g.save();
      g.translate(p.x, p.y);
      g.rotate(ang);
      g.beginPath();
      g.ellipse(len / 2, 0, len / 2, len * 0.24, 0, 0, Math.PI * 2);
      g.fillStyle = fill;
      g.fill();
      g.restore();
    }

    /* ---------- the floor ---------- */

    const STILL = !!(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);
    const HOUR_PARAM = Number(new URLSearchParams(location.search).get("hour"));
    const hourNow = () => (Number.isFinite(HOUR_PARAM) ? HOUR_PARAM : new Date().getHours());
    // the meeting carpet's bounding box (for its border)
    let carpet = null;
    for (let r = 0; r < ROWS; r++)
      for (let c = 0; c < COLS; c++)
        if (grid[r][c] === "m")
          carpet = carpet
            ? {
                c0: Math.min(carpet.c0, c),
                r0: Math.min(carpet.r0, r),
                c1: Math.max(carpet.c1, c),
                r1: Math.max(carpet.r1, r),
              }
            : { c0: c, r0: r, c1: c, r1: r };
    // windows: [wall, start, length] — the same list draws the glass and the light on the floor
    const WINDOWS = [
      ["north", 1.6, 1.8],
      ["west", 1.4, 1.8],
      ["west", 8.05, 1.8], // over the kitchen counter and the coffee machine
    ];

    function drawFloor(meetingLit) {
      g.fillStyle = "#0d0e12";
      g.fillRect(0, 0, WORLD_W, WORLD_H);
      for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
          const ch = grid[r][c];
          if (ch === "#" || ch === "w") continue; // solids draw their own top
          let fill = (c + r) % 2 ? FLOOR_B : FLOOR_A;
          if (ch === "m") fill = meetingLit ? CARPET_LIT : CARPET;
          else if (ch === "d") {
            // a doorway in an outer wall is only as deep as the wall
            const t = WALL_T;
            flat(
              c === 0 ? 1 - t : c,
              r === 0 ? 1 - t : r,
              c === COLS - 1 ? c + t : c + 1,
              r === ROWS - 1 ? r + t : r + 1,
              0,
              "#2b2f3a",
            );
            continue;
          }
          flat(c, r, c + 1, r + 1, 0, fill);
          if (ch !== "m" && ch !== "d") {
            // planks: a seam along the tile and staggered butt joints
            g.strokeStyle = "rgba(0,0,0,0.12)";
            g.lineWidth = 1;
            const seg = (a, b) => {
              g.beginPath();
              g.moveTo(a.x, a.y);
              g.lineTo(b.x, b.y);
              g.stroke();
            };
            seg(P(c, r + 0.5, 0), P(c + 1, r + 0.5, 0));
            const jx = (r + c) % 2 ? 0.3 : 0.7;
            seg(P(c + jx, r, 0), P(c + jx, r + 0.5, 0));
            seg(P(c + 1 - jx, r + 0.5, 0), P(c + 1 - jx, r + 1, 0));
          }
        }
      }
      if (carpet) {
        // a border stripe inset from the carpet's edge
        const o = 0.14;
        const x0 = carpet.c0 + o;
        const y0 = carpet.r0 + o;
        const x1 = carpet.c1 + 1 - o;
        const y1 = carpet.r1 + 1 - o;
        const pts = [P(x0, y0, 0), P(x1, y0, 0), P(x1, y1, 0), P(x0, y1, 0)];
        g.strokeStyle = meetingLit ? "#9fb8e6" : "#7389b0";
        g.lineWidth = LINE;
        g.beginPath();
        pts.forEach((p, i) => (i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)));
        g.closePath();
        g.stroke();
      }
      // the foot of the back walls is a little darker
      flat(1, 1, COLS - 1, 1.32, 0, "rgba(0,0,0,0.16)");
      flat(1, 1, 1.32, ROWS - 1, 0, "rgba(0,0,0,0.16)");
      // daylight falling through the windows
      const sky = skyFor(hourNow());
      const a = sky.shaftAlpha * 1.0;
      // the light slides along the floor as the sun crosses the sky
      const sun =
        Math.max(-1, Math.min(1, (hourNow() + new Date().getMinutes() / 60 - 12) / 6)) * 1.1;
      for (const [wall, at, len] of WINDOWS) {
        const d = 1.2;
        const col = `rgba(${sky.phase === "night" ? "120,150,255" : sky.phase === "dusk" ? "255,170,110" : "255,242,200"},${a})`;
        if (wall === "north")
          poly(
            [
              P(at, 1, 0),
              P(at + len, 1, 0),
              P(at + len + d + sun, 1 + d, 0),
              P(at + d + sun, 1 + d, 0),
            ],
            col,
          );
        else
          poly(
            [
              P(1, at, 0),
              P(1, at + len, 0),
              P(1 + d, at + len + d + sun, 0),
              P(1 + d, at + d + sun, 0),
            ],
            col,
          );
      }
    }

    /** the break-room rug: a bordered rug under the standing spots */
    function drawBreakRug(lit) {
      if (!BREAK_TILES.length) return;
      const c0 = Math.min(...BREAK_TILES.map((t) => t.c)) - 0.1;
      const r0 = Math.min(...BREAK_TILES.map((t) => t.r)) - 0.1;
      const c1 = Math.max(...BREAK_TILES.map((t) => t.c)) + 1.1;
      const r1 = Math.max(...BREAK_TILES.map((t) => t.r)) + 1.1;
      flat(c0, r0, c1, r1, 0, lit ? "#ff8a6e" : "#ee6c4d", OUTLINE);
      flat(c0 + 0.12, r0 + 0.12, c1 - 0.12, r1 - 0.12, 0, lit ? "#ffb199" : "#f4977d");
      flat(c0 + 0.22, r0 + 0.22, c1 - 0.22, r1 - 0.22, 0, lit ? "#fff0c2" : "#ffe6a3");
      // a diamond motif in the middle (a tile-aligned square reads as a diamond on screen)
      const mx = (c0 + c1) / 2;
      const my = (r0 + r1) / 2;
      flat(mx - 0.32, my - 0.32, mx + 0.32, my + 0.32, 0, lit ? "#ffb199" : "#f4977d", OUTLINE);
      flat(mx - 0.12, my - 0.12, mx + 0.12, my + 0.12, 0, "#fff0c2");
      // fringe along the two short edges
      g.strokeStyle = "#cdbf9a";
      g.lineWidth = 1;
      for (let i = 0; i < 6; i++) {
        const t = c0 + 0.1 + ((c1 - c0 - 0.2) * i) / 5;
        const a = P(t, r1, 0);
        const b = P(t, r1 + 0.08, 0);
        g.beginPath();
        g.moveTo(a.x, a.y);
        g.lineTo(b.x, b.y);
        g.stroke();
      }
    }

    function drawZones(agents) {
      const list = [...agents.values()];
      for (const z of ZONES) {
        if (!list.some((a) => z.desks.includes(a.desk) && !a.leaving)) continue;
        flat(z.c0, z.r0, z.c1 + 1, z.r1 + 1, 0, z.tint);
      }
    }

    /* ---------- furniture ---------- */

    const deskWorking = (agents, id) => {
      for (const a of agents.values())
        if (a.desk === id && a.state === "working" && !a.moving) return true;
      return false;
    };
    const LEG = "#3d5a80";
    const GREEN = "#3f8a5c";

    /** swivel chair: a star base on casters, a cushion, arm rests and a back (drawn
     *  in two parts so a seated agent sits between the cushion and the back) */
    function drawChairSeat(d) {
      const c = d.seatC;
      const r = d.seatR;
      const img = PROP_IMG[CHAIR_IMG.seat];
      if (img) return drawImageProp({ c, r, w: 1, h: 1 }, img);
      box(c + 0.46, r + 0.46, c + 0.54, r + 0.54, 0, 7, "#2a2d36", null); // stem
      for (const [dx, dy] of [
        [0.26, 0.5],
        [0.74, 0.5],
        [0.5, 0.26],
        [0.5, 0.74],
      ])
        box(c + dx - 0.04, r + dy - 0.04, c + dx + 0.04, r + dy + 0.04, 0, 2, "#16181f", null);
      flat(c + 0.26, r + 0.46, c + 0.74, r + 0.54, 3, "#2a2d36");
      flat(c + 0.46, r + 0.26, c + 0.54, r + 0.74, 3, "#2a2d36");
      box(c + 0.18, r + 0.18, c + 0.82, r + 0.82, 7, 13, GREEN);
      flat(c + 0.24, r + 0.24, c + 0.76, r + 0.76, 13, shade(GREEN, 14));
    }
    function drawChairBack(d) {
      const c = d.seatC;
      const r = d.seatR;
      const up = d.face === "up";
      const img = PROP_IMG[up ? CHAIR_IMG.backUp : CHAIR_IMG.back];
      if (img) return drawImageProp({ c, r, w: 1, h: 1 }, img);
      const y0 = up ? r + 0.74 : r + 0.18;
      box(c + 0.18, y0, c + 0.82, y0 + 0.08, 13, 32, GREEN);
      yface(y0 + 0.08, c + 0.26, c + 0.74, 25, 30, shade(GREEN, 22)); // headrest highlight
      for (const x of [c + 0.14, c + 0.8])
        box(x, r + 0.26, x + 0.06, r + 0.74, 13, 19, "#2a2d36", null);
    }

    function screenLines(plane, x0, x1, z0, z1, working, now) {
      const tick = Math.floor(now / 260);
      yface(plane, x0, x1, z0, z1, working ? "#0f2a1e" : "#3a4a6b");
      if (!working) {
        // asleep: a slate screen with a diagonal sheen
        const w = x1 - x0;
        poly(
          [
            P(x0 + w * 0.12, plane, z1),
            P(x0 + w * 0.32, plane, z1),
            P(x0 + w * 0.12, plane, z0 + (z1 - z0) * 0.3),
            P(x0, plane, z0 + (z1 - z0) * 0.3),
            P(x0, plane, z1 - 2),
          ],
          "rgba(255,255,255,0.14)",
        );
        return;
      }
      const rows = 4;
      for (let i = 0; i < rows; i++) {
        const w = ((i * 7 + tick * 3) % 5) + 2;
        const z = z1 - 2 - i * 2.5;
        yface(
          plane,
          x0 + 0.03,
          x0 + 0.03 + ((x1 - x0 - 0.06) * w) / 7,
          z - 1,
          z,
          i % 2 ? "#6ee7b7" : "#93c5fd",
        );
      }
    }

    /** a desk about as tall as a person's hip (z = 22) and 1.6 tiles wide, centred on its tile */
    function drawDesk(d, glow, now, idx) {
      const c = d.deskC;
      const r = d.deskR;
      const nook = isNook(d);
      const x0 = nook ? c + 0.07 : c - 0.3;
      const x1 = nook ? c + 0.93 : c + 1.3;
      const y0 = r + 0.06;
      const y1 = r + 0.94;
      const zt = 22; // the top surface
      const lamp = idx % 2 === 0; // a desk lamp on every other free-standing desk
      const pic =
        d.face === "up" && PROP_IMG[nook ? DESK_IMG.nook : lamp ? DESK_IMG.lamp : DESK_IMG.open];
      if (pic) {
        // the picture spans 2 tiles for a free-standing desk, centred on its own
        drawImageProp(nook ? { c, r, w: 1, h: 1 } : { c: c - 0.5, r, w: 2, h: 1 }, pic);
        screenLines(r + 0.32, c + 0.24, c + 0.76, zt + 4, zt + 16, glow, now);
        if (!nook && lamp)
          flat(x0 + 0.08, y1 - 0.28, x0 + 0.3, y1 - 0.08, zt + 13, glow ? "#fde68a" : "#d8d2b8");
        return;
      }
      // legs, a drawer pedestal, then the top
      for (const [lx, ly] of [
        [x0 + 0.02, y0 + 0.02],
        [x1 - 0.1, y0 + 0.02],
        [x0 + 0.02, y1 - 0.1],
        [x1 - 0.1, y1 - 0.1],
      ])
        box(lx, ly, lx + 0.08, ly + 0.08, 0, zt - 4, LEG, null);
      if (!nook) box(x1 - 0.5, y0 + 0.06, x1 - 0.04, y1 - 0.06, 0, zt - 3, shade(WOOD, -24));
      if (!nook)
        for (const z of [11, 3]) {
          yface(y1 - 0.06, x1 - 0.46, x1 - 0.08, z, z + 6, shade(WOOD, -50));
          yface(y1 - 0.06, x1 - 0.34, x1 - 0.2, z + 3, z + 4, "#c9b48a");
        }
      box(x0, y0, x1, y1, zt - 4, zt, WOOD);
      flat(x0 + 0.03, y0 + 0.03, x1 - 0.03, y1 - 0.03, zt, shade(WOOD, 10));
      const up = d.face === "up";
      const cx = c + 0.5;
      // monitor on the far side: bezel, stand, screen
      const my = up ? r + 0.22 : r + 0.7;
      box(cx - 0.08, my + 0.02, cx + 0.08, my + 0.08, zt, zt + 3, "#2a2d36", null);
      box(cx - 0.3, my, cx + 0.3, my + 0.1, zt + 2, zt + 18, "#2f3545");
      if (up) screenLines(my + 0.1, cx - 0.26, cx + 0.26, zt + 4, zt + 16, glow, now);
      else {
        yface(my + 0.1, cx - 0.06, cx + 0.06, zt + 7, zt + 11, "#2f3440"); // the back of the shell
        yface(my + 0.1, cx - 0.26, cx + 0.26, zt + 4, zt + 16, "#15171d");
      }
      // keyboard, mouse, mug, papers, a notebook
      const ky = up ? r + 0.52 : r + 0.34;
      box(cx - 0.2, ky, cx + 0.2, ky + 0.13, zt, zt + 1.5, "#aeb4c0", null);
      box(cx + 0.28, ky + 0.02, cx + 0.37, ky + 0.11, zt, zt + 1.5, "#8b93a3", null);
      box(x0 + 0.34, y0 + 0.1, x0 + 0.46, y0 + 0.22, zt, zt + 6, "#e8e0cf", null);
      flat(x0 + 0.35, y0 + 0.11, x0 + 0.45, y0 + 0.21, zt + 6, "#6b4a33");
      if (nook) return; // the nook has its own lamp, and no room for papers
      flat(x1 - 0.95, y1 - 0.4, x1 - 0.75, y1 - 0.12, zt + 0.4, "#f1ede2");
      flat(x1 - 0.9, y1 - 0.36, x1 - 0.7, y1 - 0.08, zt + 1, "#e4dfd0");
      box(x0 + 0.5, y1 - 0.34, x0 + 0.72, y1 - 0.14, zt, zt + 1.6, "#3b5f8a", null); // a notebook
      if (lamp) {
        box(x0 + 0.1, y1 - 0.24, x0 + 0.22, y1 - 0.12, zt, zt + 1, "#2a2d36", null);
        box(x0 + 0.15, y1 - 0.19, x0 + 0.17, y1 - 0.17, zt + 1, zt + 13, "#2a2d36", null);
        flat(x0 + 0.08, y1 - 0.28, x0 + 0.3, y1 - 0.08, zt + 13, glow ? "#fde68a" : "#d8d2b8");
      }
    }

    /** a desk facing the north wall it touches sits in a built-in wooden nook */
    const isNook = (d) => d.face === "up" && grid[d.deskR - 1]?.[d.deskC] === "#";
    const NOOK_H = 50;
    const NOOK_D = 0.55; // side panels: half deep, so the desk inside stays in view
    const NOOK_WOOD = "#b07548";
    /** the nook behind the desk: back panel and left side */
    function drawNookBack(d) {
      const c = d.deskC;
      const r = d.deskR;
      const img = PROP_IMG[DESK_IMG.nookBack];
      if (img) return drawImageProp({ c, r, w: 1, h: 1 }, img);
      box(c, r, c + 1, r + 0.05, 0, NOOK_H, "#e6c99a");
      for (const x of [c + 0.25, c + 0.5, c + 0.75])
        yface(r + 0.05, x, x + 0.015, 2, NOOK_H - 6, "#d2b07c"); // slats
      box(c, r, c + 0.05, r + NOOK_D, 0, NOOK_H, NOOK_WOOD);
    }
    /** the nook in front of the desk: right side, top shelf, a wall lamp */
    function drawNookFront(d, glow) {
      const c = d.deskC;
      const r = d.deskR;
      const img = PROP_IMG[DESK_IMG.nookFront];
      if (img) {
        drawImageProp({ c, r, w: 1, h: 1 }, img);
        flat(c + 0.44, r + 0.1, c + 0.56, r + 0.28, NOOK_H - 9.2, glow ? "#fde68a" : "#8a8170");
        return;
      }
      box(c + 0.95, r, c + 1, r + NOOK_D, 0, NOOK_H, NOOK_WOOD);
      box(c + 0.05, r + 0.05, c + 0.95, r + 0.4, NOOK_H - 4, NOOK_H, NOOK_WOOD);
      // two books and a small plant on the shelf
      box(c + 0.14, r + 0.12, c + 0.22, r + 0.32, NOOK_H, NOOK_H + 7, "#3b5f8a", null);
      box(c + 0.23, r + 0.12, c + 0.3, r + 0.32, NOOK_H, NOOK_H + 6, "#ee6c4d", null);
      box(c + 0.7, r + 0.15, c + 0.82, r + 0.27, NOOK_H, NOOK_H + 4, "#8b5237", null);
      blob(c + 0.76, r + 0.21, NOOK_H + 8, 4, "#3f8a5c");
      // the lamp under the shelf, lit while someone sits here
      box(c + 0.42, r + 0.06, c + 0.58, r + 0.3, NOOK_H - 9, NOOK_H - 4, "#2a2d36", null);
      flat(c + 0.44, r + 0.1, c + 0.56, r + 0.28, NOOK_H - 9.2, glow ? "#fde68a" : "#8a8170");
    }
    /** a kitchen island w×h tiles: cabinets, a stone worktop, stools on the near side */
    function drawIsland(p) {
      const x0 = p.c + 0.08;
      const x1 = p.c + p.w - 0.08;
      const y0 = p.r + 0.15;
      const y1 = p.r + p.h - 0.15;
      const zt = 22;
      box(x0 + 0.06, y0 + 0.06, x1 - 0.06, y1 - 0.06, 0, zt, "#5f8f7a");
      for (let i = 0; i < p.w * 2; i++) {
        const a = x0 + 0.1 + ((x1 - x0 - 0.2) * i) / (p.w * 2);
        const b = a + (x1 - x0 - 0.2) / (p.w * 2) - 0.04;
        yface(y1 - 0.06, a, b, 3, zt - 3, shade("#5f8f7a", -4)); // cabinet doors
        yface(y1 - 0.06, b - 0.1, b - 0.06, zt - 8, zt - 6, "#2a2d36"); // handles
      }
      box(x0, y0, x1, y1, zt, zt + 3, "#e8e4da");
      // a fruit bowl, two mugs, a laptop
      const mx = (x0 + x1) / 2;
      const my = (y0 + y1) / 2;
      box(mx - 0.16, my - 0.14, mx + 0.16, my + 0.14, zt + 3, zt + 6, "#f1ede2");
      blob(mx - 0.06, my - 0.02, zt + 8, 3, "#f59e0b");
      blob(mx + 0.06, my + 0.02, zt + 8, 3, "#ef4444");
      blob(mx, my + 0.06, zt + 9, 3, "#84cc16");
      for (const x of [x0 + 0.25, x1 - 0.35]) {
        box(x, y0 + 0.2, x + 0.1, y0 + 0.3, zt + 3, zt + 9, "#e8e0cf", null);
        flat(x + 0.01, y0 + 0.21, x + 0.09, y0 + 0.29, zt + 9, "#6b4a33");
      }
      // stools tucked under the near edge
      for (let i = 0; i < p.w; i++) {
        const sx = p.c + i + 0.5;
        const sy = y1 + 0.08;
        box(sx - 0.03, sy - 0.03, sx + 0.03, sy + 0.03, 0, 15, "#2a2d36", null);
        box(sx - 0.14, sy - 0.14, sx + 0.14, sy + 0.14, 2, 3, "#2a2d36", null);
        box(sx - 0.16, sy - 0.16, sx + 0.16, sy + 0.16, 15, 18, "#e07a3f");
      }
    }

    function drawPlant(c, r, big = 1) {
      const x0 = c + 0.5 - 0.2 * big;
      const x1 = c + 0.5 + 0.2 * big;
      const y0 = r + 0.5 - 0.2 * big;
      const y1 = r + 0.5 + 0.2 * big;
      box(x0, y0, x1, y1, 0, 8 * big, "#8b5237");
      flat(x0 - 0.03, y0 - 0.03, x1 + 0.03, y1 + 0.03, 8 * big, "#a56445", OUTLINE);
      flat(x0 + 0.04, y0 + 0.04, x1 - 0.04, y1 - 0.04, 8 * big, "#3b2a1e");
      const z = 9 * big;
      const n = 9;
      for (let i = 0; i < n; i++) {
        const ang = -Math.PI * (0.08 + (0.84 * i) / (n - 1)) - (i % 2 ? 0.1 : 0);
        leaf(c + 0.5, r + 0.5, z, (13 + (i % 3) * 3) * big, ang, i % 2 ? "#3f8a5c" : "#2e6b45");
      }
      for (let i = 0; i < 4; i++)
        leaf(
          c + 0.5,
          r + 0.5,
          z + 2 * big,
          (9 + (i % 2) * 3) * big,
          -Math.PI * (0.25 + i * 0.17),
          "#58a878",
        );
    }
    function drawCactus(c, r) {
      box(c + 0.3, r + 0.3, c + 0.7, r + 0.7, 0, 8, "#8b5237");
      flat(c + 0.27, r + 0.27, c + 0.73, r + 0.73, 8, "#a56445", OUTLINE);
      box(c + 0.42, r + 0.42, c + 0.58, r + 0.58, 8, 34, GREEN);
      box(c + 0.22, r + 0.44, c + 0.42, r + 0.54, 18, 22, GREEN);
      box(c + 0.22, r + 0.44, c + 0.3, r + 0.54, 22, 30, GREEN);
      box(c + 0.58, r + 0.46, c + 0.76, r + 0.56, 14, 18, GREEN);
      box(c + 0.7, r + 0.46, c + 0.76, r + 0.56, 18, 25, GREEN);
      blob(c + 0.5, r + 0.5, 36, 2, "#f9a8d4"); // a flower
    }
    function drawWater(now) {
      const c = WATER.c;
      const r = WATER.r;
      box(c + 0.28, r + 0.28, c + 0.72, r + 0.72, 0, 18, "#8a929e");
      yface(r + 0.72, c + 0.36, c + 0.64, 8, 11, "#2f3540");
      yface(r + 0.72, c + 0.42, c + 0.48, 9, 10, "#60a5fa");
      yface(r + 0.72, c + 0.52, c + 0.58, 9, 10, "#f87171");
      box(c + 0.34, r + 0.34, c + 0.66, r + 0.66, 18, 34, "#a9d4ee");
      flat(c + 0.4, r + 0.4, c + 0.6, r + 0.6, 34, "#d4ecfa");
      yface(r + 0.66, c + 0.38, c + 0.44, 20, 32, "rgba(255,255,255,0.45)");
      const t = (now / 900) % 1;
      blob(c + 0.5, r + 0.5, 20 + t * 12, 1.2, "rgba(255,255,255,0.8)");
    }
    /** Drawing helpers in a prop's own frame: u runs along its front, v towards it (both
     *  0..1 across the tile). The front looks south (+y, the default) or east (+x): the
     *  two sides the camera sees, so a prop against the west wall can face the room. */
    function frame(c, r, face) {
      const east = face === "east";
      const X = (u, v) => (east ? c + v : c + u);
      const Y = (u, v) => (east ? r + u : r + v);
      const rect = (u0, v0, u1, v1) => [
        Math.min(X(u0, v0), X(u1, v1)),
        Math.min(Y(u0, v0), Y(u1, v1)),
        Math.max(X(u0, v0), X(u1, v1)),
        Math.max(Y(u0, v0), Y(u1, v1)),
      ];
      return {
        box: (u0, v0, u1, v1, z0, z1, col, ink) => box(...rect(u0, v0, u1, v1), z0, z1, col, ink),
        flat: (u0, v0, u1, v1, z, col) => flat(...rect(u0, v0, u1, v1), z, col),
        front: (v, u0, u1, z0, z1, col) =>
          east
            ? xface(c + v, r + u0, r + u1, z0, z1, col)
            : yface(r + v, c + u0, c + u1, z0, z1, col),
        blob: (u, v, z, rad, col) => blob(X(u, v), Y(u, v), z, rad, col),
      };
    }

    function drawSnack() {
      const F = frame(SNACK.c, SNACK.r, SNACK.face);
      F.box(0.14, 0.2, 0.86, 0.8, 0, 42, "#7a5fb0");
      F.front(0.8, 0.22, 0.78, 12, 38, "#1a1420");
      const cols = ["#f87171", "#fbbf24", "#60a5fa", "#4ade80", "#f9a8d4"];
      for (let row = 0; row < 3; row++)
        for (let i = 0; i < 4; i++)
          F.front(
            0.8,
            0.26 + i * 0.11,
            0.33 + i * 0.11,
            17 + row * 7,
            21 + row * 7,
            cols[(i + row * 2) % cols.length],
          );
      F.front(0.8, 0.22, 0.78, 38, 41, "#fbbf24");
      F.front(0.8, 0.3, 0.7, 4, 9, "#2b2740");
    }
    const SPINES = ["#b3543f", "#4f7db3", "#5fa06a", "#b5793a", "#8a6bb3", "#c9a24a"];
    /** an image prop (packsmith's scripts/sprite.mjs): centred on the footprint, its bottom
     *  edge on the footprint's front corner, IMG_PX world units a pixel */
    function drawImageProp(p, img) {
      const w = img.width * IMG_PX;
      const h = img.height * IMG_PX;
      const x = P(p.c + p.w / 2, p.r + p.h / 2, 0).x - w / 2;
      const y = P(p.c + p.w, p.r + p.h, 0).y - h;
      g.imageSmoothingEnabled = true; // drawn finer than the world: let it shrink smoothly
      g.drawImage(img, x, y, w, h);
      g.imageSmoothingEnabled = false;
    }
    function drawShelf(s) {
      const c = s.c;
      const r = s.r;
      box(c, r + 0.04, c + 0.42, r + 0.96, 0, 40, "#b07548"); // shallow, against the wall
      // the books face the room (west); mirror them onto the visible east side as well
      xface(c + 0.42, r + 0.1, r + 0.9, 3, 38, "#6e4429"); // the dark inside of the case
      for (let row = 0; row < 3; row++) {
        const z = 4 + row * 12;
        xface(c + 0.42, r + 0.06, r + 0.94, z - 1, z, "#c98a5a"); // the shelf board
        const gap = (row + r) % 6; // one book missing per shelf
        for (let i = 0; i < 6; i++) {
          if (i === gap) continue;
          const y0 = r + 0.12 + i * 0.125;
          const h = 9 - ((i * 2 + row + r) % 4);
          xface(c + 0.42, y0, y0 + 0.1, z, z + h, SPINES[(i + row + r) % 6]);
          xface(c + 0.42, y0 + 0.02, y0 + 0.08, z + h - 3, z + h - 2, "rgba(255,255,255,0.45)"); // label
        }
        if (gap < 5) {
          // the neighbour leans into the gap
          const y0 = r + 0.12 + gap * 0.125;
          poly(
            [
              P(c + 0.42, y0 + 0.02, z),
              P(c + 0.42, y0 + 0.11, z),
              P(c + 0.42, y0 + 0.2, z + 7),
              P(c + 0.42, y0 + 0.11, z + 7),
            ],
            SPINES[(gap + 3) % 6],
          );
        }
      }
      if (r === LIBRARY_SHELVES[0].r) blob(c + 0.21, r + 0.5, 44, 3, "#58a878"); // a small plant on top
    }
    /** a sofa seen from the front (facing the viewer), two tiles wide */
    /** seat `i` of the sofa (each seat is its own depth slice, drawn left to right) */
    function drawSofa(p, i) {
      const first = i === 0;
      const last = i === p.w - 1;
      const x0 = first ? p.c + 0.06 : p.c + i;
      const x1 = last ? p.c + p.w - 0.06 : p.c + i + 1;
      const y0 = p.r + 0.1;
      const y1 = p.r + 0.92;
      box(x0, y0, x1, y1, 0, 7, "#8c3a47");
      box(
        x0 + (first ? 0.22 : 0.01),
        y0 + 0.28,
        x1 - (last ? 0.22 : 0.01),
        y1 - 0.02,
        7,
        11,
        "#b04a58",
      );
      box(x0, y0, x1, y0 + 0.28, 7, 26, "#a04050"); // the back, away from the viewer
      if (first) box(x0, y0 + 0.28, x0 + 0.22, y1, 7, 17, "#9a3a4a"); // arms
      if (last) box(x1 - 0.22, y0 + 0.28, x1, y1, 7, 17, "#9a3a4a");
      if (first) box(x0 + 0.3, y0 + 0.34, x0 + 0.52, y0 + 0.56, 11, 20, "#3fa6a0"); // a cushion
    }
    /** a plain rug under the lounge, w×h tiles */
    function drawRug(p) {
      const x0 = p.c + 0.1;
      const y0 = p.r + 0.1;
      const x1 = p.c + p.w - 0.1;
      const y1 = p.r + p.h - 0.1;
      flat(x0, y0, x1, y1, 0, "#2f7f7a", OUTLINE);
      flat(x0 + 0.14, y0 + 0.14, x1 - 0.14, y1 - 0.14, 0, "#3fa6a0");
      for (let x = x0 + 0.4; x < x1 - 0.3; x += 0.4)
        flat(x, y0 + 0.24, x + 0.06, y1 - 0.24, 0, "rgba(255,255,255,0.18)"); // a stripe weave
    }
    /** a low round coffee table with a book and a mug */
    function drawCoffeeTable(p) {
      const cx = p.c + 0.5;
      const cy = p.r + 0.5;
      box(cx - 0.05, cy - 0.05, cx + 0.05, cy + 0.05, 0, 8, "#2a2d36", null);
      const top = P(cx, cy, 9);
      g.beginPath();
      g.ellipse(top.x, top.y + 1.5, 21, 10.5, 0, 0, Math.PI * 2);
      g.fillStyle = shade(WOOD, -30);
      g.fill();
      g.beginPath();
      g.ellipse(top.x, top.y, 21, 10.5, 0, 0, Math.PI * 2);
      g.fillStyle = "#e8d2a8";
      g.fill();
      g.strokeStyle = OUTLINE;
      g.lineWidth = LINE;
      g.stroke();
      box(cx - 0.2, cy - 0.1, cx + 0.06, cy + 0.12, 9, 10.5, "#ee6c4d", null);
      box(cx + 0.12, cy - 0.12, cx + 0.22, cy - 0.02, 9, 14, "#f1ede2", null);
    }
    /** a floor lamp: a weighted base, a thin pole, a fabric shade */
    function drawFloorLamp(p) {
      const cx = p.c + 0.5;
      const cy = p.r + 0.5;
      box(cx - 0.14, cy - 0.14, cx + 0.14, cy + 0.14, 0, 2, "#2a2d36");
      box(cx - 0.02, cy - 0.02, cx + 0.02, cy + 0.02, 2, 46, "#2a2d36", null);
      box(cx - 0.18, cy - 0.18, cx + 0.18, cy + 0.18, 46, 58, "#f6e7c1");
      flat(cx - 0.12, cy - 0.12, cx + 0.12, cy + 0.12, 58, "#fde68a");
    }
    /** a coat stand by the door: a pole on a cross base, two coats and a hat */
    function drawCoatRack(p) {
      const cx = p.c + 0.5;
      const cy = p.r + 0.5;
      flat(cx - 0.22, cy - 0.03, cx + 0.22, cy + 0.03, 1, "#2a2d36");
      flat(cx - 0.03, cy - 0.22, cx + 0.03, cy + 0.22, 1, "#2a2d36");
      box(cx - 0.03, cy - 0.03, cx + 0.03, cy + 0.03, 0, 54, "#6b4a33", null);
      // coats hang from hooks on the two sides the camera sees
      box(cx - 0.2, cy + 0.04, cx + 0.06, cy + 0.14, 24, 48, "#3d5a80");
      box(cx + 0.04, cy - 0.18, cx + 0.14, cy + 0.06, 28, 50, "#d8604f");
      blob(cx, cy, 57, 6, "#2a2d36"); // a hat on top
      blob(cx, cy, 55, 9, shade("#2a2d36", 10));
    }
    /** a printer on a low stand: paper in, paper out, a status light */
    function drawPrinter(p, now) {
      const x0 = p.c + 0.14;
      const x1 = p.c + 0.86;
      const y0 = p.r + 0.12;
      const y1 = p.r + 0.82;
      box(x0, y0, x1, y1, 0, 14, "#5b6275");
      yface(y1, x0 + 0.1, x1 - 0.1, 4, 10, "#4a5062"); // the stand's paper drawer
      box(x0 + 0.04, y0 + 0.04, x1 - 0.04, y1 - 0.04, 14, 28, "#e4e6ea");
      flat(x0 + 0.1, y0 + 0.1, x1 - 0.3, y1 - 0.2, 28, "#c9ced6"); // the scanner lid
      box(x0 + 0.14, y0 + 0.08, x1 - 0.14, y0 + 0.16, 28, 34, "#f8f8f4", null); // paper in
      flat(x0 + 0.16, y1 - 0.2, x1 - 0.16, y1 + 0.04, 19, "#f8f8f4"); // a printout
      yface(
        y1 - 0.04,
        x1 - 0.2,
        x1 - 0.14,
        22,
        24,
        Math.floor(now / 900) % 2 ? "#4ade80" : "#16a34a",
      );
    }
    /** a filing cabinet: three drawers with handles */
    function drawCabinet(p) {
      box(p.c + 0.18, p.r + 0.2, p.c + 0.82, p.r + 0.8, 0, 32, "#8a929e");
      for (const z of [3, 13, 23]) {
        yface(p.r + 0.8, p.c + 0.24, p.c + 0.76, z, z + 8, "#9aa2ae");
        yface(p.r + 0.8, p.c + 0.42, p.c + 0.58, z + 5, z + 6, "#2f3540");
      }
      flat(p.c + 0.2, p.r + 0.22, p.c + 0.8, p.r + 0.78, 32, "#a9b2bd");
      flat(p.c + 0.3, p.r + 0.34, p.c + 0.55, p.r + 0.55, 32.4, "#f1ede2"); // some papers
    }
    function drawFridge(p) {
      const F = frame(p.c, p.r, p.face);
      F.box(0.12, 0.14, 0.88, 0.86, 0, 46, "#d9dde4");
      F.front(0.86, 0.12, 0.88, 26, 27, "#8a929e"); // the door split
      F.front(0.86, 0.7, 0.76, 29, 40, "#8a929e"); // handles
      F.front(0.86, 0.7, 0.76, 12, 22, "#8a929e");
      F.front(0.86, 0.22, 0.38, 34, 42, "#fbbf24"); // a note
      F.front(0.86, 0.42, 0.54, 30, 36, "#f87171"); // a magnet
      F.flat(0.18, 0.2, 0.82, 0.8, 46, "#eef0f4");
    }
    /** a kitchenette counter: worktop, sink with a tap, a microwave */
    function drawCounter(p, now) {
      const F = frame(p.c, p.r, p.face);
      const u0 = 0.02;
      const u1 = 0.98;
      const v0 = 0.1;
      const v1 = 0.9;
      F.box(u0, v0, u1, v1, 0, 15, "#c9b48a");
      F.front(v1, u0 + 0.06, u1 - 0.06, 2, 13, "#b09c74");
      F.front(v1, u0 + 0.44, u0 + 0.56, 9, 10, "#6b4a33");
      F.flat(u0 - 0.01, v0 - 0.01, u1 + 0.01, v1 + 0.01, 15, "#e8e4da");
      F.flat(u0 + 0.1, v0 + 0.22, u0 + 0.42, v1 - 0.22, 15, "#7d8794"); // sink
      F.box(u0 + 0.24, v0 + 0.08, u0 + 0.3, v0 + 0.16, 15, 24, "#aeb4c0", null); // tap
      F.box(u0 + 0.52, v0 + 0.12, u1 - 0.06, v0 + 0.62, 15, 27, "#aeb4c0"); // microwave
      F.front(v0 + 0.62, u0 + 0.56, u0 + 0.76, 17, 25, "#1c1f27");
      F.front(
        v0 + 0.62,
        u0 + 0.8,
        u0 + 0.86,
        17,
        25,
        Math.floor(now / 500) % 2 ? "#4ade80" : "#2a2d36",
      );
    }
    function drawBeanbag(p, idx) {
      const col = idx % 2 ? "#3fa6a0" : "#d8604f";
      flat(p.c + 0.12, p.r + 0.14, p.c + 0.95, p.r + 0.9, 0, "rgba(0,0,0,0.22)");
      blob(p.c + 0.5, p.r + 0.55, 6, 11, shade(col, -30));
      blob(p.c + 0.5, p.r + 0.5, 9, 10, col);
      blob(p.c + 0.45, p.r + 0.4, 15, 6, shade(col, 22));
    }
    function drawBin(p) {
      box(p.c + 0.3, p.r + 0.3, p.c + 0.7, p.r + 0.7, 0, 13, LEG);
      flat(p.c + 0.34, p.r + 0.34, p.c + 0.66, p.r + 0.66, 13, "#2f3540");
      flat(p.c + 0.4, p.r + 0.4, p.c + 0.5, p.r + 0.5, 14, "#f1ede2"); // a crumpled paper
    }
    let breakOn = false; // someone is on a break: the coffee machine steams
    function drawCoffee(p, now) {
      const F = frame(p.c, p.r, p.face);
      F.box(0.22, 0.25, 0.78, 0.75, 0, 20, "#d9534f");
      F.flat(0.26, 0.29, 0.74, 0.71, 20, "#d7dbe2"); // steel top
      F.front(0.75, 0.3, 0.7, 5, 13, "#1a1d24");
      F.front(0.75, 0.38, 0.62, 13, 17, "#2a2d36");
      F.front(0.75, 0.64, 0.7, 15, 17, Math.floor(now / 700) % 2 ? "#f87171" : "#fbbf24");
      F.box(0.42, 0.62, 0.58, 0.72, 5, 9, "#e8e0cf", null);
      drawSteam(p, now);
    }
    /** while someone is on a break the coffee machine steams */
    function drawSteam(p, now) {
      const F = frame(p.c, p.r, p.face);
      if (breakOn)
        for (let i = 0; i < 3; i++) {
          const t = (now / 1400 + i / 3) % 1;
          F.blob(
            0.5 + Math.sin(t * 7 + i) * 0.04,
            0.5,
            22 + t * 16,
            2.2,
            `rgba(255,255,255,${0.5 * (1 - t)})`,
          );
        }
    }
    function drawTable(now) {
      const x0 = TABLE.c0 + 0.08;
      const y0 = TABLE.r0 + 0.12;
      const x1 = TABLE.c1 + 0.92;
      const y1 = TABLE.r1 + 0.88;
      const img = PROP_IMG[TABLE.image];
      if (img && TABLE.c1 - TABLE.c0 === 1 && TABLE.r1 === TABLE.r0) {
        // the picture is a 2×1 table: its laptop's screen still blinks, drawn on top
        drawImageProp({ c: TABLE.c0, r: TABLE.r0, w: 2, h: 1 }, img);
        if (Math.floor(now / 900) % 2)
          yface(y0 + 0.26, x0 + 0.18, x0 + 0.46, 22 + 3, 22 + 10, "#2b3550");
        return;
      }
      const w = x1 - x0;
      const zt = 22;
      for (const [lx, ly] of [
        [x0 + 0.1, y0 + 0.08],
        [x1 - 0.2, y0 + 0.08],
        [x0 + 0.1, y1 - 0.18],
        [x1 - 0.2, y1 - 0.18],
      ])
        box(lx, ly, lx + 0.1, ly + 0.1, 0, zt - 4, "#5f4531", null);
      box(x0, y0, x1, y1, zt - 5, zt, "#9a7352");
      flat(x0 + 0.04, y0 + 0.04, x1 - 0.04, y1 - 0.04, zt, "#a97f5a");
      // papers in the middle, a laptop at one end, a mug at the other
      flat(x0 + w / 2 - 0.2, y0 + 0.2, x0 + w / 2 + 0.1, y0 + 0.5, zt + 0.2, "#f1ede2");
      flat(x0 + w / 2 - 0.12, y0 + 0.28, x0 + w / 2 + 0.18, y0 + 0.58, zt + 0.6, "#e4dfd0");
      box(x0 + 0.14, y0 + 0.22, x0 + 0.5, y0 + 0.5, zt, zt + 1, "#aeb4c0", null);
      box(x0 + 0.14, y0 + 0.22, x0 + 0.5, y0 + 0.26, zt + 1, zt + 11, "#1c1f27", null);
      if (Math.floor(now / 900) % 2)
        yface(y0 + 0.26, x0 + 0.18, x0 + 0.46, zt + 3, zt + 10, "#2b3550");
      box(x1 - 0.36, y1 - 0.4, x1 - 0.24, y1 - 0.28, zt, zt + 5, "#e8e0cf", null);
    }
    /** a free desk: its footprint and chair spot outlined on the floor, waiting for a hire */
    function drawDeskSpot(d) {
      const y0 = Math.min(d.deskR, d.seatR) + 0.1;
      const y1 = Math.max(d.deskR, d.seatR) + 0.9;
      g.save();
      g.setLineDash([4, 4]);
      flat(d.deskC - 0.25, y0, d.deskC + 1.25, y1, 0, "rgba(38,42,54,0.05)", "rgba(38,42,54,0.3)");
      g.restore();
    }

    /** the requests tray by the door: a sheet on it for each open request */
    function drawInbox(open) {
      const { c, r } = INBOX;
      const img = PROP_IMG[INBOX.image];
      if (img) drawImageProp({ c, r, w: 1, h: 1 }, img);
      else {
        box(c + 0.38, r + 0.38, c + 0.62, r + 0.62, 0, 14, LEG); // post
        box(c + 0.18, r + 0.22, c + 0.82, r + 0.78, 14, 18, "#e9dcb8"); // tray
      }
      for (let i = 0; i < Math.min(open, 6); i++) {
        const o = (i % 2) * 0.05;
        flat(
          c + 0.26 + o,
          r + 0.3 - o,
          c + 0.74 + o,
          r + 0.7 - o,
          18.6 + i * 1.3,
          "#fffdf5",
          OUTLINE,
        );
      }
      if (open) box(c + 0.7, r + 0.3, c + 0.76, r + 0.36, 18, 30, "#ee6c4d", null); // a flag up
    }

    /** height of the wall on a tile, 0 where there is none */
    function wallH(c, r) {
      const ch = grid[r]?.[c];
      if (ch !== "#" && ch !== "w") return 0;
      if (r === 0 || c === 0) return WALL_H;
      return r === ROWS - 1 || c === COLS - 1 ? 6 : 14;
    }
    const WALL_T = 0.3; // wall thickness, in tiles
    /** the wall's footprint on its tile: a thin slab whose inner face stays on the room's
     *  edge (x = 1 / y = 1 at the back, x = COLS-1 / y = ROWS-1 at the front), running on
     *  to the tile edge wherever the wall continues into a neighbour */
    function wallExtent(c, r) {
      const mid = (i, last) => (i === 0 ? 1 - WALL_T / 2 : i === last ? i + WALL_T / 2 : i + 0.5);
      const mx = mid(c, COLS - 1);
      const my = mid(r, ROWS - 1);
      return {
        x0: wallH(c - 1, r) ? c : mx - WALL_T / 2,
        x1: wallH(c + 1, r) ? c + 1 : mx + WALL_T / 2,
        y0: wallH(c, r - 1) ? r : my - WALL_T / 2,
        y1: wallH(c, r + 1) ? r + 1 : my + WALL_T / 2,
      };
    }
    function drawWallTile(c, r, ch) {
      const back = r === 0 || c === 0;
      const h = wallH(c, r);
      const { x0, x1, y0, y1 } = wallExtent(c, r);
      box(x0, y0, x1, y1, 0, h, back ? WALL_BACK : WALL_LOW, null);
      // ink only the outline of the whole wall: edges where it does not run on into a
      // neighbouring wall tile of the same height, so a run reads as one solid
      const same = (dc, dr) => wallH(c + dc, r + dr) === h;
      const n = same(0, -1);
      const sth = same(0, 1);
      const w = same(-1, 0);
      const e = same(1, 0);
      const lines = [];
      if (!n) lines.push([P(x0, y0, h), P(x1, y0, h)]);
      if (!e) lines.push([P(x1, y0, h), P(x1, y1, h)], [P(x1, y0, 0), P(x1, y1, 0)]);
      if (!sth) lines.push([P(x1, y1, h), P(x0, y1, h)], [P(x0, y1, 0), P(x1, y1, 0)]);
      if (!w) lines.push([P(x0, y1, h), P(x0, y0, h)]);
      if (!sth && !e) lines.push([P(x1, y1, 0), P(x1, y1, h)]); // the outer corner
      if (!sth && !w) lines.push([P(x0, y1, 0), P(x0, y1, h)]); // where a run ends
      if (!e && !n) lines.push([P(x1, y0, 0), P(x1, y0, h)]);
      if (back) {
        // wainscot, crown moulding and wallpaper stripes on the inner faces
        const face =
          r === 0
            ? (a, b, z0, z1, col) => yface(1, x0 + a * (x1 - x0), x0 + b * (x1 - x0), z0, z1, col)
            : (a, b, z0, z1, col) => xface(1, y0 + a * (y1 - y0), y0 + b * (y1 - y0), z0, z1, col);
        if (r === 0 || c === 0) {
          const rr = r === 0 ? 0 : 1; // west wall is the darker, right-hand face
          const sh = (col) => (rr ? shade(col, -22) : col);
          face(0, 1, 0, 18, sh("#f6e3b4"));
          face(0, 1, 18, 20, sh("#e07a3f"));
          face(0, 1, 0, 4, sh("#3d5a80"));
          face(0, 1, WALL_H - 4, WALL_H, sh("#fffaf0"));
          for (const o of [0.25, 0.5, 0.75]) face(o, o + 0.03, 21, WALL_H - 5, sh("#f4e6c6"));
        }
      } else if (ch === "w") flat(x0, y0, x1, y1, h, shade(WALL_LOW, 18));
      g.strokeStyle = OUTLINE;
      g.lineWidth = LINE;
      g.beginPath();
      for (const [p0, p1] of lines) {
        g.moveTo(p0.x, p0.y);
        g.lineTo(p1.x, p1.y);
      }
      g.stroke();
    }

    /** window with sky (by the hour), curtains and a sill: on the north wall (plane
     *  y = 1) or the west wall (x = 1) */
    function drawWindow(wall, at, len) {
      const z0 = 20;
      const z1 = 48;
      const zm = (z0 + z1) / 2;
      const sky = skyFor(hourNow());
      const pane = (a, b, za, zb, col) =>
        wall === "north" ? yface(1, a, b, za, zb, col) : xface(1, a, b, za, zb, col);
      pane(at - 0.06, at + len + 0.06, z0 - 2, z1 + 2, "#d9d3c4");
      pane(at, at + len, z0, zm, sky.bottom);
      pane(at, at + len, zm, z1, sky.top);
      if (sky.stars)
        for (const [a, z] of [
          [0.2, 44],
          [0.55, 40],
          [0.8, 45],
          [0.4, 30],
        ])
          pane(at + len * a, at + len * a + 0.03, z, z + 2, "#f1f5ff");
      pane(at + len / 2 - 0.02, at + len / 2 + 0.02, z0, z1, "#d9d3c4");
      pane(at, at + len, zm - 0.5, zm + 0.5, "#d9d3c4");
      pane(at - 0.1, at + len + 0.1, z0 - 4, z0 - 2, "#b8b09c"); // sill
      pane(at - 0.1, at + 0.2, z0 - 2, z1 + 4, "#9a3f4e"); // curtains
      pane(at + len - 0.2, at + len + 0.1, z0 - 2, z1 + 4, "#9a3f4e");
      pane(at - 0.1, at + len + 0.1, z1 + 2, z1 + 5, "#6b6f80"); // rod
    }

    /** a wall clock that shows the real time */
    function drawClock(c) {
      const o = P(c, 1, 0);
      const d = new Date();
      const hh = ((d.getHours() % 12) + d.getMinutes() / 60) / 12;
      const mm = d.getMinutes() / 60;
      g.save();
      g.transform(1, 0.5, 0, 1, o.x, o.y);
      g.translate(16, -40);
      g.fillStyle = "#3a3f4a";
      g.beginPath();
      g.ellipse(0, 0, 12, 12, 0, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = "#e8e0cf";
      g.beginPath();
      g.ellipse(0, 0, 10, 10, 0, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = "#3a3f4a";
      for (let i = 0; i < 12; i += 3)
        g.fillRect(
          Math.sin((i / 12) * 6.283) * 8 - 0.5,
          -Math.cos((i / 12) * 6.283) * 8 - 0.5,
          1.5,
          1.5,
        );
      g.strokeStyle = "#1c1f27";
      g.lineCap = "round";
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(0, 0);
      g.lineTo(Math.sin(hh * 6.283) * 5, -Math.cos(hh * 6.283) * 5);
      g.stroke();
      g.lineWidth = 1.2;
      g.beginPath();
      g.moveTo(0, 0);
      g.lineTo(Math.sin(mm * 6.283) * 8, -Math.cos(mm * 6.283) * 8);
      g.stroke();
      g.restore();
    }

    /** an image hung on the north wall (plane y = 1) */
    /** a framed picture on the north wall (plane y = 1): 0 = a landscape, 1 = colour blocks */
    /** a framed print on the north wall (from col `c`) or the west wall (from row `c`) */
    function drawPicture(c, w, variant, west = false) {
      const x0 = c + 0.14;
      const x1 = c + w - 0.14;
      const z0 = 28;
      const z1 = 48;
      const at1 = (a, z) => (west ? P(1, a, z) : P(a, 1, z));
      const face = (a, b, za, zb, fill, ink) =>
        poly([at1(a, zb), at1(b, zb), at1(b, za), at1(a, za)], fill, ink);
      face(x0, x1, z0, z1, "#8a5a3b", OUTLINE); // frame
      face(x0 + 0.06, x1 - 0.06, z0 + 2, z1 - 2, "#fffaf0"); // mat
      const a = x0 + 0.12;
      const b = x1 - 0.12;
      const lo = z0 + 4;
      const hi = z1 - 4;
      const at = (t) => a + (b - a) * t;
      if (variant === 0) {
        face(a, b, lo, hi, "#9fd3f0"); // sky
        face(at(0.62), at(0.8), hi - 6, hi - 3, "#ffd166"); // the sun
        face(a, b, lo, lo + 5, "#57cc99"); // hills
        face(at(0.15), at(0.55), lo + 5, lo + 8, "#3f9a6e");
      } else {
        face(a, b, lo, hi, "#fff4dc");
        face(a, at(0.45), lo, lo + 7, "#ee6c4d");
        face(at(0.45), b, lo + 4, hi, "#3d5a80");
        face(at(0.15), at(0.38), hi - 5, hi - 1, "#ffd166");
      }
    }

    function hangImage(img, c, w, zTop) {
      const o = P(c, 1, 0);
      g.save();
      g.transform(1, 0.5, 0, 1, o.x, o.y);
      g.imageSmoothingEnabled = false;
      g.drawImage(img, 0, -zTop, w * (TW / 2), img.height);
      g.restore();
    }

    /** the kanban board (shapes on the half-res layer, text on top later) */
    function drawBoardShapes(tasks, agents, now) {
      const o = boardOrigin();
      const w = BOARD.cols * (TW / 2);
      const h = BOARD_TOP - BOARD_Z;
      g.save();
      g.transform(1, 0.5, 0, 1, o.x, o.y);
      g.fillStyle = "#3a3f4a";
      g.fillRect(0, -BOARD_TOP - 2, w, h + 4);
      g.fillStyle = "#e9e6da";
      g.fillRect(2, -BOARD_TOP, w - 4, h);
      const colW = (w - 4) / 3;
      g.fillStyle = "#b6b0a0";
      g.fillRect(2 + colW, -BOARD_TOP, 1, h);
      g.fillRect(2 + colW * 2, -BOARD_TOP, 1, h);
      const counts = [0, 0, 0];
      for (const t of tasks.values()) {
        const col = BOARD_BUCKET[t.status] ?? 0;
        const row = counts[col]++;
        if (row > 2) continue;
        const x = 4 + col * colW;
        const y = -BOARD_TOP + 9 + row * 7;
        g.fillStyle = "#fbf8ee";
        g.fillRect(x, y, colW - 5, 5);
        g.fillStyle = palFor(t.assignee).shirt;
        g.fillRect(x, y, 3, 5);
        if (t.status === "failed") {
          g.fillStyle = "#f87171";
          g.fillRect(x, y, colW - 5, 1);
        }
        if (t.status === "revision") {
          g.fillStyle = "#fbbf24";
          g.fillRect(x + colW - 8, y, 3, 5);
        }
      }
      g.font = "bold 7px ui-monospace, monospace";
      g.textAlign = "center";
      g.fillStyle = "#5b5644";
      const names = ["TO DO", "DOING", "DONE"];
      for (let i = 0; i < 3; i++)
        g.fillText(
          counts[i] ? `${names[i]} ${counts[i]}` : names[i],
          2 + colW * i + colW / 2,
          -BOARD_TOP + 7,
        );
      g.restore();
      void agents;
      void now;
    }
    /** its TASKS tag, on the crisp layer with the other room labels */
    function drawBoardText(tasks, agents, now) {
      void tasks;
      const someoneAt = [...agents.values()].some((a) => a.boardUntil && now < a.boardUntil);
      const top = P(BOARD.c0 + BOARD.cols / 2, 1, BOARD_TOP + 8);
      tag(ctx, top.x, top.y, "TASKS", someoneAt ? "#93c5fd" : DIM);
    }

    /* ---------- agents ---------- */

    function ensure(a, id) {
      if (a.px !== undefined) {
        if (a.reskin) a.sheetPal = palForModel(a.model);
        a.reskin = false;
        return;
      }
      a.sheetPal = palFor(id);
      behaviour.init(a, id);
    }
    /** What the person is doing, and which way they face on screen. Grid down / right
     *  come towards the viewer (face visible); right / up lean to the screen's right. */
    function poseFor(a, seated, now) {
      const front = a.facing === "down" || a.facing === "right";
      const side = a.facing === "right" || a.facing === "up" ? 1 : -1;
      const toolActive = a.currentTool && now < (a.toolUntil || 0);
      const meeting = a.meetingUntil && now < a.meetingUntil;
      const typing =
        seated &&
        !meeting &&
        a.state === "working" &&
        !(toolActive && READ_TOOLS.test(a.currentTool));
      const step = a.moving ? (Math.floor(a.animT / 140) % 2 ? 1 : -1) : 0;
      return { front, side, seated, typing, step };
    }
    /** A toon person on the foot point (x, y): every part a filled, inked shape. */
    function drawPerson(x, y, pal, pose, now) {
      const { front, side, seated, typing, step } = pose;
      const part = (px, py, w, h, r, fill) => {
        g.beginPath();
        g.roundRect(x + px, y + py, w, h, r);
        g.fillStyle = fill;
        g.fill();
        g.strokeStyle = OUTLINE;
        g.lineWidth = LINE;
        g.stroke();
      };
      const dy = seated ? 6 : 0; // sitting puts the body lower, on the chair
      // legs: two while standing (one lifted per step), a lap when seated
      if (seated) part(-7 + side * 2, -15, 14, 6, 3, pal.pants);
      else
        for (const s of [-1, 1]) {
          const lift = step === s ? 2 : 0;
          part(s * 3.5 - 2.5 + lift * side, -14 - lift, 5, 14, 2, pal.pants);
          part(s * 3.5 - 3 + lift * side, -3 - lift, 6, 3, 1.5, pal.shoes);
        }
      // arms behind the body when seen from the front, in front of it from the back
      const arms = () => {
        for (const s of [-1, 1]) {
          const swing = step * s * 2;
          if (typing) {
            const tap = Math.floor(now / 120 + (s > 0 ? 1 : 0)) % 2;
            part(s * 8 - 2, -27 + dy, 4, 9, 2, pal.shirt);
            part(s * 8 - 2, -19 + dy - tap, 4, 3.5, 1.5, pal.skin);
          } else {
            part(s * 10 - 2, -30 + dy + swing, 4, 13, 2, pal.shirt);
            part(s * 10 - 2, -18 + dy + swing, 4, 3.5, 1.5, pal.skin);
          }
        }
      };
      if (front) arms();
      // body, with its shaded side away from the light
      part(-8, -32 + dy, 16, 19, 4, pal.shirt);
      g.fillStyle = pal.shirtDk;
      g.fillRect(x + 3.5, y - 30 + dy, 3.5, 15);
      if (!front) arms();
      // head, hair, eyes
      const hx = x + side;
      const hy = y - 41 + dy;
      const circle = (cx, cy, r, fill) => {
        g.beginPath();
        g.arc(cx, cy, r, 0, Math.PI * 2);
        g.fillStyle = fill;
        g.fill();
        g.strokeStyle = OUTLINE;
        g.lineWidth = LINE;
        g.stroke();
      };
      circle(hx, hy, 8.5, pal.skin);
      if (!front) circle(hx, hy - 0.5, 8.8, pal.hair);
      else {
        // a cap of hair with the fringe swept towards the side they face
        g.beginPath();
        g.arc(hx, hy, 8.8, Math.PI, 0);
        g.quadraticCurveTo(hx + side * 2, hy - 1, hx - side * 8.8, hy + 1);
        g.closePath();
        g.fillStyle = pal.hair;
        g.fill();
        g.stroke();
        g.fillStyle = OUTLINE;
        for (const ex of [-3, 3]) {
          g.beginPath();
          g.arc(hx + ex + side * 1.5, hy + 2, 1.2, 0, Math.PI * 2);
          g.fill();
        }
      }
    }
    function drawAgent(a, id, now) {
      const seated = behaviour.isSeated(a, now);
      const f = footOf(a);
      const bob = a.moving ? -Math.abs(Math.sin(a.animT / 90)) * 2 : 0;
      // shadow
      g.fillStyle = "rgba(0,0,0,0.3)";
      g.beginPath();
      g.ellipse(f.x, f.y, 13, 6, 0, 0, Math.PI * 2);
      g.fill();
      if (id === cam.followId || id === selectedId) {
        g.save();
        g.strokeStyle = "rgba(255,255,255,0.7)";
        g.setLineDash([4, 4]);
        g.lineWidth = 1.5;
        g.beginPath();
        g.ellipse(f.x, f.y, 19, 9, 0, 0, Math.PI * 2);
        g.stroke();
        g.restore();
      }
      const pose = poseFor(a, seated, now);
      drawPerson(f.x, f.y + bob, a.sheetPal, pose, now);
      if (a.onBreak && !a.moving && !a.leaving) {
        // a mug in hand, with a wisp of steam
        const mx = f.x + 9 * pose.side;
        const my = f.y - 22;
        g.fillStyle = "#f1ede2";
        g.fillRect(mx - 2, my, 5, 6);
        g.strokeStyle = OUTLINE;
        g.lineWidth = LINE;
        g.strokeRect(mx - 2, my, 5, 6);
        g.fillStyle = `rgba(255,255,255,${0.35 + 0.25 * Math.sin(now / 300)})`;
        g.fillRect(mx, my - 4 - (Math.floor(now / 400) % 2) * 2, 1.5, 3);
      }
    }
    function overlay(a, id, now) {
      const f = footOf(a);
      const color = STATE_COLOR[a.state] || DIM;
      const headY = f.y - 26 * SS - 6;
      if (a.state === "blocked") {
        ctx.beginPath();
        ctx.arc(f.x, f.y - 26, 18 + Math.sin(now / 150) * 3, 0, Math.PI * 2);
        ctx.strokeStyle = "#f87171";
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      const full = labels.showChip(a, id, { selectedId, hoverId, activeCount });
      const dot = a.state !== "idle" && !full ? STATE_COLOR[a.state] : null;
      const name = nameTag(ctx, f.x, headY, id, (a.sheetPal || palFor(id)).shirt, dot);
      if (a.state === "blocked") tag(ctx, f.x, name.y - 15, "needs approval", "#f87171");
      if (full) {
        const what = a.task ? String(a.task).replace(/\s+/g, " ") : "";
        statusChip(
          ctx,
          f.x,
          f.y + 8,
          what ? `${a.state} · ${what}` : a.state,
          color,
          a.state === "done" ? 0 : a.progress || 0,
        );
      }
      const gx = name.right + 7 * labels.scale();
      if (a.state === "thinking" && !a.moving && !a.badge) tag(ctx, gx, name.y + 1, "…", "#93c5fd");
      if (a.badge) {
        ctx.save();
        ctx.globalAlpha = 0.6 + Math.sin(now / 240) * 0.4;
        tag(ctx, gx, name.y + 1, a.badge.glyph, a.badge.color);
        ctx.restore();
      }
      if (a.libraryUntil && now < a.libraryUntil && !a.moving)
        tag(ctx, f.x, name.y - 15, `📖 ${a.librarySkill}`, "#fbbf24");
    }

    /* ---------- sparks when a task is done, lamps in the evening ---------- */

    const fx = ns.fx;
    const parts = fx ? fx.createParticles(160) : null;
    const lastState = new Map();
    const hex = (n) => `#${n.toString(16).padStart(6, "0")}`;
    function drawParticles() {
      if (!parts) return;
      for (const p of parts.list) {
        g.globalAlpha = Math.max(0, Math.min(1, (p.life / p.max) * 2)) * p.alpha;
        g.fillStyle = hex(p.color);
        const sz = p.size > 4 ? 4 : 2;
        g.fillRect(p.x, p.y, sz, sz);
      }
      g.globalAlpha = 1;
    }
    /** a soft pool of light on the floor (additive) */
    function pool(tx, ty, z, radius, rgb, alpha) {
      const p = P(tx, ty, z);
      const gr = g.createRadialGradient(p.x, p.y, 0, p.x, p.y, radius);
      gr.addColorStop(0, `rgba(${rgb},${alpha})`);
      gr.addColorStop(1, `rgba(${rgb},0)`);
      g.fillStyle = gr;
      g.fillRect(p.x - radius, p.y - radius, radius * 2, radius * 2);
    }
    /** lamps and screens light their surroundings; the darker the hour, the more */
    function drawLights(agents, meetingLit, phase, now) {
      const k = phase === "night" ? 1 : phase === "dusk" ? 0.6 : phase === "dawn" ? 0.3 : 0.12;
      g.save();
      g.globalCompositeOperation = "lighter";
      let di = 0;
      for (const id in DESKS) {
        const idx = di++;
        if (!deskWorking(agents, id)) continue;
        const d = DESKS[id];
        pool(d.deskC + 0.5, d.deskR + 0.5, 24, 64, "110,231,183", 0.3 * k); // the monitor
        if (isNook(d)) pool(d.deskC + 0.5, d.deskR + 0.5, 40, 40, "253,224,138", 0.34 * k);
        else if (idx % 2 === 0)
          pool(d.deskC - 0.05, d.deskR + 0.75, 34, 50, "253,224,138", 0.34 * k); // the lamp
      }
      for (const p of PROPS)
        if (p.sprite === "floor_lamp") pool(p.c + 0.5, p.r + 0.5, 50, 70, "253,224,138", 0.4 * k);
      if (meetingLit)
        pool(
          (TABLE.c0 + TABLE.c1 + 1) / 2,
          (TABLE.r0 + TABLE.r1 + 1) / 2,
          18,
          80,
          "147,197,253",
          0.3 * k + 0.1,
        );
      if (agents.size) {
        pool(
          SNACK.face === "east" ? SNACK.c + 0.9 : SNACK.c + 0.5,
          SNACK.face === "east" ? SNACK.r + 0.5 : SNACK.r + 0.9,
          20,
          50,
          "251,191,36",
          0.22 * k,
        );
        void now;
      }
      g.restore();
    }

    /* ---------- the office pet (?pet=gitcat | claudio | off) ---------- */

    const PET_ID = (new URLSearchParams(location.search).get("pet") || "gitcat").toLowerCase();
    // gitcat = a grey cat, claudio = a brown dog; anything else (or "off") = no pet
    const PETS = {
      gitcat: { fur: "#6b7280", belly: "#c7ccd6", ear: "#4b5160", dog: false },
      claudio: { fur: "#c98a4b", belly: "#f1d3a8", ear: "#8a5a2e", dog: true },
    };
    const pet = PETS[PET_ID] || null;
    const petAgent = { role: "pet", state: "idle" };
    behaviour.init(petAgent, "pet");
    petAgent.petRestUntil = -1; // choose a first destination straight away
    let petTimer = 0;
    /** The pet, toon like the people and about half their size: body, four legs,
     *  tail, head with ears (pointed for the cat, floppy for the dog). */
    function drawPet(now) {
      const f = footOf(petAgent);
      const front = petAgent.facing === "down" || petAgent.facing === "right";
      const side = petAgent.facing === "right" || petAgent.facing === "up" ? 1 : -1;
      const ink = (fill) => {
        g.fillStyle = fill;
        g.fill();
        g.strokeStyle = OUTLINE;
        g.lineWidth = LINE;
        g.stroke();
      };
      const oval = (cx, cy, rx, ry, fill) => {
        g.beginPath();
        g.ellipse(f.x + cx, f.y + cy, rx, ry, 0, 0, Math.PI * 2);
        ink(fill);
      };
      const step = petAgent.moving ? (Math.floor(petAgent.animT / 120) % 2 ? 1 : -1) : 0;
      g.fillStyle = "rgba(0,0,0,0.28)";
      g.beginPath();
      g.ellipse(f.x, f.y, 10, 4, 0, 0, Math.PI * 2);
      g.fill();
      // tail first, behind the body: it sways while the pet rests
      const sway = petAgent.moving ? 0 : Math.sin(now / (pet.dog ? 120 : 400)) * 2.5;
      g.beginPath();
      g.moveTo(f.x - side * 8, f.y - 9);
      g.quadraticCurveTo(
        f.x - side * 14,
        f.y - 12,
        f.x - side * 12 + sway,
        f.y - (pet.dog ? 15 : 20),
      );
      g.strokeStyle = OUTLINE;
      g.lineWidth = 4.5;
      g.lineCap = "round";
      g.stroke();
      g.strokeStyle = pet.fur;
      g.lineWidth = 2.4;
      g.stroke();
      g.lineCap = "butt";
      // legs: the far pair, the body, then the near pair
      const leg = (dx, lift) => {
        g.beginPath();
        g.roundRect(f.x + dx - 1.5, f.y - 6 - lift, 3, 6, 1.2);
        ink(pet.fur);
      };
      leg(-side * 5 + 1.5, step > 0 ? 1.5 : 0);
      leg(side * 5 + 1.5, step < 0 ? 1.5 : 0);
      oval(0, -8, 9, 5, pet.fur);
      if (front) oval(side * 1, -6.5, 5, 2.2, pet.belly);
      leg(-side * 5 - 1, step < 0 ? 1.5 : 0);
      leg(side * 5 - 1, step > 0 ? 1.5 : 0);
      // head
      const hx = side * 8;
      const hy = -14;
      if (pet.dog) {
        oval(hx, hy, 5.5, 5, pet.fur);
        if (front) oval(hx + side * 3.5, hy + 2, 2.6, 2, pet.belly);
      } else {
        for (const e of [-1, 1]) {
          g.beginPath();
          g.moveTo(f.x + hx + e * 4.5, f.y + hy - 1);
          g.lineTo(f.x + hx + e * 3.5, f.y + hy - 8);
          g.lineTo(f.x + hx + e * 0.5, f.y + hy - 4);
          g.closePath();
          ink(pet.ear);
        }
        oval(hx, hy, 5, 4.5, pet.fur);
      }
      if (front) {
        g.fillStyle = OUTLINE;
        for (const ex of [-2, 2]) {
          g.beginPath();
          g.arc(f.x + hx + ex + side, f.y + hy - 0.5, 0.9, 0, Math.PI * 2);
          g.fill();
        }
      }
      if (pet.dog) for (const e of [-1, 1]) oval(hx + e * 5, hy + 0.5, 1.8, 3.6, pet.ear); // floppy ears
    }

    /* ---------- the frame ---------- */

    let last = 0;
    function draw(agents, tasks, now, requests) {
      const dt = last ? Math.max(1, Math.min(48, now - last)) : 16;
      last = now;
      lastAgents = agents;
      let busy = false;
      let interactive = false;
      const taskMap = tasks || new Map();

      let meetingLit = false;
      for (const a of agents.values())
        if (a.meetingUntil && now < a.meetingUntil) meetingLit = true;

      if (camera.ease(agents)) busy = interactive = true;
      if (cam.drag) busy = interactive = true;
      camera.clamp();

      // the scene, in world space at screen resolution
      const kz = k * cam.zoom;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, canvas.width, canvas.height);
      g.setTransform(kz, 0, 0, kz, -cam.x * kz, -cam.y * kz);
      g.imageSmoothingEnabled = false;
      drawFloor(meetingLit);
      drawZones(agents);
      const anyBreak = [...agents.values()].some((a) => a.onBreak);
      breakOn = anyBreak;
      drawBreakRug(anyBreak);
      for (const id in DESKS) {
        if (!deskWorking(agents, id)) continue;
        const d = DESKS[id];
        flat(
          d.deskC - 0.35,
          d.deskR - 0.1,
          d.deskC + 1.35,
          d.seatR + 1.1,
          0,
          "rgba(110,231,183,0.14)",
        );
      }

      const items = [];
      const add = (key, fn) => items.push({ key, fn });
      // The north and west walls, and what hangs on them, are behind everything in the
      // room: they get a pass of their own, so a wide board / window / picture (one
      // depth key for several tiles) can never be painted over someone standing in front.
      const backItems = [];
      const addBack = (key, fn) => backItems.push({ key, fn });
      for (let r = 0; r < ROWS; r++)
        for (let c = 0; c < COLS; c++) {
          const ch = grid[r][c];
          if (ch !== "#" && ch !== "w") continue;
          (r === 0 || c === 0 ? addBack : add)(c + r + 1 - 0.01, () => drawWallTile(c, r, ch));
        }
      // windows: in the north wall left of the first painting, two in the west wall
      for (const [wall, at, len] of WINDOWS) addBack(at + len + 1, () => drawWindow(wall, at, len));
      addBack(BOARD.c0 + BOARD.cols + 1, () => drawBoardShapes(taskMap, agents, now));
      // wall decor (north wall), after the wall tiles it hangs on
      for (const p of PROPS) {
        // drawn props go by key ("clock", "cactus", …); an image path by its file stem
        const name = propName(p.sprite) || p.sprite;
        const dk = depthKey(p.c, p.r, p.c + p.w, p.r + p.h);
        if (p.c === 0 && p.r > 0 && name.startsWith("small_painting"))
          addBack(p.r + p.h + 0.2, () => drawPicture(p.r, p.h, name.endsWith("_2") ? 1 : 0, true));
        else if (p.r === 0 && name) {
          // after every wall tile it spans
          const k = p.c + (p.w || 1) + 0.2;
          if (name === "clock") addBack(k, () => drawClock(p.c));
          else if (name.startsWith("small_painting"))
            addBack(k, () => drawPicture(p.c, p.w, name.endsWith("_2") ? 1 : 0));
          else if (PROP_IMG[p.sprite])
            addBack(k, () => hangImage(PROP_IMG[p.sprite], p.c, p.w, 52));
        } else if (p.sprite === "sofa")
          // one slice per seat: a single key can't be both behind whoever walks past
          // its back and in front of whoever sits on its left
          for (let i = 0; i < p.w; i++) {
            const img = p.image && PROP_IMG[seatImage(p, i)];
            const seat = { c: p.c + i, r: p.r, w: 1, h: 1 };
            add(p.c + i + p.r + 1 - 0.4, () => (img ? drawImageProp(seat, img) : drawSofa(p, i)));
          }
        else if (name === "rug") add(-1, () => drawRug(p));
        else if (PROP_IMG[p.image])
          add(dk, () => {
            drawImageProp(p, PROP_IMG[p.image]);
            if (name === "coffee") drawSteam(p, now);
          });
        else if (name === "coffee_table") add(dk, () => drawCoffeeTable(p));
        else if (name === "floor_lamp") add(dk, () => drawFloorLamp(p));
        else if (name === "coat_rack") add(dk, () => drawCoatRack(p));
        else if (name === "printer") add(dk, () => drawPrinter(p, now));
        else if (p.sprite === "cabinet") add(dk, () => drawCabinet(p));
        else if (name === "cactus") add(dk, () => drawCactus(p.c, p.r));
        else if (name === "large_plant") add(dk, () => drawPlant(p.c + 0.5, p.r + 1, 1.6));
        else if (name === "bin") add(dk, () => drawBin(p));
        else if (name === "coffee") add(dk, () => drawCoffee(p, now));
        else if (p.sprite === "fridge") add(dk, () => drawFridge(p));
        else if (p.sprite === "counter") add(dk, () => drawCounter(p, now));
        else if (p.sprite === "beanbag") add(dk, () => drawBeanbag(p, p.r));
        else if (p.sprite === "island") add(dk, () => drawIsland(p));
        else if (PROP_IMG[p.sprite]) add(dk, () => drawImageProp(p, PROP_IMG[p.sprite]));
      }
      add(depthKey(TABLE.c0, TABLE.r0, TABLE.c1 + 1, TABLE.r1 + 1), () => drawTable(now));
      let di = 0;
      for (const id in DESKS) {
        const d = DESKS[id];
        const idx = di++;
        const taken = [...agents.values()].some((a) => a.desk === id && !a.leaving);
        if (isNook(d)) {
          // built in: the nook and its desk are always there, the chair comes with the hire
          const glow = deskWorking(agents, id);
          const k0 = d.deskC + d.deskR + 1;
          add(k0 - 0.05, () => drawNookBack(d));
          add(k0, () => drawDesk(d, glow, now, idx));
          add(k0 + 0.4, () => drawNookFront(d, taken));
          if (!taken) continue;
          add(d.seatC + d.seatR + 1 - 0.3, () => drawChairSeat(d));
          add(d.seatC + d.seatR + 1.3, () => drawChairBack(d));
          continue;
        }
        // a desk is set up only for whoever sits there; a free one is a marked spot
        if (!taken) {
          add(0, () => drawDeskSpot(d));
          continue;
        }
        const glow = deskWorking(agents, id);
        add(d.deskC + d.deskR + 1, () => drawDesk(d, glow, now, idx));
        add(d.seatC + d.seatR + 1 - 0.3, () => drawChairSeat(d));
        add(d.seatC + d.seatR + 1 + (d.face === "up" ? 0.3 : -0.45), () => drawChairBack(d));
      }
      for (const st of behaviour.meetingSeats()) {
        const d = { seatC: st.c, seatR: st.r, face: st.face === "up" ? "up" : "down" };
        add(st.c + st.r + 1 - 0.3, () => drawChairSeat(d));
        add(st.c + st.r + 1 + (d.face === "up" ? 0.3 : -0.45), () => drawChairBack(d));
      }
      // an object with a loaded image is drawn from it, else by its built-in drawing
      const pic = (o, draw) => () =>
        PROP_IMG[o.image] ? drawImageProp({ ...o, w: 1, h: 1 }, PROP_IMG[o.image]) : draw();
      for (const pl of PLANTS)
        add(
          pl.c + pl.r + 1,
          pic(pl, () => drawPlant(pl.c, pl.r)),
        );
      add(
        WATER.c + WATER.r + 1,
        pic(WATER, () => drawWater(now)),
      );
      const openRequests = [...(requests?.values() || [])].filter(
        (r) => r.status === "open",
      ).length;
      if (INBOX) add(INBOX.c + INBOX.r + 1, () => drawInbox(openRequests));
      add(SNACK.c + SNACK.r + 1, pic(SNACK, drawSnack));
      for (const s of LIBRARY_SHELVES)
        add(
          s.c + s.r + 1,
          pic(s, () => drawShelf(s)),
        );

      for (const [id, a] of agents) {
        ensure(a, id);
        behaviour.step(a, now, dt, agents);
        if (
          a.moving ||
          a.path.length ||
          a.badge ||
          (a.bubbleUntil || 0) > now ||
          (a.meetingUntil || 0) > now
        )
          busy = true;
        if (a.leaving && a.col === DOOR.c && a.row === DOOR.r && !a.path.length) {
          agents.delete(id);
          busy = true;
          continue;
        }
        add(a.px / PX + a.py / PX, () => drawAgent(a, id, now));
      }
      if (parts) {
        for (const [id, a] of agents) {
          const prev = lastState.get(id);
          lastState.set(id, a.state);
          if (prev && prev !== "done" && a.state === "done" && a.px !== undefined && !STILL) {
            const f = footOf(a);
            fx.burst(parts.emit, f.x, f.y - 26 * SS);
          }
        }
        parts.step(dt);
        if (parts.list.length) busy = true;
      }
      if (pet && !STILL) {
        behaviour.step(petAgent, now, dt, agents);
        add(petAgent.px / PX + petAgent.py / PX, () => drawPet(now));
      } else if (pet) add(petAgent.px / PX + petAgent.py / PX, () => drawPet(now));
      backItems.sort((p, q2) => p.key - q2.key);
      for (const it of backItems) it.fn();
      items.sort((p, q2) => p.key - q2.key);
      for (const it of items) it.fn();
      // evening and night: the room dims (the sky already follows the hour)
      const phase = skyFor(hourNow()).phase;
      if (phase === "night" || phase === "dusk") {
        g.save();
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.fillStyle = phase === "night" ? "rgba(8,14,44,0.24)" : "rgba(40,20,60,0.1)";
        g.fillRect(0, 0, canvas.width, canvas.height);
        g.restore();
      }
      drawLights(agents, meetingLit, phase, now);
      drawParticles();

      // the crisp overlays, in world space
      ctx.setTransform(kz, 0, 0, kz, -cam.x * kz, -cam.y * kz);
      labels.beginFrame();
      drawBoardText(taskMap, agents, now);
      const lab = (tx, ty, text, color, z = 0) => {
        const p = P(tx, ty, z);
        tag(ctx, p.x, p.y, text, color);
      };
      lab(
        (TABLE.c0 + TABLE.c1 + 1) / 2,
        (TABLE.r0 + TABLE.r1 + 1) / 2 - 0.2,
        "MEETING",
        meetingLit ? "#93c5fd" : DIM,
      );
      // on the near edge of the rug, clear of whatever stands in the middle
      const bc = BREAK_TILES.reduce((t, b) => t + b.c, 0) / BREAK_TILES.length + 0.5;
      const br = Math.max(...BREAK_TILES.map((b) => b.r)) + 1;
      lab(bc, br, "BREAK", anyBreak ? "#fbbf24" : DIM, 4);
      if (INBOX)
        lab(
          INBOX.c + 0.5,
          INBOX.r + 0.5,
          openRequests ? `REQUESTS ${openRequests}` : "REQUESTS",
          openRequests ? "#fbbf24" : DIM,
          30,
        );
      const anyReading = [...agents.values()].some((a) => a.libraryUntil && now < a.libraryUntil);
      lab(
        LIBRARY_SHELVES[0].c + 0.5,
        LIBRARY_SHELVES[0].r + 0.5,
        "LIBRARY",
        anyReading ? "#93c5fd" : DIM,
        54,
      );
      const labelled = [...agents].filter(([, a]) => a.px !== undefined);
      activeCount = labelled.filter(([, a]) => !a.leaving && a.state !== "idle").length;
      labelled.sort(([, p], [, q2]) => footOf(q2).y - footOf(p).y);
      for (const [id, a] of labelled) overlay(a, id, now);
      for (const [, a] of labelled) {
        if (a.bubble && now < a.bubbleUntil) {
          const f = footOf(a);
          bubble(ctx, f.x, f.y - 26 * SS - 8, a.bubble);
        }
      }

      ctx.setTransform(k, 0, 0, k, 0, 0);
      const gr = ctx.createRadialGradient(
        WORLD_W / 2,
        WORLD_H / 2,
        WORLD_H * 0.35,
        WORLD_W / 2,
        WORLD_H / 2,
        WORLD_H * 0.85,
      );
      gr.addColorStop(0, "rgba(0,0,0,0)");
      gr.addColorStop(1, "rgba(0,0,0,0.34)");
      ctx.fillStyle = gr;
      ctx.fillRect(0, 0, WORLD_W, WORLD_H);
      if (cam.zoom > 1.02 || cam.followId) {
        ctx.font = "10px ui-monospace, monospace";
        ctx.textAlign = "left";
        ctx.fillStyle = "rgba(232,236,242,0.45)";
        const hint = cam.followId ? `following ${cam.followId}` : "drag to pan";
        ctx.fillText(`${cam.zoom.toFixed(1)}×  ·  ${hint}  ·  dbl-click to reset`, 8, WORLD_H - 8);
      }
      // nothing is moving, but screens are scrolling and the coffee is steaming: a
      // slow idle animation (the host loop sleeps entirely once nobody works)
      if (!busy && pet && !STILL && petAgent.moving) return 3; // the pet is out for a walk
      if (!busy && !STILL && (anyBreak || [...agents.values()].some((a) => a.state === "working")))
        return 4;
      const level = busy ? (interactive ? 2 : 1) : 0;
      if (!level && pet && !STILL) {
        // the loop is going to sleep: wake it when the pet is done resting
        clearTimeout(petTimer);
        petTimer = setTimeout(wake, Math.max(400, petAgent.petRestUntil - now));
      }
      return level;
    }

    return {
      draw,
      resize,
      follow: (id) => {
        cam.followId = id || null;
        wake();
      },
      select: (id) => {
        selectedId = cam.followId = id || null;
        wake();
      },
      hotspot: (spot) => hotspots.add(spot),
    };
  }

  window.OfficeIsoRenderer = OfficeIsoRenderer;
})((window.OfficeRender = window.OfficeRender || {}));
