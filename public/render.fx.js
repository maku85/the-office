// Particles for the isometric view: a bounded pool and the burst of sparks that
// marks a finished task. Pure logic (no drawing), so it runs — and is tested — in
// Node; render.iso.js paints the particles.

(function (ns) {
  const SCALE = 3; // size of a spark in world units: small ones are one art pixel

  /**
   * A bounded particle pool. `emit` adds one (dropped when full), `step` advances
   * them all and removes the dead; `list` is what to draw. A particle is
   * { x, y, vx, vy, life, max, size, color, alpha, gravity } in world units / seconds.
   */
  function createParticles(max = 240) {
    const list = [];
    return {
      list,
      emit(p) {
        if (list.length >= max) return false;
        list.push({ gravity: 0, alpha: 1, ...p, max: p.life });
        return true;
      },
      step(dtMs) {
        const s = dtMs / 1000;
        for (let i = list.length - 1; i >= 0; i--) {
          const p = list[i];
          p.life -= s;
          if (p.life <= 0) {
            list.splice(i, 1);
            continue;
          }
          p.vy += p.gravity * s;
          p.x += p.vx * s;
          p.y += p.vy * s;
        }
      },
      clear() {
        list.length = 0;
      },
    };
  }

  /** A burst of sparks flying up and out of (x, y), then falling. */
  const SPARK_COLORS = [0xa7f3d0, 0xfbbf24, 0x93c5fd, 0xf9a8d4];
  function burst(emit, x, y, rand = Math.random, n = 16) {
    for (let i = 0; i < n; i++) {
      const a = -Math.PI / 2 + (rand() - 0.5) * Math.PI * 0.95; // a fan, all of it upward
      const sp = 45 + rand() * 55;
      emit({
        x,
        y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp,
        gravity: 140,
        life: 0.7 + rand() * 0.45,
        size: rand() < 0.3 ? SCALE * 2 : SCALE,
        color: SPARK_COLORS[(rand() * SPARK_COLORS.length) | 0],
        alpha: 1,
      });
    }
  }

  ns.fx = { SCALE, createParticles, burst };
})((window.OfficeRender = window.OfficeRender || {}));
