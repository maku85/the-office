// Pixel art, baked once: colour helpers, per-agent palettes and one character
// sheet per agent. The bundled pixel-agents character sprites are used when they
// have loaded (loadArt); until then — or if a file is missing — a procedural
// avatar is drawn onto an offscreen canvas (see makeCanvas) instead.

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

  const LOOKS = 6; // bundled pixel-agents character sheets (char_0 … char_5)
  const AGENT_PAL = {
    carol: { hair: "#6b4a2a", shirt: "#b3543f" },
    bob: { hair: "#2e2e2e", shirt: "#4f7db3" },
    alice: { hair: "#b5793a", shirt: "#5fa06a" },
  };
  const PAL_CACHE = new Map();
  let palCount = 0;
  function makePal(hair, shirt, look = 0) {
    return {
      look,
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
    const pal = makePal(hair, shirt, base ? Object.keys(AGENT_PAL).indexOf(id) : palCount - 1);
    PAL_CACHE.set(id, pal);
    return pal;
  }
  // hue derived from the model name → the avatar visibly changes "who" it is
  // when a failover chain moves an agent to a different model.
  function palForModel(model) {
    let h = 0;
    for (let i = 0; i < (model || "").length; i++) h = (h * 31 + model.charCodeAt(i)) >>> 0;
    const hue = h % 360;
    return makePal(hslHex((hue + 200) % 360, 16, 24), hslHex(hue, 46, 50), h % LOOKS);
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

  /* ---------- per-agent character sheet ---------- */
  // 5 cols: idle, walkA, walkB, sit, type   |   3 rows: down, up, side
  const CW = 20,
    CH = 28;
  const COL = { idle: 0, walkA: 1, walkB: 2, sit: 3, type: 4 };
  const ROW = { down: 0, up: 1, side: 2 };

  // pixel-agents character sheets: 7 frames of 16x32 per row (down, up, right).
  // frames 0-2 walk (1 = standing), 3-4 type, 5-6 read. Loaded async; until then
  // (or if a file is missing) the procedural avatar is used. `charEpoch` changes
  // when new art arrives so hosts rebuild their sheets.
  const CHAR_IMG = [];
  let charEpoch = 0;
  const SRC_COL = { idle: 1, walkA: 0, walkB: 2, sit: 5, type: 3 };
  const SRC_ROW = { down: 0, up: 1, side: 2 };

  function loadCharImages(wake) {
    for (let i = 0; i < LOOKS; i++) {
      const im = new Image();
      im.onload = () => {
        CHAR_IMG[i] = im;
        charEpoch++;
        wake();
      };
      im.onerror = () => {};
      im.src = `/assets/pixel-agents/char_${i}.png`;
    }
  }

  function buildCharSheet(pal) {
    const { cv, c } = makeCanvas(CW * 5, CH * 3);
    const img = CHAR_IMG[pal.look || 0];
    for (const dir of ["down", "up", "side"]) {
      for (const st of ["idle", "walkA", "walkB", "sit", "type"]) {
        const ox = COL[st] * CW,
          oy = ROW[dir] * CH;
        if (img) {
          // walking frames start 1px higher than the seated ones; the cell is 28 tall
          const sy = SRC_ROW[dir] * 32 + (SRC_COL[st] < 3 ? 2 : 3);
          c.imageSmoothingEnabled = false;
          c.drawImage(img, SRC_COL[st] * 16, sy, 16, CH, ox + 2, oy, 16, CH);
        } else drawFrame(c, ox, oy, dir, st, pal);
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

  /** Start loading the bundled character sheets; `wake` repaints when they arrive. */
  function loadArt(wake) {
    loadCharImages(wake);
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
    hslHex,
    shade,
    makePal,
    palFor,
    palForModel,
    makeCanvas,
    R,
    CW,
    CH,
    COL,
    ROW,
    buildCharSheet,
    charEpoch: () => charEpoch,
    loadArt,
    loadPropImages,
  };
})((window.OfficeRender = window.OfficeRender || {}));
