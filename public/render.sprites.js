// Pixel art, baked once: colour helpers, per-agent palettes, the tile / furniture
// atlas and one character sheet per agent. Everything is drawn procedurally onto
// offscreen canvases (see makeCanvas) and blitted with drawImage at runtime.
// The room surfaces + generic furniture are re-skinned at load from the bundled
// pixel-agents tiles (createSkin); /assets/office-tiles.png still replaces the
// whole tile atlas if present.

(function (ns) {
  /* ---------- colour helpers ---------- */

  /** HSL (h 0-360, s/l 0-1) → [r,g,b] 0-255. */
  function hslRgb(h, s, l) {
    const a = s * Math.min(l, 1 - l);
    const f = (n) => {
      const k = (n + h / 30) % 12;
      return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    return [f(0), f(8), f(4)];
  }
  /** [r,g,b] 0-255 → [h 0-360, s 0-1, l 0-1]. */
  function rgbHsl(r, g, b) {
    r /= 255;
    g /= 255;
    b /= 255;
    const mx = Math.max(r, g, b),
      mn = Math.min(r, g, b),
      l = (mx + mn) / 2;
    if (mx === mn) return [0, 0, l];
    const d = mx - mn;
    const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    const h =
      mx === r
        ? ((g - b) / d + (g < b ? 6 : 0)) * 60
        : mx === g
          ? ((b - r) / d + 2) * 60
          : ((r - g) / d + 4) * 60;
    return [h, s, l];
  }
  /** HSL (h 0-360, s/l 0-100) → #rrggbb, so the palette can hand `shade()` hex. */
  function hslHex(h, s, l) {
    return (
      "#" +
      hslRgb(h, s / 100, l / 100)
        .map((v) => v.toString(16).padStart(2, "0"))
        .join("")
    );
  }

  function shade(hex, amt) {
    const n = parseInt(hex.slice(1), 16);
    const cl = (v) => Math.max(0, Math.min(255, v));
    const r = cl(((n >> 16) & 255) + amt);
    const g = cl(((n >> 8) & 255) + amt);
    const b = cl((n & 255) + amt);
    return "#" + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1);
  }

  const AGENT_PAL = {
    carol: { hair: "#6b4a2a", shirt: "#b3543f" },
    bob: { hair: "#2e2e2e", shirt: "#4f7db3" },
    alice: { hair: "#b5793a", shirt: "#5fa06a" },
  };
  const PAL_CACHE = new Map();
  let palCount = 0;
  function makePal(hair, shirt) {
    return {
      skin: "#e8b98f",
      skinDk: "#c9976f",
      hair,
      hairDk: shade(hair, -34),
      shirt,
      shirtDk: shade(shirt, -34),
      pants: "#3a3a44",
      shoes: "#22232b",
      line: "#1b1c22",
    };
  }
  function palFor(id) {
    const cached = PAL_CACHE.get(id);
    if (cached) return cached;
    const base = AGENT_PAL[id];
    let hair, shirt;
    if (base) {
      hair = base.hair;
      shirt = base.shirt;
    } else {
      // golden-angle hue spacing → each new hire looks as distinct as possible
      // (offset so the first hire isn't carol's red)
      const hue = Math.round((50 + palCount++ * 137.508) % 360);
      shirt = hslHex(hue, 44, 52);
      hair = hslHex((hue + 200) % 360, 16, 24);
    }
    const pal = makePal(hair, shirt);
    PAL_CACHE.set(id, pal);
    return pal;
  }
  // hue derived from the model name → the avatar visibly changes "who" it is
  // when a failover chain moves an agent to a different model.
  function palForModel(model) {
    let h = 0;
    for (let i = 0; i < (model || "").length; i++) h = (h * 31 + model.charCodeAt(i)) >>> 0;
    const hue = h % 360;
    return makePal(hslHex((hue + 200) % 360, 16, 24), hslHex(hue, 46, 50));
  }

  /* ---------- offscreen canvas ---------- */

  function makeCanvas(w, h) {
    let cv;
    if (typeof OffscreenCanvas === "function") cv = new OffscreenCanvas(w, h);
    else {
      cv = document.createElement("canvas");
      cv.width = w;
      cv.height = h;
    }
    const c = cv.getContext("2d");
    c.imageSmoothingEnabled = false;
    return { cv, c };
  }
  const R = (c, x, y, w, h, col) => {
    c.fillStyle = col;
    c.fillRect(x | 0, y | 0, Math.ceil(w), Math.ceil(h));
  };

  /* ---------- tile / furniture atlas ---------- */
  // Layout (in 16px cells): keyed rects returned as [sx, sy, sw, sh].

  const A = {}; // name -> [sx,sy,sw,sh]
  function buildTileAtlas() {
    const { cv, c } = makeCanvas(256, 160);

    // --- floor variants (16x16) ---
    function floor(sx, base) {
      R(c, sx, 0, 16, 16, base);
      R(c, sx, 0, 16, 16, base);
      for (let i = 0; i < 10; i++) {
        const px = sx + ((i * 7 + 3) % 15);
        const py = (i * 5 + 2) % 15;
        R(c, px, py, 1, 1, shade(base, i % 2 ? 6 : -6));
      }
      R(c, sx, 15, 16, 1, shade(base, -10));
      R(c, sx + 15, 0, 1, 16, shade(base, -10));
    }
    floor(0, "#242833");
    A.floor0 = [0, 0, 16, 16];
    floor(16, "#20242e");
    A.floor1 = [16, 0, 16, 16];

    // carpet (woven) — flat base; the rug border comes from the autotile overlay
    function carpet(sx) {
      R(c, sx, 0, 16, 16, "#3a3350");
      for (let y = 0; y < 16; y += 2)
        for (let x = 0; x < 16; x += 2) R(c, sx + x + ((y / 2) % 2), y, 1, 1, "#453c63");
    }
    carpet(32);
    A.carpet = [32, 0, 16, 16];

    // wall bases — flat body; crown / shadow / side edges come from the overlay
    R(c, 48, 0, 16, 16, "#3b3f4a");
    A.wall = [48, 0, 16, 16];
    R(c, 64, 0, 16, 16, "#40454f");
    A.wallInner = [64, 0, 16, 16];

    // ── auto-tile edge overlays ────────────────────────────────────
    // 16 cells indexed by a 4-bit "same-material neighbour" mask
    // (1=N, 2=E, 4=S, 8=W). A strip is drawn on every side whose bit is 0,
    // so runs stay seamless and only the exposed edges get a border.
    A.wallEdges = [];
    for (let m = 0; m < 16; m++) {
      const ex = m * 16,
        ey = 16;
      if (!(m & 1)) {
        R(c, ex, ey, 16, 4, "#565c6b");
        R(c, ex, ey + 4, 16, 1, "#2c2f38");
      }
      if (!(m & 4)) R(c, ex, ey + 13, 16, 3, "#23252d");
      if (!(m & 8)) R(c, ex, ey, 3, 16, "#31353f");
      if (!(m & 2)) R(c, ex + 13, ey, 3, 16, "#31353f");
      A.wallEdges.push([ex, ey, 16, 16]);
    }
    A.carpetEdges = [];
    for (let m = 0; m < 16; m++) {
      const ex = m * 16,
        ey = 32;
      if (!(m & 1)) R(c, ex, ey, 16, 2, "rgba(255,255,255,0.15)");
      if (!(m & 4)) R(c, ex, ey + 14, 16, 2, "rgba(0,0,0,0.28)");
      if (!(m & 8)) R(c, ex, ey, 2, 16, "rgba(255,255,255,0.10)");
      if (!(m & 2)) R(c, ex + 14, ey, 2, 16, "rgba(255,255,255,0.10)");
      A.carpetEdges.push([ex, ey, 16, 16]);
    }

    // door (floor with frame nub)
    R(c, 80, 0, 16, 16, "#242833");
    R(c, 80, 0, 2, 16, "#4a3f2e");
    R(c, 94, 0, 2, 16, "#4a3f2e");
    A.door = [80, 0, 16, 16];

    // --- desk, 16x16, monitor on the "north" edge (for up-facing seat) ---
    function desk(sx, down) {
      const top = down ? 3 : 6;
      R(c, sx + 1, top, 14, 8, "#7a5a3d");
      R(c, sx + 1, top, 14, 1, "#906c49");
      R(c, sx + 1, top + 7, 14, 1, "#5c4530");
      // wood grain
      R(c, sx + 3, top + 3, 10, 1, "#6c4f34");
      R(c, sx + 5, top + 5, 8, 1, "#6c4f34");
      // drawer
      R(c, sx + 10, top + 2, 4, 4, "#5c4530");
      R(c, sx + 11, top + 3, 2, 1, "#8a6a49");
      // monitor
      const my = down ? sx * 0 + 11 : 1;
      R(c, sx + 4, my, 8, 5, "#14161d");
      R(c, sx + 5, my + 1, 6, 3, "#2b3550");
      R(c, sx + 7, my + 5, 2, 1, "#0f1014");
    }
    desk(96, false);
    A.deskUp = [96, 0, 16, 16];
    desk(112, true);
    A.deskDown = [112, 0, 16, 16];

    // chair
    R(c, 128 + 5, 3, 6, 8, "#2b2f3a");
    R(c, 128 + 5, 3, 6, 2, "#363b48");
    R(c, 128 + 6, 11, 4, 3, "#1c1f26");
    A.chair = [128, 0, 16, 16];

    // plant
    R(c, 144 + 5, 11, 6, 4, "#7d4b32");
    R(c, 144 + 5, 10, 6, 1, "#8a5638");
    R(c, 144 + 3, 4, 10, 8, "#3f7d55");
    R(c, 144 + 5, 2, 6, 5, "#4f9268");
    R(c, 144 + 7, 1, 3, 3, "#5aa87a");
    R(c, 144 + 6, 6, 1, 3, "#356645");
    A.plant = [144, 0, 16, 16];

    // water cooler
    R(c, 160 + 5, 3, 6, 11, "#8a929e");
    R(c, 160 + 5, 3, 6, 1, "#a9b2bd");
    R(c, 160 + 6, 1, 4, 3, "#bcd7ea");
    R(c, 160 + 6, 9, 4, 2, "#5b6270");
    A.water = [160, 0, 16, 16];

    // table piece (tileable middle)
    R(c, 176, 2, 16, 12, "#6b4d37");
    R(c, 176, 2, 16, 1, "#7d5b41");
    R(c, 176, 13, 16, 1, "#513a29");
    R(c, 179, 6, 10, 1, "#5f4531");
    A.table = [176, 2, 16, 12];

    // soft round shadow blob
    const g = c.createRadialGradient(200, 8, 1, 200, 8, 8);
    g.addColorStop(0, "rgba(0,0,0,0.34)");
    g.addColorStop(1, "rgba(0,0,0,0)");
    c.fillStyle = g;
    c.fillRect(192, 0, 16, 16);
    A.shadow = [192, 0, 16, 16];

    return cv;
  }

  /* ---------- per-agent character sheet ---------- */
  // 5 cols: idle, walkA, walkB, sit, type   |   3 rows: down, up, side
  const CW = 20,
    CH = 28;
  const COL = { idle: 0, walkA: 1, walkB: 2, sit: 3, type: 4 };
  const ROW = { down: 0, up: 1, side: 2 };

  function buildCharSheet(pal) {
    const { cv, c } = makeCanvas(CW * 5, CH * 3);
    for (const dir of ["down", "up", "side"]) {
      for (const st of ["idle", "walkA", "walkB", "sit", "type"]) {
        drawFrame(c, COL[st] * CW, ROW[dir] * CH, dir, st, pal);
      }
    }
    return cv;
  }

  // one 20x28 frame, feet near the bottom
  function drawFrame(c, ox, oy, dir, st, pal) {
    const p = (x, y, w, h, col) => R(c, ox + x, oy + y, w, h, col);
    const side = dir === "side";
    const back = dir === "up";
    const sitting = st === "sit" || st === "type";
    const step = st === "walkA" ? 1 : st === "walkB" ? -1 : 0;

    // legs / seat
    if (sitting) {
      p(6, 19, 8, 4, "#2b2f3a"); // chair seat edge
      p(6, 15, 3, 6, pal.pants);
      p(11, 15, 3, 6, pal.pants);
    } else {
      p(6, 18 + Math.max(0, step), 3, 6 - Math.abs(step), pal.pants);
      p(11, 18 - Math.max(0, step), 3, 6 - Math.abs(step), pal.pants);
      p(6, 24 + Math.max(0, step), 3, 2, pal.shoes);
      p(11, 24 - Math.max(0, step), 3, 2, pal.shoes);
    }

    // torso
    p(5, 9, 10, 9, pal.line);
    p(6, 9, 8, 8, pal.shirt);
    p(6, 9, 8, 1, shade(pal.shirt, 16));
    p(6, 16, 8, 1, pal.shirtDk);
    if (!back) p(9, 9, 2, 2, pal.shirtDk); // collar hint

    // arms
    if (st === "type") {
      p(4, 12, 3, 4, pal.shirt);
      p(13, 12, 3, 4, pal.shirt);
      p(4, 15, 2, 2, pal.skin);
      p(14, 15, 2, 2, pal.skin);
    } else if (side) {
      p(9, 11, 3, 5 + step, pal.shirt);
      p(10, 15 + step, 2, 2, pal.skin);
    } else {
      p(3, 11, 2, 5 + step, pal.shirt);
      p(15, 11, 2, 5 - step, pal.shirt);
      p(3, 15 + step, 2, 2, pal.skin);
      p(15, 15 - step, 2, 2, pal.skin);
    }

    // head
    p(6, 2, 8, 8, pal.line);
    p(7, 3, 6, 6, pal.skin);
    p(7, 3, 6, 1, shade(pal.skin, 12));
    p(7, 8, 6, 1, pal.skinDk);
    // hair
    p(6, 1, 8, 3, pal.hair);
    p(6, 1, 8, 1, shade(pal.hair, 18));
    if (back) {
      p(6, 1, 8, 8, pal.hair);
      p(6, 1, 8, 1, shade(pal.hair, 18));
    } else if (side) {
      p(6, 1, 4, 6, pal.hair);
      p(11, 5, 2, 2, pal.line); // eye
    } else {
      p(6, 1, 2, 5, pal.hair);
      p(12, 1, 2, 5, pal.hair);
      p(8, 5, 1, 2, pal.line);
      p(11, 5, 1, 2, pal.line);
    }
  }

  /* ---------- skins (re-skin the baked atlas from image files) ---------- */

  // In-place HSL recolour of an atlas cell (one-time bake, not per frame).
  //   colorize (default): grayscale luminance → user hue+sat  (Photoshop style)
  //   adjust: rotate hue / shift sat, keep the source texture
  // color = { h, s, b, c, colorize? } — h deg, s/b/c in -100..100 (s 0..100
  // for colorize). b = brightness, c = contrast around mid-grey.
  function colorizeCell(actx, x, y, w, h, color) {
    const buf = actx.getImageData(x, y, w, h);
    const px = buf.data;
    const colorize = color.colorize !== false;
    const hue = color.h ?? 0,
      s = color.s ?? (colorize ? 100 : 0);
    const bAdj = (color.b ?? 0) / 200,
      cFac = (100 + (color.c ?? 0)) / 100;
    for (let i = 0; i < px.length; i += 4) {
      if (px[i + 3] === 0) continue;
      let H, S, L;
      if (colorize) {
        L = (0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]) / 255;
        H = hue;
        S = s / 100;
      } else {
        [H, S, L] = rgbHsl(px[i], px[i + 1], px[i + 2]);
        H = (((H + hue) % 360) + 360) % 360;
        S = Math.max(0, Math.min(1, S + s / 100));
      }
      if (color.c) L = 0.5 + (L - 0.5) * cFac;
      if (color.b) L += bAdj;
      L = Math.max(0, Math.min(1, L));
      const [r, g, b] = hslRgb(H, S, L);
      px[i] = r;
      px[i + 1] = g;
      px[i + 2] = b;
    }
    actx.putImageData(buf, x, y);
  }

  /** The tile atlas + its skins. `skin.atlas` is swapped in place if a full
   *  override (/assets/office-tiles.png) loads; `wake` asks the host to repaint
   *  once new art is in. */
  function createSkin(wake) {
    const skin = { atlas: buildTileAtlas() };

    // Two ways to skin the tiles: /assets/office-tiles.png replaces the whole
    // atlas (our 16px cell layout); otherwise the bundled pixel-agents tiles are
    // painted cell-by-cell onto the baked atlas. Walls, the office-specific props
    // (monitor desks, water cooler) and every character stay procedural.

    // Paint one source rect onto the baked atlas cell `name`, then optionally
    // HSL-recolour it in place (grayscale pixel-agents tiles → tan / blue / …).
    const paintTile = (actx, name, img, sx, sy, sw, sh, color) => {
      const d = A[name];
      if (!d) return;
      actx.clearRect(d[0], d[1], d[2], d[3]);
      actx.drawImage(img, sx, sy, sw, sh, d[0], d[1], d[2], d[3]);
      if (color) {
        try {
          colorizeCell(actx, d[0], d[1], d[2], d[3], color);
        } catch (_) {
          /* tainted */
        }
      }
    };

    // A skin map is { base, tiles: { name: { file, sx, sy, sw, sh, color } } }.
    // Loads every image it needs, then paints. Skipped if a full override
    // (office-tiles.png) already replaced the atlas image.
    const applyMap = (map) => {
      const base = map.base || "";
      const srcs = new Set();
      for (const v of Object.values(map.tiles || {})) if (v && v.file) srcs.add(base + v.file);
      if (!srcs.size) return;
      const cache = {};
      let pending = srcs.size;
      const done = () => {
        const actx = skin.atlas.getContext && skin.atlas.getContext("2d");
        if (!actx) return; // a full override replaced the canvas
        actx.imageSmoothingEnabled = false;
        for (const [name, v] of Object.entries(map.tiles || {})) {
          const img = v && v.file && cache[base + v.file];
          if (img) {
            paintTile(actx, name, img, v.sx || 0, v.sy || 0, v.sw || 16, v.sh || 16, v.color);
          }
        }
      };
      for (const src of srcs) {
        const img = new Image();
        img.onload = () => {
          cache[src] = img;
          if (--pending === 0) {
            done();
            wake();
          }
        };
        img.onerror = () => {
          if (--pending === 0) {
            done();
            wake();
          }
        };
        img.src = src;
      }
    };

    // full replacement (wins outright: it swaps the atlas image itself)
    try {
      const img = new Image();
      img.onload = () => {
        skin.atlas = img;
        wake();
      };
      img.onerror = () => {};
      img.src = "/assets/office-tiles.png";
    } catch (_) {}

    // bundled default: pixel-agents (MIT). Grayscale floor / carpet tiles are
    // HSL-colorized (Photoshop style); the coloured sprites are used as-is.
    // See public/assets/pixel-agents/.
    applyMap({
      base: "/assets/pixel-agents/",
      tiles: {
        floor0: { file: "floor_0.png", color: { h: 35, s: 30, b: 3 } },
        floor1: { file: "floor_1.png", color: { h: 35, s: 30, b: -3 } },
        carpet: { file: "carpet_1.png", sx: 48, sy: 48, color: { h: 205, s: 26, b: -2, c: 8 } },
        chair: { file: "chair.png" },
        plant: { file: "plant.png", sy: 16 },
        table: { file: "table.png", sx: 16, sy: 8, sh: 12 },
      },
    });

    return skin;
  }

  /** Load every prop that points at an image file (atlas-key props need nothing). */
  function loadPropImages(PROPS, PROP_IMG, isImgPath, wake) {
    // load any prop that points at an image file (atlas-key props need nothing)
    for (const p of PROPS) {
      if (!isImgPath(p.sprite) || PROP_IMG[p.sprite]) continue;
      const im = new Image();
      im.onload = () => {
        PROP_IMG[p.sprite] = im;
        wake();
      };
      im.onerror = () => console.warn(`[office.layout] prop image failed to load: ${p.sprite}`);
      im.src = p.sprite[0] === "/" ? p.sprite : "/" + p.sprite;
    }
  }

  ns.sprites = {
    hslRgb,
    rgbHsl,
    hslHex,
    shade,
    makePal,
    palFor,
    palForModel,
    makeCanvas,
    R,
    A,
    buildTileAtlas,
    CW,
    CH,
    COL,
    ROW,
    buildCharSheet,
    colorizeCell,
    createSkin,
    loadPropImages,
  };
})((window.OfficeRender = window.OfficeRender || {}));
