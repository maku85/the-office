// Pixel-art top-down office renderer. Sprites are baked once into offscreen
// atlases at startup (a shared tile/furniture atlas, one character sheet per
// agent) and blitted with drawImage — no per-frame primitive spam, and room for
// real detail and animation frames.
//
// The renderer is split into plain scripts that share `window.OfficeRender`
// (loaded in this order, no build step):
//   render.world.js    floor plan → constants, walkable grid, pathfinding
//   render.sprites.js  colours, palettes, tile atlas, character sheets, skins
//   render.labels.js   name plates, status chips, tags, speech bubbles
//   render.agents.js   where agents go and how they walk (pure movement logic)
//   render.input.js    clickable-scene registry (hotspots) + camera
//   render.js          this file: ties them together and draws the scene
//
// The FLOOR PLAN — grid + furniture + zones — is data, not code: it lives in
// public/office.layout.js (loaded first). Rearrange the office by editing that
// one file.

(function () {
  const { world, sprites, labels, input, behaviour } = window.OfficeRender;
  const {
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
    LIBRARY_SHELVES,
    TABLE,
    DOOR,
    BOARD,
    PROPS,
    PROP_IMG,
    ZONES,
    isImgPath,
    tileMask,
    WALL_GLYPHS,
    CARPET_GLYPHS,
    cx,
  } = world;
  const { R, A, palFor, palForModel, buildCharSheet, CW, CH, COL, ROW } = sprites;
  const { DIM, tag, nameTag, statusChip, bubble } = labels;

  const STATE_COLOR = {
    idle: "#8b93a3",
    thinking: "#93c5fd",
    working: "#6ee7b7",
    waiting: "#fbbf24",
    blocked: "#f87171",
    done: "#a7f3d0",
  };

  /* ---------- the task board on the wall ---------- */

  const BOARD_BUCKET = {
    queued: 0,
    active: 1,
    reviewing: 1,
    revision: 1,
    failed: 1,
    done: 2,
  };

  /** World-space box of the whiteboard (frame + its "TASKS" tag) — the click target. */
  function boardRect() {
    const x = BOARD.c0 * PX,
      w = BOARD.cols * PX;
    const y = ROWS * PX - SCALE * 15;
    return { x, y, w, h: SCALE * 15 };
  }

  /** the kanban whiteboard on the bottom wall */
  function drawBoard(ctx, tasks, agents, now) {
    const x = BOARD.c0 * PX + SCALE;
    const w = BOARD.cols * PX - SCALE * 2;
    const y = ROWS * PX - SCALE * 11;
    const h = SCALE * 10;
    R(ctx, x - SCALE, y - SCALE, w + SCALE * 2, h + SCALE * 2, "#3a3f4a"); // frame
    R(ctx, x, y, w, h, "#e9e6da"); // board
    const colW = w / 3;
    const labels = ["TO DO", "DOING", "DONE"];
    const totals = [0, 0, 0];
    for (const t of tasks.values()) totals[BOARD_BUCKET[t.status] ?? 0]++;
    ctx.font = "bold 7px ui-monospace, monospace";
    ctx.textAlign = "center";
    for (let i = 0; i < 3; i++) {
      if (i) R(ctx, x + i * colW, y + SCALE, 1, h - SCALE * 2, "#b6b0a0");
      ctx.fillStyle = "#5b5644";
      const label = totals[i] ? `${labels[i]} ${totals[i]}` : labels[i];
      ctx.fillText(label, x + i * colW + colW / 2, y + SCALE + 4);
    }
    const counts = [0, 0, 0];
    for (const t of tasks.values()) {
      const col = BOARD_BUCKET[t.status] ?? 0;
      const row = counts[col]++;
      if (row > 3) continue;
      const cx0 = x + col * colW + 3;
      const cy0 = y + SCALE * 2.2 + row * (SCALE * 1.7);
      R(ctx, cx0, cy0, colW - 6, SCALE * 1.4, "#fbf8ee");
      R(ctx, cx0, cy0, SCALE, SCALE * 1.4, palFor(t.assignee).shirt); // assignee stripe
      if (t.status === "failed") R(ctx, cx0, cy0, colW - 6, 1, "#f87171");
      if (t.status === "revision")
        R(ctx, cx0 + colW - 6 - SCALE, cy0, SCALE, SCALE * 1.4, "#fbbf24");
    }
    const someoneAt = [...agents.values()].some((a) => a.boardUntil && now < a.boardUntil);
    tag(ctx, x + w / 2, y - SCALE * 2, "TASKS", someoneAt ? "#93c5fd" : DIM);
  }

  /* ---------- renderer ---------- */

  function OfficeRenderer(canvas, onWake, onSelect, onBoard) {
    // Everything is laid out in world units (WORLD_W × WORLD_H). The backing
    // store is `k` device pixels per world unit, so text stays crisp on HiDPI
    // and the scene can fill whatever space the page gives it (see resize()).
    const WORLD_W = COLS * PX,
      WORLD_H = ROWS * PX;
    let k = 1;
    canvas.width = WORLD_W;
    canvas.height = WORLD_H;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = false;
    const wake = typeof onWake === "function" ? onWake : () => {};

    /** Fit the scene into a cssW × cssH box. When it costs little space the
     *  scale snaps down to a multiple of 1/SCALE, so every art pixel lands on a
     *  whole number of device pixels (no uneven pixel columns); otherwise
     *  filling the space wins. */
    function resize(cssW, cssH, dpr = 1) {
      const fill = Math.min(cssW / WORLD_W, cssH / WORLD_H);
      if (!(fill > 0)) return;
      let s = fill * dpr;
      const snapped = Math.floor(s * SCALE + 1e-6) / SCALE;
      if (snapped >= 1 && snapped >= s * 0.92) s = snapped;
      const bw = Math.round(WORLD_W * s),
        bh = Math.round(WORLD_H * s);
      if (bw === canvas.width && bh === canvas.height) return;
      k = s;
      labels.setScale(Math.max(1, Math.min(1.5, dpr / s)));
      canvas.width = bw;
      canvas.height = bh;
      canvas.style.width = `${bw / dpr}px`;
      canvas.style.height = `${bh / dpr}px`;
      ctx.imageSmoothingEnabled = false; // resizing resets context state
      wake();
    }

    const skin = sprites.createSkin(wake);
    sprites.loadPropImages(PROPS, PROP_IMG, isImgPath, wake);

    /* ---------- camera + clicks ---------- */

    let selectedId = null; // the agent whose card is open (outlives camera pans, unlike followId)
    let lastAgents = null;

    const inRect = (r, wx, wy) => wx >= r.x && wx <= r.x + r.w && wy >= r.y && wy <= r.y + r.h;
    function agentAt(wx, wy) {
      if (!lastAgents) return null;
      let hit = null,
        best = 22;
      for (const [id, a] of lastAgents) {
        if (a.px === undefined || a.leaving) continue;
        const d = Math.hypot(a.px - wx, a.py - wy - 18);
        if (d < best) {
          best = d;
          hit = id;
        }
      }
      return hit;
    }

    // Everything clickable in the scene is a hotspot: the highest priority under
    // the pointer gets the click, the hover cursor and the tooltip. A character
    // standing in front of the whiteboard wins over it. More can be added by the
    // host through `renderer.hotspot(...)`.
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
        hit: (wx, wy) => (inRect(boardRect(), wx, wy) ? "board" : null),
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
        canvas.style.cursor = hit ? hit.cursor : "grab";
        canvas.title = hit ? hit.title : "";
      },
      onTap: (w) => {
        const hit = hotspots.pick(w.x, w.y);
        if (hit) {
          hit.spot.click(hit.target);
        } else {
          // a click on empty floor drops the selection
          cam.followId = null;
          selectedId = null;
          if (onSelect) onSelect(null);
        }
      },
    });
    const cam = camera.state;

    const blit = (key, dx, dy, dw, dh) => {
      const s = A[key];
      ctx.drawImage(
        skin.atlas,
        s[0],
        s[1],
        s[2],
        s[3],
        dx,
        dy,
        dw ?? s[2] * SCALE,
        dh ?? s[3] * SCALE,
      );
    };
    /** blit one raw atlas rect [sx,sy,sw,sh] scaled up (for the edge overlays) */
    const blitRect = (s, dx, dy) =>
      ctx.drawImage(skin.atlas, s[0], s[1], s[2], s[3], dx, dy, s[2] * SCALE, s[3] * SCALE);

    function drawBackground(meetingLit) {
      R(ctx, 0, 0, WORLD_W, WORLD_H, "#0d0e12");
      for (let r = 0; r < ROWS; r++) {
        for (let cc = 0; cc < COLS; cc++) {
          const ch = grid[r][cc];
          const x = cc * PX,
            y = r * PX;
          if (ch === "#" || ch === "w") {
            blit(ch === "w" ? "wallInner" : "wall", x, y, PX, PX);
            blitRect(A.wallEdges[tileMask(cc, r, WALL_GLYPHS)], x, y);
          } else if (ch === "m") {
            blit("carpet", x, y, PX, PX);
            blitRect(A.carpetEdges[tileMask(cc, r, CARPET_GLYPHS)], x, y);
            if (meetingLit) R(ctx, x, y, PX, PX, "rgba(147,197,253,0.10)");
          } else if (ch === "d") blit("door", x, y, PX, PX);
          else blit((cc + r) % 2 ? "floor1" : "floor0", x, y, PX, PX);
        }
      }
    }

    /** faint wash + label around a role zone, only while someone works in it */
    function drawZones(ctx, agents) {
      const list = [...agents.values()];
      for (const z of ZONES) {
        if (!list.some((a) => z.desks.includes(a.desk) && !a.leaving)) continue;
        const x = z.c0 * PX,
          y = z.r0 * PX;
        const w = (z.c1 - z.c0 + 1) * PX,
          h = (z.r1 - z.r0 + 1) * PX;
        R(ctx, x, y, w, h, z.tint);
        ctx.save();
        ctx.strokeStyle = "rgba(255,255,255,0.09)";
        ctx.setLineDash([SCALE * 2, SCALE * 2]);
        ctx.strokeRect(x + SCALE, y + SCALE, w - SCALE * 2, h - SCALE * 2);
        ctx.restore();
        tag(ctx, x + w / 2, y + 13, z.label, "rgba(198,208,224,0.5)");
      }
    }

    function ensure(a, id) {
      if (a.px !== undefined) {
        // failover moved this agent to a different model — re-tint the avatar
        if (a.reskin) {
          a.reskin = false;
          a.sheetPal = palForModel(a.model);
          a.sheet = buildCharSheet(a.sheetPal);
        }
        return;
      }
      a.sheetPal = palFor(id);
      a.sheet = buildCharSheet(a.sheetPal);
      behaviour.init(a, id);
    }

    // tools that read / look things up → the calm "sit" pose; everything else
    // while working → the "type" pose
    const READ_TOOLS = /read|list|search|recall|fetch|find|browse|ask_|use_skill|review|get_/i;

    function frameFor(a, seated, now) {
      const dir = a.facing === "up" ? "up" : a.facing === "down" ? "down" : "side";
      let col;
      if (seated) {
        const toolActive = a.currentTool && now < (a.toolUntil || 0);
        if (a.state === "working") {
          col = toolActive && READ_TOOLS.test(a.currentTool) ? COL.sit : COL.type;
        } else {
          col = COL.sit;
        }
      } else if (a.moving) {
        col = Math.floor(a.animT / 140) % 2 ? COL.walkA : COL.walkB;
      } else {
        col = COL.idle;
      }
      return { sx: col * CW, sy: ROW[dir] * CH, flip: a.facing === "right" };
    }

    function drawAgent(ctx, a, now) {
      const seated =
        !a.moving &&
        !!DESKS[a.desk] &&
        a.col === DESKS[a.desk].seatC &&
        a.row === DESKS[a.desk].seatR &&
        ["working", "thinking", "idle", "done"].includes(a.state);
      const bob = a.moving ? -Math.abs(Math.sin(a.animT / 90)) * 2 : 0;
      const f = frameFor(a, seated, now);
      const w = CW * SCALE,
        h = CH * SCALE;
      const dx = Math.round(a.px - w / 2);
      const dy = Math.round(a.py - h + 6 * SCALE + bob);

      // shadow
      ctx.drawImage(
        skin.atlas,
        A.shadow[0],
        A.shadow[1],
        16,
        16,
        a.px - (11 * SCALE) / 2 - 6,
        a.py - 6,
        22,
        12,
      );

      if (f.flip) {
        ctx.save();
        ctx.translate(dx + w, 0);
        ctx.scale(-1, 1);
        ctx.drawImage(a.sheet, f.sx, f.sy, CW, CH, 0, dy, w, h);
        ctx.restore();
      } else {
        ctx.drawImage(a.sheet, f.sx, f.sy, CW, CH, dx, dy, w, h);
      }
    }

    function overlay(ctx, a, id, now) {
      const color = STATE_COLOR[a.state] || DIM;
      const headY = a.py - CH * SCALE + 4 * SCALE;

      if (a.state === "blocked") {
        ctx.beginPath();
        ctx.arc(a.px, a.py - 8 * SCALE, 16 + Math.sin(now / 150) * 3, 0, Math.PI * 2);
        ctx.strokeStyle = "#f87171";
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      const name = nameTag(ctx, a.px, headY, id, (a.sheetPal || palFor(id)).shirt);
      if (a.state === "blocked") tag(ctx, a.px, name.y - 15, "needs approval", "#f87171");
      // idle agents need no status line — it only adds clutter to the floor
      if (a.state !== "idle") {
        const what = a.task ? String(a.task).replace(/\s+/g, " ") : "";
        statusChip(
          ctx,
          a.px,
          a.py + 4,
          what ? `${a.state} · ${what}` : a.state,
          color,
          a.state === "done" ? 0 : a.progress || 0,
        );
      }
      // small glyphs ride on the right edge of the name plate
      const gx = name.right + 7 * labels.scale();
      if (a.state === "thinking" && !a.moving && !a.badge) tag(ctx, gx, name.y + 1, "…", "#93c5fd");

      // persistent status badge (approval needed / waiting on the manager) —
      // stays until the event clears it, pulses so it reads as "needs you"
      if (a.badge) {
        ctx.save();
        ctx.globalAlpha = 0.6 + Math.sin(now / 240) * 0.4;
        tag(ctx, gx, name.y + 1, a.badge.glyph, a.badge.color);
        ctx.restore();
      }

      // reading a skill: a little open book above the head + the skill name
      if (a.libraryUntil && now < a.libraryUntil) {
        const bx = a.px - 5 * SCALE;
        const by = headY - 7 * SCALE;
        R(ctx, bx, by, 10 * SCALE, 6 * SCALE, "#e8e0cf");
        R(ctx, bx + 5 * SCALE - 1, by, 2, 6 * SCALE, "#8a6a49");
        R(ctx, bx + SCALE, by + SCALE, 3 * SCALE, 1, "#8b93a3");
        R(ctx, bx + 6 * SCALE, by + SCALE, 3 * SCALE, 1, "#8b93a3");
        if (!a.moving) tag(ctx, a.px, by - 3, `📖 ${a.librarySkill}`, "#fbbf24");
      }
    }

    function deskGlowing(agents, deskId) {
      for (const a of agents.values())
        if (a.desk === deskId && a.state === "working" && !a.moving) return true;
      return false;
    }

    let last = 0;
    function draw(agents, tasks, now) {
      const dt = last ? Math.max(1, Math.min(48, now - last)) : 16;
      last = now;
      lastAgents = agents;

      // Does the scene still need animating after this frame? The host loop uses
      // it to stop scheduling rAF once everything is at rest (and to resume on
      // the next websocket message or camera input). Cosmetic sine-pulses don't
      // count — they just render mid-phase while asleep. The return value says
      // how fast to go: 0 = at rest, 1 = agents strolling / a huddle / a bubble
      // (30 fps is indistinguishable), 2 = the camera is moving (full rate).
      let busy = false;
      let interactive = false; // the camera is moving: needs the full frame rate

      let meetingLit = false;
      for (const a of agents.values())
        if (a.meetingUntil && now < a.meetingUntil) meetingLit = true;

      // ease the camera toward the followed agent
      if (camera.ease(agents)) busy = interactive = true;
      if (cam.drag) busy = interactive = true;
      camera.clamp();
      const kz = k * cam.zoom;
      ctx.setTransform(kz, 0, 0, kz, -cam.x * kz, -cam.y * kz);
      ctx.imageSmoothingEnabled = false;

      labels.beginFrame();
      drawBackground(meetingLit);
      drawZones(ctx, agents);

      // meeting table
      for (let cc = TABLE.c0; cc <= TABLE.c1; cc++)
        blit(
          "table",
          cc * PX,
          TABLE.r0 * PX + SCALE * 2,
          PX,
          (TABLE.r1 - TABLE.r0 + 1) * PX - SCALE * 4,
        );

      drawBoard(ctx, tasks || new Map(), agents, now);

      const items = [];
      for (const k in DESKS) {
        const d = DESKS[k];
        items.push({
          y: d.deskR * PX + PX,
          fn: () => {
            blit("chair", d.seatC * PX, d.seatR * PX, PX, PX);
            blit(d.face === "down" ? "deskDown" : "deskUp", d.deskC * PX, d.deskR * PX, PX, PX);
            if (deskGlowing(agents, k)) {
              ctx.save();
              ctx.globalAlpha = 0.16 + Math.sin(now / 220) * 0.05;
              R(ctx, d.deskC * PX - 6, d.deskR * PX - 4, PX + 12, PX, "#6ee7b7");
              ctx.restore();
            }
          },
        });
      }
      for (const pl of PLANTS)
        items.push({ y: pl.r * PX + PX, fn: () => blit("plant", pl.c * PX, pl.r * PX, PX, PX) });
      items.push({
        y: WATER.r * PX + PX,
        fn: () => blit("water", WATER.c * PX, WATER.r * PX, PX, PX),
      });
      for (const p of PROPS)
        items.push({
          y: (p.r + p.h) * PX,
          fn: () => {
            const dw = p.w * PX,
              dh = p.h * PX;
            if (A[p.sprite]) blit(p.sprite, p.c * PX, p.r * PX, dw, dh);
            else if (PROP_IMG[p.sprite])
              ctx.drawImage(PROP_IMG[p.sprite], p.c * PX, p.r * PX, dw, dh);
          },
        });

      // break room: a rug + a snack machine, bottom-left
      const anyBreak = [...agents.values()].some((a) => a.onBreak);
      for (const t of BREAK_TILES) {
        const x = t.c * PX,
          y = t.r * PX;
        R(
          ctx,
          x + SCALE,
          y + SCALE,
          PX - SCALE * 2,
          PX - SCALE * 2,
          anyBreak ? "#3a3350" : "#2b2740",
        );
        R(ctx, x + SCALE, y + SCALE, PX - SCALE * 2, SCALE, "#4a4468");
      }
      items.push({
        y: SNACK.r * PX + PX,
        fn: () => {
          const x = SNACK.c * PX,
            y = SNACK.r * PX;
          R(ctx, x + SCALE * 4, y + SCALE * 2, SCALE * 8, SCALE * 12, "#5a4a7a");
          R(ctx, x + SCALE * 5, y + SCALE * 3, SCALE * 5, SCALE * 6, "#1a1420");
          R(ctx, x + SCALE * 5, y + SCALE * 3, SCALE * 5, SCALE * 2, "#fbbf24");
          R(ctx, x + SCALE * 5, y + SCALE * 10, SCALE * 6, SCALE * 2, "#3a3350");
        },
      });

      // library: bookshelves along the right wall
      const SPINES = ["#b3543f", "#4f7db3", "#5fa06a", "#b5793a", "#8a6bb3", "#c9a24a"];
      for (const s of LIBRARY_SHELVES) {
        items.push({
          y: s.r * PX + PX,
          fn: () => {
            const x = s.c * PX,
              y = s.r * PX;
            R(ctx, x + SCALE, y + SCALE * 2, PX - SCALE * 2, PX - SCALE * 3, "#5c4530");
            for (let i = 0; i < 6; i++) {
              R(
                ctx,
                x + SCALE * 2 + i * SCALE * 2,
                y + SCALE * 3,
                SCALE * 1.6,
                SCALE * 4,
                SPINES[(i + s.r) % SPINES.length],
              );
              R(
                ctx,
                x + SCALE * 2 + i * SCALE * 2,
                y + SCALE * 8,
                SCALE * 1.6,
                SCALE * 4,
                SPINES[(i + s.r + 3) % SPINES.length],
              );
            }
            R(ctx, x + SCALE, y + SCALE * 7, PX - SCALE * 2, SCALE, "#5c4530");
          },
        });
      }

      for (const [id, a] of agents) {
        ensure(a, id);
        behaviour.step(a, now, dt, agents);
        if (
          a.moving ||
          a.path.length ||
          a.badge ||
          (a.bubbleUntil || 0) > now ||
          (a.meetingUntil || 0) > now
        ) {
          busy = true;
        }
        // a dismissed agent walks to the door, then leaves
        if (a.leaving && a.col === DOOR.c && a.row === DOOR.r && !a.path.length) {
          agents.delete(id);
          busy = true; // one more frame to repaint without it
          continue;
        }
        items.push({
          y: a.py,
          fn: () => {
            if (id === cam.followId || id === selectedId) {
              ctx.save();
              ctx.strokeStyle = "rgba(255,255,255,0.55)";
              ctx.setLineDash([3, 3]);
              ctx.lineWidth = 1.5;
              ctx.beginPath();
              ctx.ellipse(a.px, a.py, 12, 6, 0, 0, Math.PI * 2);
              ctx.stroke();
              ctx.restore();
            }
            drawAgent(ctx, a, now);
          },
        });
      }
      items.sort((p, q) => p.y - q.y);
      for (const it of items) it.fn();

      tag(
        ctx,
        cx((TABLE.c0 + TABLE.c1) / 2),
        4 * PX + PX / 2 + 4,
        "MEETING",
        meetingLit ? "#93c5fd" : DIM,
      );
      tag(ctx, cx(2.5), BREAK_TILES[0].r * PX - 2, "BREAK", anyBreak ? "#fbbf24" : DIM);
      const anyReading = [...agents.values()].some((a) => a.libraryUntil && now < a.libraryUntil);
      tag(ctx, cx(17.5), LIBRARY_SHELVES[0].r * PX - 2, "LIBRARY", anyReading ? "#93c5fd" : DIM);

      // agent labels last, nearest-to-camera first so they win the good spots
      const labelled = [...agents].filter(([, a]) => a.px !== undefined);
      labelled.sort(([, p], [, q]) => q.py - p.py);
      for (const [id, a] of labelled) overlay(ctx, a, id, now);
      for (const [, a] of labelled) {
        if (a.bubble && now < a.bubbleUntil)
          bubble(ctx, a.px, a.py - CH * SCALE + 4 * SCALE - 6, a.bubble);
      }

      // ── back to screen space for overlays ──
      ctx.setTransform(k, 0, 0, k, 0, 0);

      const g = ctx.createRadialGradient(
        WORLD_W / 2,
        WORLD_H / 2,
        WORLD_H * 0.32,
        WORLD_W / 2,
        WORLD_H / 2,
        WORLD_H * 0.78,
      );
      g.addColorStop(0, "rgba(0,0,0,0)");
      g.addColorStop(1, "rgba(0,0,0,0.36)");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, WORLD_W, WORLD_H);

      if (cam.zoom > 1.02 || cam.followId) {
        ctx.font = "10px ui-monospace, monospace";
        ctx.textAlign = "left";
        ctx.fillStyle = "rgba(232,236,242,0.45)";
        const hint = cam.followId ? `following ${cam.followId}` : "drag to pan";
        ctx.fillText(`${cam.zoom.toFixed(1)}×  ·  ${hint}  ·  dbl-click to reset`, 8, WORLD_H - 8);
      }

      return busy ? (interactive ? 2 : 1) : 0;
    }

    return {
      draw,
      resize,
      /** camera control for the host (e.g. click an agent in a panel) */
      follow: (id) => {
        cam.followId = id || null;
        wake();
      },
      /** highlight an agent (and follow it) without notifying onSelect */
      select: (id) => {
        selectedId = cam.followId = id || null;
        wake();
      },
      /** make something in the scene clickable — see createHotspots in render.input.js */
      hotspot: (spot) => hotspots.add(spot),
    };
  }

  window.OfficeRenderer = OfficeRenderer;
})();
