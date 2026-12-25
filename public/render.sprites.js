// Colour helpers and per-agent palettes. The people themselves are drawn in code
// by render.iso.js, in these colours.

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

  const R = (c, x, y, w, h, col) => {
    c.fillStyle = col;
    c.fillRect(x | 0, y | 0, Math.ceil(w), Math.ceil(h));
  };

  /** Load every prop that points at an image file (atlas-key props need nothing). */
  function loadPropImages(PROPS, PROP_IMG, isImgPath, wake) {
    // load any prop that points at an image file (atlas-key props need nothing)
    // a sprite that is a path, or an image drawn instead of a built-in drawing
    const srcs = new Set(
      PROPS.flatMap((p) => [p.sprite, ...ns.world.imageFiles(p)]).filter((s) => isImgPath(s)),
    );
    for (const src of srcs) {
      if (PROP_IMG[src]) continue;
      const im = new Image();
      im.onload = () => {
        PROP_IMG[src] = im;
        wake();
      };
      im.onerror = () => console.warn(`[office.layout] prop image failed to load: ${src}`);
      im.src = src[0] === "/" ? src : "/" + src;
    }
  }

  ns.sprites = {
    hslRgb,
    hslHex,
    shade,
    makePal,
    palFor,
    palForModel,
    R,
    loadPropImages,
  };
})((window.OfficeRender = window.OfficeRender || {}));
