// Pointer input for the office canvas: a registry of clickable things in the
// scene (hotspots) and the camera (wheel zoom, drag to pan, follow an agent,
// double-click to reset). The hotspot registry is pure, so it loads in Node for
// tests; the camera wires DOM listeners when it is created.

(function (ns) {
  /**
   * Everything clickable in the scene registers here. A click (or hover) asks
   * the registry what is under the pointer and the highest-priority hit wins, so
   * a character standing in front of the whiteboard gets the click, not the
   * whiteboard. Making something else clickable — a desk, the meeting table —
   * is one `add` call.
   *
   *   add({ name, priority?, hit(wx, wy) → target | null, click(target),
   *         cursor?, title? })      → returns a function that removes it
   *   pick(wx, wy) → { spot, target, cursor, title } | null
   *
   * `hit` returns any non-null value naming what was hit (an agent id, say);
   * `title` may be a string or a function of that target.
   */
  function createHotspots() {
    let spots = [];
    return {
      add(spot) {
        const s = { priority: 0, cursor: "pointer", title: "", ...spot };
        spots.push(s);
        spots.sort((a, b) => b.priority - a.priority); // stable: ties keep registration order
        return () => {
          spots = spots.filter((x) => x !== s);
        };
      },
      pick(wx, wy) {
        for (const s of spots) {
          const target = s.hit(wx, wy);
          if (target === null || target === undefined || target === false) continue;
          const title = typeof s.title === "function" ? s.title(target) : s.title;
          return { spot: s, target, cursor: s.cursor, title: title || "" };
        }
        return null;
      },
    };
  }

  /**
   * The camera over the world (`worldW` × `worldH` units): zoom 1–3.5×, pan by
   * dragging, follow an agent, double-click to reset. A click that wasn't a
   * drag is reported through `onTap(world)`; the pointer moving over the canvas
   * through `onHover(world)`. `state` is the live { zoom, x, y, followId, drag }.
   */
  function createCamera({ canvas, worldW, worldH, wake, onHover, onTap }) {
    const MIN_ZOOM = 1,
      MAX_ZOOM = 3.5;
    const cam = { zoom: 1, x: 0, y: 0, followId: null, drag: null };

    function clamp() {
      cam.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, cam.zoom));
      const vw = worldW / cam.zoom,
        vh = worldH / cam.zoom;
      cam.x = Math.max(0, Math.min(worldW - vw, cam.x));
      cam.y = Math.max(0, Math.min(worldH - vh, cam.y));
    }
    function toWorld(clientX, clientY) {
      const r = canvas.getBoundingClientRect();
      const sx = (clientX - r.left) * (worldW / r.width);
      const sy = (clientY - r.top) * (worldH / r.height);
      return { x: sx / cam.zoom + cam.x, y: sy / cam.zoom + cam.y };
    }

    canvas.style.cursor = "grab";
    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const w = toWorld(e.clientX, e.clientY);
        cam.zoom *= e.deltaY < 0 ? 1.15 : 1 / 1.15;
        clamp();
        const r = canvas.getBoundingClientRect();
        cam.x = w.x - ((e.clientX - r.left) * (worldW / r.width)) / cam.zoom;
        cam.y = w.y - ((e.clientY - r.top) * (worldH / r.height)) / cam.zoom;
        cam.followId = null;
        clamp();
        wake();
      },
      { passive: false },
    );
    canvas.addEventListener("mousedown", (e) => {
      cam.drag = { x: e.clientX, y: e.clientY, camX: cam.x, camY: cam.y, moved: false };
      canvas.style.cursor = "grabbing";
      wake();
    });
    // hover: lets the host show a hand over clickable things
    canvas.addEventListener("mousemove", (e) => {
      if (cam.drag) return;
      onHover(toWorld(e.clientX, e.clientY));
    });
    window.addEventListener("mousemove", (e) => {
      if (!cam.drag) return;
      const r = canvas.getBoundingClientRect();
      const k = worldW / r.width / cam.zoom;
      const dx = (e.clientX - cam.drag.x) * k,
        dy = (e.clientY - cam.drag.y) * k;
      if (Math.abs(dx) + Math.abs(dy) > 2) cam.drag.moved = true;
      cam.x = cam.drag.camX - dx;
      cam.y = cam.drag.camY - dy;
      cam.followId = null;
      clamp();
      wake();
    });
    window.addEventListener("mouseup", (e) => {
      if (!cam.drag) return;
      const wasDrag = cam.drag.moved;
      cam.drag = null;
      canvas.style.cursor = "grab";
      if (!wasDrag) onTap(toWorld(e.clientX, e.clientY));
      wake();
    });
    canvas.addEventListener("dblclick", () => {
      cam.zoom = 1;
      cam.x = 0;
      cam.y = 0;
      cam.followId = null;
      wake();
    });

    /** Ease toward the followed agent. True while the camera is still catching
     *  up (or the agent is walking) — the frame loop must keep running. */
    function ease(agents) {
      if (!cam.followId) return false;
      const a = agents.get(cam.followId);
      if (a && a.px !== undefined && !a.leaving) {
        const vw = worldW / cam.zoom,
          vh = worldH / cam.zoom;
        const tx = a.px - vw / 2,
          ty = a.py - vh / 2;
        cam.x += (tx - cam.x) * 0.16;
        cam.y += (ty - cam.y) * 0.16;
        return a.moving || Math.abs(tx - cam.x) > 0.3 || Math.abs(ty - cam.y) > 0.3;
      }
      cam.followId = null;
      return false;
    }

    return { state: cam, clamp, toWorld, ease };
  }

  ns.input = { createHotspots, createCamera };
})((window.OfficeRender = window.OfficeRender || {}));
