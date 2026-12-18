// The office renderer: an isometric view. The engine only emits events; the agents'
// movement (render.agents.js), the camera and hotspots (render.input.js) and the
// labels (render.labels.js) are shared modules — this file is the projection and the
// art. Agents keep walking on the top-down world grid; every position is projected
// 2:1 onto the screen here.
//
// Furniture is built from procedural solids (boxes with a lit top and two shaded
// sides), the floor from diamonds. The scene is painted into a half-resolution
// canvas and scaled up with nearest-neighbour so shapes stay chunky like pixel
// art, while name plates and bubbles are drawn crisp on top.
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
  const OX = (ROWS * TW) / 2;
  const OY = WALL_H + 4;
  const WORLD_W = (COLS + ROWS) * (TW / 2);
  const WORLD_H = OY + (COLS + ROWS) * (TH / 2) + 4;
  const ART = 2; // world units per art pixel in the half-res layer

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
    ART,
    project,
    unproject,
    depthKey,
    propName,
  };

  /* ---------- palette ---------- */

  const { shade, palFor, palForModel, buildCharSheet, CW, CH, COL, ROW } = sprites;
  const { DIM, tag, nameTag, statusChip, bubble } = labels;

  const FLOOR_A = "#8a6c4d";
  const FLOOR_B = "#7f6347";
  const CARPET = "#4a5b78";
  const CARPET_LIT = "#5a6f92";
  const WALL_BACK = "#58627a"; // north / west walls (wallpaper)
  const WALL_LOW = "#4a4f5e"; // meeting-room and front walls
  const WOOD = "#8a6444";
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

  /* ---------- renderer ---------- */

  function OfficeIsoRenderer(canvas, onWake, onSelect, onBoard) {
    const { DESKS, PLANTS, WATER, SNACK, BREAK_TILES, LIBRARY_SHELVES, TABLE, DOOR, BOARD } = world;
    const { PROPS, PROP_IMG, ZONES, isImgPath, grid } = world;
    const wake = typeof onWake === "function" ? onWake : () => {};
    let k = 1;
    canvas.width = WORLD_W;
    canvas.height = WORLD_H;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    // the half-resolution layer the scene is painted into
    const lo = document.createElement("canvas");
    lo.width = Math.ceil(WORLD_W / ART);
    lo.height = Math.ceil(WORLD_H / ART);
    const g = lo.getContext("2d");
    labels.setWorldWidth(WORLD_W);

    function resize(cssW, cssH, dpr = 1) {
      const fill = Math.min(cssW / WORLD_W, cssH / WORLD_H);
      if (!(fill > 0)) return;
      let s = fill * dpr;
      // an art pixel (ART world units) should cover a whole number of device pixels
      const snapped = Math.floor(s * ART + 1e-6) / ART;
      if (snapped >= 1 && snapped >= s * 0.92) s = snapped;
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

    sprites.loadArt(wake);
    sprites.loadPropImages(PROPS, PROP_IMG, isImgPath, wake);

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

    const q = (v) => Math.round(v / ART) * ART; // snap to the art-pixel grid
    function poly(pts, fill, stroke) {
      g.beginPath();
      pts.forEach((p, i) => {
        const x = q(p.x);
        const y = q(p.y);
        if (i) g.lineTo(x, y);
        else g.moveTo(x, y);
      });
      g.closePath();
      g.fillStyle = fill;
      g.fill();
      if (stroke) {
        g.strokeStyle = stroke;
        g.lineWidth = ART * 0.5;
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
    const OUTLINE = "rgba(12,14,20,0.55)";
    /** a solid: lit top, two shaded sides, a soft shadow on the floor when it stands on it */
    function box(x0, y0, x1, y1, z0, z1, base, outline = OUTLINE) {
      if (z0 === 0 && outline)
        flat(x0 + 0.03, y0 + 0.03, x1 + 0.16, y1 + 0.16, 0, "rgba(0,0,0,0.2)");
      const left = shade(base, -30);
      const right = shade(base, -52);
      yface(y1, x0, x1, z0, z1, left);
      xface(x1, y0, y1, z0, z1, right);
      flat(x0, y0, x1, y1, z1, base, outline);
      if (outline) {
        g.strokeStyle = outline;
        g.lineWidth = ART * 0.5;
        g.beginPath();
        const pts = [P(x0, y1, z1), P(x0, y1, z0), P(x1, y1, z0), P(x1, y0, z0), P(x1, y0, z1)];
        pts.forEach((p, i) => {
          if (i) g.lineTo(q(p.x), q(p.y));
          else g.moveTo(q(p.x), q(p.y));
        });
        g.stroke();
      }
    }
    /** an ellipse standing on the screen at a tile position (leaves, bubbles, …) */
    function blob(tx, ty, z, r, fill) {
      const p = P(tx, ty, z);
      g.beginPath();
      g.ellipse(q(p.x), q(p.y), r, r * 0.85, 0, 0, Math.PI * 2);
      g.fillStyle = fill;
      g.fill();
    }
    /** a leaf: an ellipse rooted at (tx,ty,z), pointing `ang` radians, `len` long */
    function leaf(tx, ty, z, len, ang, fill) {
      const p = P(tx, ty, z);
      g.save();
      g.translate(q(p.x), q(p.y));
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
      ["west", 8.4, 1.8],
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
          else if (ch === "d") fill = "#2b2f3a";
          flat(c, r, c + 1, r + 1, 0, fill);
          if (ch !== "m" && ch !== "d") {
            // planks: a seam along the tile and staggered butt joints
            g.strokeStyle = "rgba(0,0,0,0.12)";
            g.lineWidth = 1;
            const seg = (a, b) => {
              g.beginPath();
              g.moveTo(q(a.x), q(a.y));
              g.lineTo(q(b.x), q(b.y));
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
        g.lineWidth = ART;
        g.beginPath();
        pts.forEach((p, i) => (i ? g.lineTo(q(p.x), q(p.y)) : g.moveTo(q(p.x), q(p.y))));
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
      flat(c0, r0, c1, r1, 0, lit ? "#5a4a7c" : "#4a3f68", "rgba(12,14,20,0.4)");
      flat(c0 + 0.12, r0 + 0.12, c1 - 0.12, r1 - 0.12, 0, lit ? "#6d5a96" : "#584b7c");
      flat(c0 + 0.22, r0 + 0.22, c1 - 0.22, r1 - 0.22, 0, lit ? "#8a6f4a" : "#6f5a3e");
      // a diamond motif in the middle
      const mx = (c0 + c1) / 2;
      const my = (r0 + r1) / 2;
      poly(
        [P(mx - 0.5, my, 0), P(mx, my - 0.5, 0), P(mx + 0.5, my, 0), P(mx, my + 0.5, 0)],
        lit ? "#d8b46a" : "#a88a52",
      );
      // fringe along the two short edges
      g.strokeStyle = "#cdbf9a";
      g.lineWidth = 1;
      for (let i = 0; i < 6; i++) {
        const t = c0 + 0.1 + ((c1 - c0 - 0.2) * i) / 5;
        const a = P(t, r1, 0);
        const b = P(t, r1 + 0.08, 0);
        g.beginPath();
        g.moveTo(q(a.x), q(a.y));
        g.lineTo(q(b.x), q(b.y));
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
    const LEG = "#4a3624";
    const GREEN = "#3f8a5c";

    /** swivel chair: a star base on casters, a cushion, arm rests and a back (drawn
     *  in two parts so a seated agent sits between the cushion and the back) */
    function drawChairSeat(d) {
      const c = d.seatC;
      const r = d.seatR;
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
      const y0 = up ? r + 0.74 : r + 0.18;
      box(c + 0.18, y0, c + 0.82, y0 + 0.08, 13, 32, GREEN);
      yface(y0 + 0.08, c + 0.26, c + 0.74, 25, 30, shade(GREEN, 22)); // headrest highlight
      for (const x of [c + 0.14, c + 0.8])
        box(x, r + 0.26, x + 0.06, r + 0.74, 13, 19, "#2a2d36", null);
    }

    function screenLines(plane, x0, x1, z0, z1, working, now) {
      const tick = Math.floor(now / 260);
      yface(plane, x0, x1, z0, z1, working ? "#0f2a1e" : "#1c2438");
      if (!working) {
        yface(plane, x0 + 0.04, x0 + 0.04 + (x1 - x0) * 0.4, z1 - 3, z1 - 2, "#3b4a6e");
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
      const x0 = c - 0.3;
      const x1 = c + 1.3;
      const y0 = r + 0.06;
      const y1 = r + 0.94;
      const zt = 22; // the top surface
      // legs, a drawer pedestal, then the top
      for (const [lx, ly] of [
        [x0 + 0.02, y0 + 0.02],
        [x1 - 0.1, y0 + 0.02],
        [x0 + 0.02, y1 - 0.1],
        [x1 - 0.1, y1 - 0.1],
      ])
        box(lx, ly, lx + 0.08, ly + 0.08, 0, zt - 4, LEG, null);
      box(x1 - 0.5, y0 + 0.06, x1 - 0.04, y1 - 0.06, 0, zt - 3, shade(WOOD, -24));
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
      box(cx - 0.3, my, cx + 0.3, my + 0.1, zt + 2, zt + 18, "#1c1f27");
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
      flat(x1 - 0.95, y1 - 0.4, x1 - 0.75, y1 - 0.12, zt + 0.4, "#f1ede2");
      flat(x1 - 0.9, y1 - 0.36, x1 - 0.7, y1 - 0.08, zt + 1, "#e4dfd0");
      box(x0 + 0.5, y1 - 0.34, x0 + 0.72, y1 - 0.14, zt, zt + 1.6, "#3b5f8a", null); // a notebook
      // a desk lamp on every other desk
      if (idx % 2 === 0) {
        box(x0 + 0.1, y1 - 0.24, x0 + 0.22, y1 - 0.12, zt, zt + 1, "#2a2d36", null);
        box(x0 + 0.15, y1 - 0.19, x0 + 0.17, y1 - 0.17, zt + 1, zt + 13, "#2a2d36", null);
        flat(x0 + 0.08, y1 - 0.28, x0 + 0.3, y1 - 0.08, zt + 13, glow ? "#fde68a" : "#d8d2b8");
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
    function drawSnack() {
      const c = SNACK.c;
      const r = SNACK.r;
      box(c + 0.14, r + 0.2, c + 0.86, r + 0.8, 0, 42, "#5a4a7a");
      yface(r + 0.8, c + 0.22, c + 0.78, 12, 38, "#1a1420");
      const cols = ["#f87171", "#fbbf24", "#60a5fa", "#4ade80", "#f9a8d4"];
      for (let row = 0; row < 3; row++)
        for (let i = 0; i < 4; i++)
          yface(
            r + 0.8,
            c + 0.26 + i * 0.11,
            c + 0.33 + i * 0.11,
            17 + row * 7,
            21 + row * 7,
            cols[(i + row * 2) % cols.length],
          );
      yface(r + 0.8, c + 0.22, c + 0.78, 38, 41, "#fbbf24");
      yface(r + 0.8, c + 0.3, c + 0.7, 4, 9, "#2b2740");
    }
    const SPINES = ["#b3543f", "#4f7db3", "#5fa06a", "#b5793a", "#8a6bb3", "#c9a24a"];
    function drawShelf(s) {
      const c = s.c;
      const r = s.r;
      box(c + 0.1, r + 0.04, c + 0.9, r + 0.96, 0, 40, "#6b4a33");
      // the books face the room (west); mirror them onto the visible east side as well
      for (let row = 0; row < 3; row++) {
        xface(c + 0.9, r + 0.08, r + 0.92, 4 + row * 12, 5 + row * 12, "#4a3322");
        for (let i = 0; i < 6; i++) {
          const y0 = r + 0.1 + i * 0.13;
          const h = 7 - ((i + row + r) % 3);
          xface(c + 0.9, y0, y0 + 0.1, 5 + row * 12, 5 + row * 12 + h, SPINES[(i + row + r) % 6]);
        }
      }
      if (r === LIBRARY_SHELVES[0].r) blob(c + 0.5, r + 0.5, 44, 3, "#58a878"); // a small plant on top
    }
    /** a sofa seen from the front (facing the viewer), two tiles wide */
    function drawSofa(p) {
      const x0 = p.c + 0.06;
      const x1 = p.c + p.w - 0.06;
      const y0 = p.r + 0.1;
      const y1 = p.r + 0.92;
      const mid = (x0 + x1) / 2;
      box(x0, y0, x1, y1, 0, 7, "#8c3a47");
      box(x0 + 0.22, y0 + 0.28, mid - 0.01, y1 - 0.02, 7, 11, "#b04a58");
      box(mid + 0.01, y0 + 0.28, x1 - 0.22, y1 - 0.02, 7, 11, "#b04a58");
      box(x0, y0, x1, y0 + 0.28, 7, 26, "#a04050"); // the back, away from the viewer
      box(x0, y0 + 0.28, x0 + 0.22, y1, 7, 17, "#9a3a4a"); // arms
      box(x1 - 0.22, y0 + 0.28, x1, y1, 7, 17, "#9a3a4a");
      box(x0 + 0.3, y0 + 0.34, x0 + 0.52, y0 + 0.56, 11, 20, "#3fa6a0"); // a cushion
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
      box(p.c + 0.12, p.r + 0.14, p.c + 0.88, p.r + 0.86, 0, 46, "#d9dde4");
      yface(p.r + 0.86, p.c + 0.12, p.c + 0.88, 26, 27, "#8a929e"); // the door split
      yface(p.r + 0.86, p.c + 0.7, p.c + 0.76, 29, 40, "#8a929e"); // handles
      yface(p.r + 0.86, p.c + 0.7, p.c + 0.76, 12, 22, "#8a929e");
      yface(p.r + 0.86, p.c + 0.22, p.c + 0.38, 34, 42, "#fbbf24"); // a note
      yface(p.r + 0.86, p.c + 0.42, p.c + 0.54, 30, 36, "#f87171"); // a magnet
      flat(p.c + 0.18, p.r + 0.2, p.c + 0.82, p.r + 0.8, 46, "#eef0f4");
    }
    /** a kitchenette counter: worktop, sink with a tap, a microwave */
    function drawCounter(p, now) {
      const x0 = p.c + 0.02;
      const x1 = p.c + 0.98;
      const y0 = p.r + 0.1;
      const y1 = p.r + 0.9;
      box(x0, y0, x1, y1, 0, 15, "#c9b48a");
      yface(y1, x0 + 0.06, x1 - 0.06, 2, 13, "#b09c74");
      yface(y1, x0 + 0.44, x0 + 0.56, 9, 10, "#6b4a33");
      flat(x0 - 0.01, y0 - 0.01, x1 + 0.01, y1 + 0.01, 15, "#e8e4da");
      flat(x0 + 0.1, y0 + 0.22, x0 + 0.42, y1 - 0.22, 15, "#7d8794"); // sink
      box(x0 + 0.24, y0 + 0.08, x0 + 0.3, y0 + 0.16, 15, 24, "#aeb4c0", null); // tap
      box(x0 + 0.52, y0 + 0.12, x1 - 0.06, y0 + 0.62, 15, 27, "#aeb4c0"); // microwave
      yface(y0 + 0.62, x0 + 0.56, x0 + 0.76, 17, 25, "#1c1f27");
      yface(
        y0 + 0.62,
        x0 + 0.8,
        x0 + 0.86,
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
      box(p.c + 0.3, p.r + 0.3, p.c + 0.7, p.r + 0.7, 0, 13, "#8a929e");
      flat(p.c + 0.34, p.r + 0.34, p.c + 0.66, p.r + 0.66, 13, "#2f3540");
      flat(p.c + 0.4, p.r + 0.4, p.c + 0.5, p.r + 0.5, 14, "#f1ede2"); // a crumpled paper
    }
    let breakOn = false; // someone is on a break: the coffee machine steams
    function drawCoffee(p, now) {
      box(p.c + 0.22, p.r + 0.25, p.c + 0.78, p.r + 0.75, 0, 20, "#3c4150");
      yface(p.r + 0.75, p.c + 0.3, p.c + 0.7, 5, 13, "#1a1d24");
      yface(p.r + 0.75, p.c + 0.38, p.c + 0.62, 13, 17, "#2a2d36");
      yface(
        p.r + 0.75,
        p.c + 0.64,
        p.c + 0.7,
        15,
        17,
        Math.floor(now / 700) % 2 ? "#f87171" : "#fbbf24",
      );
      box(p.c + 0.42, p.r + 0.62, p.c + 0.58, p.r + 0.72, 5, 9, "#e8e0cf", null);
      if (breakOn)
        for (let i = 0; i < 3; i++) {
          const t = (now / 1400 + i / 3) % 1;
          blob(
            p.c + 0.5 + Math.sin(t * 7 + i) * 0.04,
            p.r + 0.5,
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
    function drawWallTile(c, r, ch) {
      const back = r === 0 || c === 0;
      const front = r === ROWS - 1 || c === COLS - 1;
      const h = back ? WALL_H : front ? 6 : 14;
      box(c, r, c + 1, r + 1, 0, h, back ? WALL_BACK : WALL_LOW, "rgba(12,14,20,0.35)");
      if (back) {
        // wainscot, crown moulding and wallpaper stripes on the inner faces
        const face =
          r === 0
            ? (a, b, z0, z1, col) => yface(1, c + a, c + b, z0, z1, col)
            : (a, b, z0, z1, col) => xface(1, r + a, r + b, z0, z1, col);
        if (r === 0 || c === 0) {
          const rr = r === 0 ? 0 : 1; // west wall is the darker, right-hand face
          const sh = (col) => (rr ? shade(col, -22) : col);
          face(0, 1, 0, 18, sh("#454c60"));
          face(0, 1, 18, 20, sh("#6b7690"));
          face(0, 1, 0, 4, sh("#323847"));
          face(0, 1, WALL_H - 4, WALL_H, sh("#7b86a2"));
          for (const o of [0.25, 0.5, 0.75]) face(o, o + 0.03, 21, WALL_H - 5, sh("#626d88"));
        }
      } else if (ch === "w") flat(c, r, c + 1, r + 1, h, shade(WALL_LOW, 18));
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
      g.transform(1, 0.5, 0, 1, q(o.x), q(o.y));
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
    function hangImage(img, c, w, zTop) {
      const o = P(c, 1, 0);
      g.save();
      g.transform(1, 0.5, 0, 1, q(o.x), q(o.y));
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
      g.transform(1, 0.5, 0, 1, q(o.x), q(o.y));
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
      g.restore();
      void agents;
      void now;
    }
    /** its headings, on the crisp layer */
    function drawBoardText(tasks, agents, now) {
      const o = boardOrigin();
      const w = BOARD.cols * (TW / 2);
      ctx.save();
      ctx.transform(1, 0.5, 0, 1, o.x, o.y);
      ctx.font = "bold 7px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.fillStyle = "#5b5644";
      const totals = [0, 0, 0];
      for (const t of tasks.values()) totals[BOARD_BUCKET[t.status] ?? 0]++;
      const names = ["TO DO", "DOING", "DONE"];
      const colW = (w - 4) / 3;
      for (let i = 0; i < 3; i++)
        ctx.fillText(
          totals[i] ? `${names[i]} ${totals[i]}` : names[i],
          2 + colW * i + colW / 2,
          -BOARD_TOP + 7,
        );
      ctx.restore();
      const someoneAt = [...agents.values()].some((a) => a.boardUntil && now < a.boardUntil);
      const top = P(BOARD.c0 + BOARD.cols / 2, 1, BOARD_TOP + 8);
      tag(ctx, top.x, top.y, "TASKS", someoneAt ? "#93c5fd" : DIM);
    }

    /* ---------- agents ---------- */

    function ensure(a, id) {
      if (a.px !== undefined) {
        if (a.reskin || a.sheetEpoch !== sprites.charEpoch()) {
          if (a.reskin) a.sheetPal = palForModel(a.model);
          a.reskin = false;
          a.sheetEpoch = sprites.charEpoch();
          a.sheet = buildCharSheet(a.sheetPal);
        }
        return;
      }
      a.sheetPal = palFor(id);
      a.sheetEpoch = sprites.charEpoch();
      a.sheet = buildCharSheet(a.sheetPal);
      behaviour.init(a, id);
    }
    function frameFor(a, seated, now) {
      const dir = a.facing === "up" ? "up" : a.facing === "down" ? "down" : "side";
      let col;
      if (seated && a.meetingUntil && now < a.meetingUntil) {
        col = COL.sit; // at the meeting table: talking, not typing
      } else if (seated) {
        const toolActive = a.currentTool && now < (a.toolUntil || 0);
        if (a.state === "working") {
          col = toolActive && READ_TOOLS.test(a.currentTool) ? COL.sit : COL.type;
        } else col = COL.sit;
      } else if (a.moving) col = Math.floor(a.animT / 140) % 2 ? COL.walkA : COL.walkB;
      else col = COL.idle;
      return { sx: col * CW, sy: ROW[dir] * CH, flip: a.facing === "right" };
    }
    function drawAgent(a, id, now) {
      const seated = behaviour.isSeated(a, now);
      const f = footOf(a);
      const bob = a.moving ? -Math.abs(Math.sin(a.animT / 90)) * 2 : 0;
      const w = CW * SS;
      const h = CH * SS;
      const fr = frameFor(a, seated, now);
      const x = q(f.x - w / 2);
      const y = q(f.y - 26 * SS + bob + (seated ? 4 : 0));
      // shadow
      g.fillStyle = "rgba(0,0,0,0.3)";
      g.beginPath();
      g.ellipse(q(f.x), q(f.y), 13, 6, 0, 0, Math.PI * 2);
      g.fill();
      if (id === cam.followId || id === selectedId) {
        g.save();
        g.strokeStyle = "rgba(255,255,255,0.7)";
        g.setLineDash([4, 4]);
        g.lineWidth = 1.5;
        g.beginPath();
        g.ellipse(q(f.x), q(f.y), 19, 9, 0, 0, Math.PI * 2);
        g.stroke();
        g.restore();
      }
      g.imageSmoothingEnabled = false;
      const onBreak = a.onBreak && !a.moving && !a.leaving;
      if (fr.flip) {
        g.save();
        g.translate(x + w, 0);
        g.scale(-1, 1);
        g.drawImage(a.sheet, fr.sx, fr.sy, CW, CH, 0, y, w, h);
        g.restore();
      } else g.drawImage(a.sheet, fr.sx, fr.sy, CW, CH, x, y, w, h);
      if (onBreak) {
        // a mug in hand, with a wisp of steam
        const mx = q(f.x + 9);
        const my = q(y + h * 0.58);
        g.fillStyle = "#f1ede2";
        g.fillRect(mx, my, 4, 5);
        g.fillStyle = "#6b4a33";
        g.fillRect(mx, my, 4, 1);
        g.fillStyle = `rgba(255,255,255,${0.35 + 0.25 * Math.sin(now / 300)})`;
        g.fillRect(mx + 1, my - 3 - (Math.floor(now / 400) % 2) * 2, 1, 2);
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
        g.fillRect(q(p.x), q(p.y), sz, sz);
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
        if (idx % 2 === 0) pool(d.deskC - 0.05, d.deskR + 0.75, 34, 50, "253,224,138", 0.34 * k); // the lamp
      }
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
        pool(SNACK.c + 0.5, SNACK.r + 0.9, 20, 50, "251,191,36", 0.22 * k);
        void now;
      }
      g.restore();
    }

    /* ---------- the office pet (?pet=gitcat | claudio | off) ---------- */

    const PET_ID = (new URLSearchParams(location.search).get("pet") || "gitcat").toLowerCase();
    let petImg = null;
    const petAgent = { role: "pet", state: "idle" };
    behaviour.init(petAgent, "pet");
    petAgent.petRestUntil = -1; // choose a first destination straight away
    let petTimer = 0;
    if (/^[a-z]+$/.test(PET_ID) && PET_ID !== "off") {
      const im = new Image();
      im.onload = () => {
        petImg = im;
        wake();
      };
      im.onerror = () => {};
      im.src = `/assets/pixel-agents/pets/${PET_ID}.png`;
    }
    /** pet.png: row 0 / 1 = 16×32 frames (walk ×3, then idle ×3) facing down / up;
     *  row 2 = 32×32 walk frames facing right (left is flipped) */
    function drawPet(now) {
      const f = footOf(petAgent);
      const side = petAgent.facing === "left" || petAgent.facing === "right";
      const vert = petAgent.facing === "up" ? 1 : 0;
      let sx;
      let sy;
      let sw = 16;
      if (side) {
        sw = 32;
        sy = 64;
        sx = (petAgent.moving ? Math.floor(petAgent.animT / 150) % 3 : 1) * 32;
      } else {
        sy = vert * 32;
        sx = petAgent.moving
          ? (Math.floor(petAgent.animT / 150) % 3) * 16
          : (3 + (Math.floor(now / 500) % 3)) * 16;
      }
      // one art pixel = one world unit: exactly half the size of the people (and
      // half a pixel of the half-res layer), averaged down so it stays clean
      const w = sw;
      const h = 32;
      const x = q(f.x - w / 2);
      const y = q(f.y - 30);
      g.fillStyle = "rgba(0,0,0,0.28)";
      g.beginPath();
      g.ellipse(q(f.x), q(f.y), 7, 3, 0, 0, Math.PI * 2);
      g.fill();
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = "high";
      if (side && petAgent.facing === "left") {
        g.save();
        g.translate(x + w, 0);
        g.scale(-1, 1);
        g.drawImage(petImg, sx, sy, sw, 32, 0, y, w, h);
        g.restore();
      } else g.drawImage(petImg, sx, sy, sw, 32, x, y, w, h);
      g.imageSmoothingEnabled = false;
    }

    /* ---------- the frame ---------- */

    let last = 0;
    function draw(agents, tasks, now) {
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

      // scene → half-res layer (world → layer: zoom / ART)
      const z = cam.zoom / ART;
      g.setTransform(z, 0, 0, z, -cam.x * z, -cam.y * z);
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
      for (let r = 0; r < ROWS; r++)
        for (let c = 0; c < COLS; c++) {
          const ch = grid[r][c];
          if (ch === "#" || ch === "w") add(c + r + 1 - 0.01, () => drawWallTile(c, r, ch));
        }
      // windows: in the north wall left of the first painting, two in the west wall
      for (const [wall, at, len] of WINDOWS)
        add(wall === "north" ? at + len + 1 : at + len + 1, () => drawWindow(wall, at, len));
      // wall decor (north wall), after the wall tiles it hangs on
      for (const p of PROPS) {
        const name = propName(p.sprite);
        const dk = depthKey(p.c, p.r, p.c + p.w, p.r + p.h);
        if (p.r === 0 && PROP_IMG[p.sprite]) {
          if (name === "large_painting") continue; // the board hangs there
          if (name === "clock") {
            add(p.c + 1.2, () => drawClock(p.c));
            continue;
          }
          add(p.c + 1.2, () => hangImage(PROP_IMG[p.sprite], p.c, p.w, 52));
        } else if (p.sprite === "sofa") add(dk, () => drawSofa(p));
        else if (p.sprite === "cabinet") add(dk, () => drawCabinet(p));
        else if (name === "cactus") add(dk, () => drawCactus(p.c, p.r));
        else if (name === "large_plant") add(dk, () => drawPlant(p.c + 0.5, p.r + 1, 1.6));
        else if (name === "bin") add(dk, () => drawBin(p));
        else if (name === "coffee") add(dk, () => drawCoffee(p, now));
        else if (p.sprite === "fridge") add(dk, () => drawFridge(p));
        else if (p.sprite === "counter") add(dk, () => drawCounter(p, now));
        else if (p.sprite === "beanbag") add(dk, () => drawBeanbag(p, p.r));
        else if (PROP_IMG[p.sprite]) {
          // unknown prop: stand its image up on the footprint
          add(dk, () => {
            const img = PROP_IMG[p.sprite];
            const f = P(p.c + p.w / 2, p.r + p.h / 2, 0);
            g.drawImage(
              img,
              q(f.x - img.width),
              q(f.y - img.height * SS + 8),
              img.width * SS,
              img.height * SS,
            );
          });
        }
      }
      add(depthKey(TABLE.c0, TABLE.r0, TABLE.c1 + 1, TABLE.r1 + 1), () => drawTable(now));
      let di = 0;
      for (const id in DESKS) {
        const d = DESKS[id];
        const idx = di++;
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
      for (const pl of PLANTS) add(pl.c + pl.r + 1, () => drawPlant(pl.c, pl.r));
      add(WATER.c + WATER.r + 1, () => drawWater(now));
      add(SNACK.c + SNACK.r + 1, drawSnack);
      for (const s of LIBRARY_SHELVES) add(s.c + s.r + 1, () => drawShelf(s));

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
      if (petImg && !STILL) {
        behaviour.step(petAgent, now, dt, agents);
        add(petAgent.px / PX + petAgent.py / PX, () => drawPet(now));
      } else if (petImg) add(petAgent.px / PX + petAgent.py / PX, () => drawPet(now));
      items.sort((p, q2) => p.key - q2.key);
      for (const it of items) it.fn();
      drawBoardShapes(taskMap, agents, now);
      // evening and night: the room dims (the sky already follows the hour)
      const phase = skyFor(hourNow()).phase;
      if (phase === "night" || phase === "dusk") {
        g.save();
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.fillStyle = phase === "night" ? "rgba(8,14,44,0.24)" : "rgba(40,20,60,0.1)";
        g.fillRect(0, 0, lo.width, lo.height);
        g.restore();
      }
      drawLights(agents, meetingLit, phase, now);
      drawParticles();

      // half-res layer → canvas, then the crisp overlays in world space
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(lo, 0, 0, lo.width, lo.height, 0, 0, canvas.width, canvas.height);
      const kz = k * cam.zoom;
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
      lab(BREAK_TILES[0].c + 1, BREAK_TILES[0].r + 1, "BREAK", anyBreak ? "#fbbf24" : DIM, 54);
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
      if (!busy && petImg && !STILL && petAgent.moving) return 3; // the pet is out for a walk
      if (!busy && !STILL && (anyBreak || [...agents.values()].some((a) => a.state === "working")))
        return 4;
      const level = busy ? (interactive ? 2 : 1) : 0;
      if (!level && petImg && !STILL) {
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
