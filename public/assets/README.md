# Bundled sprites

The isometric office (`render.iso.js`) draws its floor, walls, desks, chairs, plants and
the other furniture with code. Image assets are only used where an artist's hand matters:

## `pixel-agents/` (MIT)

From [pixel-agents](https://github.com/pablodelucca/pixel-agents) by Pablo De Lucca
(see `pixel-agents/LICENSE` and `CREDITS.md`):

- `char_0.png … char_5.png` — the agents' characters (7 frames × 3 directions of 16×32).
  `render.sprites.js` cuts them into the sheet the renderer uses; until they load, or if
  a file is missing, a procedural avatar is drawn instead.
- `pets/` — the office pet (`?pet=gitcat`, `?pet=claudio`, `?pet=off`).
- `furniture/` — the pictures hung on the wall, and the sprites that mark the free props
  in `office.layout.js` (the solids themselves are drawn by code).
