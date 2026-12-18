# pixel-agents assets

Sprites from **[pixel-agents](https://github.com/pablodelucca/pixel-agents)**
by Pablo De Lucca — **MIT License** (see `LICENSE`). Copyright (c) 2026 Pablo De Lucca.

The isometric office uses the character sheets, a few furniture sprites and the pets
below; everything else (floor, walls, desks, chairs, plants…) is drawn by code.

## Characters

| file | origin | used for |
|------|--------|----------|
| `char_0.png` … `char_5.png` | `characters/` (112×96: 7 frames × 3 rows of 16×32) | the agents' avatars (walk / type / read frames, picked per agent) |

Same MIT license as above. (Upstream notes the sprites are based on the CC0
MetroCity pack by JIK-A-4.) The procedural avatar remains as a fallback while
the images load.

## Furniture (`furniture/`)

Unmodified from `webview-ui/public/assets/furniture/`, placed as free props in
the floor plan: `CACTUS`, `CLOCK`, `SMALL_PAINTING`,
`SMALL_PAINTING_2`, `LARGE_PAINTING`, `LARGE_PLANT`, `BIN`, `COFFEE`. Same MIT license.

## Pets (`pets/`)

`gitcat.png`, `claudio.png` — the office pet in the isometric view — are
`webview-ui/public/assets/pets/<name>/pet.png` (96×96: walk / idle frames down and up,
walk frames right). Same MIT license. `?pet=claudio` picks the dog, `?pet=off` none.
