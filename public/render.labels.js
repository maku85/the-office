// Text overlays on the canvas: name plates, status chips, tags and speech
// bubbles. They keep a fixed on-screen size (the label scale) and are nudged off
// each other within a frame so two agents standing side by side don't print
// their names on top of each other. Only needs a 2D context, so the pure parts
// (fit, wrap, claim) load in Node for tests.

(function (ns) {
  const { COLS, PX } = ns.world;
  const { R } = ns.sprites;
  const INK = "#d7dbe3";
  const DIM = "#8b93a3";

  function wrap(ctx, text, maxW) {
    const words = String(text).split(/\s+/);
    const lines = [];
    let line = "";
    for (const w of words) {
      const t = line ? line + " " + w : w;
      if (ctx.measureText(t).width > maxW && line) {
        lines.push(line);
        line = w;
      } else line = t;
    }
    if (line) lines.push(line);
    return lines;
  }
  // Label scale: overlays (names, chips, bubbles) are drawn LS× larger when
  // the scene is shown below 1:1, so they never shrink past a readable size.
  let LS = 1;
  let WORLD_W = COLS * PX; // bubbles stay inside the scene (an isometric view is wider)
  function bubble(ctx, x, y, text) {
    ctx.font = "11px ui-monospace, monospace";
    const lines = wrap(ctx, text, 168).slice(0, 4);
    const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 14;
    const h = lines.length * 14 + 10;
    const bx = Math.max(4, Math.min(WORLD_W - w * LS - 4, x - (w * LS) / 2));
    const by = Math.max(4, y - h * LS);
    ctx.save();
    ctx.translate(bx, by);
    ctx.scale(LS, LS);
    R(ctx, 0, 0, w, h, "#1c1f27");
    ctx.strokeStyle = "#2c313c";
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, w | 0, h | 0);
    R(ctx, (x - bx) / LS - 3, h, 6, 5, "#1c1f27");
    ctx.fillStyle = INK;
    ctx.textAlign = "left";
    lines.forEach((l, i) => ctx.fillText(l, 7, 15 + i * 14));
    ctx.restore();
  }
  // Screen labels placed so far this frame. Agent labels are drawn in one pass
  // after the scene and nudged off anything already placed, so two agents
  // standing side by side don't print their names on top of each other.
  let placed = [];
  /** Reserve a w×h label box at (x0, y), stepping it by `dy` while it overlaps
   *  an earlier label. Returns the y it settled on. */
  function claim(x0, y, w, h, dy) {
    for (let tries = 0; dy && tries < 4; tries++) {
      const hit = placed.some(
        (p) => x0 < p.x + p.w + 2 && x0 + w + 2 > p.x && y < p.y + p.h && y + h > p.y,
      );
      if (!hit) break;
      y += dy;
    }
    placed.push({ x: x0, y, w, h });
    return y;
  }
  /** Truncate `text` with an ellipsis to fit `maxW` in the current font.
   *  Runs every frame for every label, so it must stay cheap whatever the input:
   *  cap the string first (no glyph is narrower than ~3px), then binary-search
   *  the cut — a handful of measureText calls, never one per character. */
  function fit(ctx, text, maxW) {
    const capped = text.length > maxW / 3 ? text.slice(0, Math.ceil(maxW / 3)) : text;
    if (capped === text && ctx.measureText(text).width <= maxW) return text;
    let lo = 0,
      hi = capped.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(`${capped.slice(0, mid)}…`).width <= maxW) lo = mid;
      else hi = mid - 1;
    }
    return `${capped.slice(0, Math.max(1, lo)).trimEnd()}…`;
  }
  /** run `fn` with the origin at (x, y) and the label scale applied */
  function scaled(ctx, x, y, fn) {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(LS, LS);
    fn();
    ctx.restore();
  }
  function tag(ctx, x, y, text, color) {
    ctx.font = "10px ui-monospace, monospace";
    const w = ctx.measureText(text).width + 8;
    placed.push({ x: x - (w * LS) / 2, y: y - 10 * LS, w: w * LS, h: 13 * LS });
    scaled(ctx, x, y, () => {
      R(ctx, -w / 2, -10, w, 13, "rgba(13,14,18,0.66)");
      ctx.textAlign = "center";
      ctx.fillStyle = color;
      ctx.fillText(text, 0, 0);
    });
  }
  /** name plate above an agent: a swatch of their shirt colour + their id */
  function nameTag(ctx, x, y, text, swatch, dot) {
    ctx.font = "600 10px ui-monospace, monospace";
    const w = ctx.measureText(text).width + 15 + (dot ? 9 : 0);
    y = claim(x - (w * LS) / 2, y - 10 * LS, w * LS, 14 * LS, -15 * LS) + 10 * LS;
    scaled(ctx, x, y, () => {
      R(ctx, -w / 2, -10, w, 14, "rgba(13,14,18,0.82)");
      R(ctx, -w / 2 + 4, -6, 5, 6, swatch);
      ctx.textAlign = "left";
      ctx.fillStyle = INK;
      ctx.fillText(text, -w / 2 + 12, 1);
      if (dot) R(ctx, w / 2 - 9, -5, 4, 4, dot); // what they are up to, when no chip says so
    });
    return { y, right: x + (w * LS) / 2 };
  }
  /** status chip under an agent's feet: state dot + what they're doing, with
   *  the task progress drawn as the chip's bottom edge */
  function statusChip(ctx, x, y, text, color, progress) {
    ctx.font = "10px ui-monospace, monospace";
    text = fit(ctx, text, 134);
    const w = ctx.measureText(text).width + 16;
    y = claim(x - (w * LS) / 2, y, w * LS, 15 * LS, 16 * LS);
    scaled(ctx, x, y, () => {
      R(ctx, -w / 2, 0, w, 14, "rgba(13,14,18,0.82)");
      R(ctx, -w / 2 + 4, 5, 4, 4, color);
      ctx.textAlign = "left";
      ctx.fillStyle = "#c6ccd6";
      ctx.fillText(text, -w / 2 + 11, 11);
      if (progress > 0) {
        R(ctx, -w / 2, 13, w, 2, "#2c313c");
        R(ctx, -w / 2, 13, w * Math.min(1, progress), 2, color);
      }
    });
  }

  /** Should this agent show its full status chip? Chips pile up when the office
   *  is busy, so the crowd gets a dot on the name plate instead; the full line
   *  stays for whoever is selected or under the pointer, for anything that needs
   *  a human (blocked / waiting), and when there are only one or two at work. */
  function showChip(a, id, view) {
    if (a.state === "idle") return false;
    if (id === view.selectedId || id === view.hoverId) return true;
    if (a.state === "blocked" || a.state === "waiting") return true;
    return view.activeCount <= 2;
  }

  ns.labels = {
    showChip,
    INK,
    DIM,
    wrap,
    bubble,
    claim,
    fit,
    scaled,
    tag,
    nameTag,
    statusChip,
    /** current label scale (see setScale) */
    scale: () => LS,
    setScale: (v) => {
      LS = v;
    },
    /** width of the scene bubbles must stay inside (default: the top-down plan) */
    setWorldWidth: (w) => {
      WORLD_W = w;
    },
    /** call once per frame before drawing labels: forgets the boxes placed last frame */
    beginFrame: () => {
      placed = [];
    },
  };
})((window.OfficeRender = window.OfficeRender || {}));
