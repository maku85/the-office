/*
 * THE OFFICE FLOOR PLAN — decoded by render.world.js at load. Rearrange the office by
 * editing this file (or office.tiled.json in Tiled, then `npm run map`).
 *
 * GENERATED from public/office.tiled.json by scripts/build-layout.mjs. To hand-
 * edit instead, delete office.tiled.json — this file is then yours.
 *
 * Coordinates are 0-indexed tile cells: col = x (0 = left), row = y (0 = top).
 *
 * tiles  — one string per row, same length. Glyphs: # structural wall ·
 *          w meeting-room wall · . floor · m meeting carpet · d door. Walls and
 *          carpet auto-tile from neighbours; just draw the shape.
 * objects — free props, each { "type", … }:
 *   desk  { id, col, row, face:"up"|"down"|"left"|"right", seat:[col,row] }
 *           (a desk facing "up" against the north wall sits in a built-in nook)
 *           id is a CONTRACT with the engine (agent_registered.desk):
 *           desk_dev / desk_research / desk_manager / hire_1..hire_6, matching
 *           HIRE_DESKS in src/orchestrator/office.ts.
 *   plant | water | snack | break | shelf | door | inbox   { col, row, face? }
 *           (inbox = the requests tray agents walk to with a request_feature;
 *           face: snack "east" turns its front to +x, break = where people look)
 *           (shelf = library bookshelf; the reading spot is the tile to its left)
 *   prop  { sprite, col, row, w?, h?, solid? }   free decoration:
 *           sprite = a prop the renderer draws (fridge / counter / beanbag / sofa /
 *           cabinet / cactus / large_plant / bin / coffee / island (w×h kitchen island) /
 *           sofa (every tile a seat) / coffee_table / floor_lamp / rug (w×h, under things) /
 *           coat_rack / printer;
 *           clock / small_painting / small_painting_2 on the north wall, or at col 0 on the west wall, h rows tall) or an image
 *           path. solid blocks pathfinding.
 *           face: "east" turns fridge / counter / coffee to front +x (default south).
 *   table { rect:[c0,r0,c1,r1] }   meeting table, inclusive bounds
 *   board { panel:[startCol,cols], cells:[[col,row],…] }
 *           panel = where the kanban board is drawn on the wall;
 *           cells = tiles a worker stands on to post / take a card
 * zones  — faint labelled washes behind a group of hire desks; `desks` mirrors
 *          HIRE_ZONES in office.ts. { label, desks:[…], rect:[c0,r0,c1,r1], tint }
 */
window.OFFICE_LAYOUT = {
  cols: 20,
  rows: 13,

  tiles: [
    "####################",
    "#..................#",
    "#..................#",
    "#..................#",
    "#..................#",
    "#.......mmmm.......#",
    "#.......mmmm.......#",
    "#.......mmmm.......#",
    "#..................#",
    "#..................#",
    "#..................#",
    "#..................#",
    "########ddd#########",
  ],

  objects: [
    { type: "desk", col: 4, row: 1, id: "desk_dev", face: "up", seat: [4, 2] },
    { type: "desk", col: 16, row: 2, id: "desk_research", face: "up", seat: [16, 3] },
    { type: "desk", col: 16, row: 6, id: "desk_manager", face: "up", seat: [16, 7] },
    { type: "desk", col: 5, row: 1, id: "hire_1", face: "up", seat: [5, 2] },
    { type: "desk", col: 6, row: 1, id: "hire_2", face: "up", seat: [6, 2] },
    { type: "desk", col: 7, row: 1, id: "hire_3", face: "up", seat: [7, 2] },
    { type: "desk", col: 6, row: 10, id: "hire_4", face: "down", seat: [6, 9] },
    { type: "desk", col: 9, row: 10, id: "hire_5", face: "down", seat: [9, 9] },
    { type: "desk", col: 12, row: 10, id: "hire_6", face: "down", seat: [12, 9] },
    { type: "plant", col: 1, row: 1 },
    { type: "plant", col: 18, row: 1 },
    { type: "plant", col: 18, row: 11 },
    { type: "water", col: 10, row: 11 },
    { type: "snack", col: 1, row: 10, face: "east" },
    { type: "break", col: 3, row: 8, face: "down" },
    { type: "break", col: 4, row: 8, face: "down" },
    { type: "break", col: 3, row: 10, face: "up" },
    { type: "break", col: 5, row: 9, face: "left" },
    { type: "shelf", col: 1, row: 5 },
    { type: "shelf", col: 1, row: 6 },
    { type: "shelf", col: 1, row: 7 },
    { type: "table", rect: [9, 6, 10, 6] },
    { type: "door", col: 9, row: 12 },
    { type: "inbox", col: 7, row: 11 },
    { type: "prop", col: 1, row: 11, sprite: "fridge", solid: true, face: "east" },
    { type: "prop", col: 1, row: 8, sprite: "counter", solid: true, face: "east" },
    { type: "prop", col: 3, row: 9, sprite: "island", w: 2, solid: true },
    { type: "prop", col: 14, row: 9, sprite: "rug", w: 3, h: 3 },
    { type: "prop", col: 14, row: 9, sprite: "sofa", w: 3, solid: true },
    { type: "prop", col: 15, row: 10, sprite: "coffee_table", solid: true },
    { type: "prop", col: 17, row: 9, sprite: "floor_lamp", solid: true },
    { type: "prop", col: 11, row: 11, sprite: "coat_rack", solid: true },
    { type: "prop", col: 10, row: 1, sprite: "printer", solid: true },
    { type: "prop", col: 0, row: 3, sprite: "small_painting_2", h: 2 },
    { type: "prop", col: 9, row: 0, sprite: "small_painting", h: 2 },
    { type: "prop", col: 11, row: 0, sprite: "clock", h: 2 },
    { type: "prop", col: 8, row: 1, sprite: "cactus", solid: true },
    { type: "prop", col: 14, row: 4, sprite: "large_plant", w: 2, h: 3, solid: true },
    { type: "prop", col: 2, row: 11, sprite: "bin", solid: true },
    { type: "prop", col: 1, row: 9, sprite: "coffee", solid: true, face: "east" },
    {
      type: "board",
      panel: [12, 6],
      cells: [
        [13, 1],
        [14, 1],
        [15, 1],
        [16, 1],
      ],
    },
  ],

  zones: [
    {
      label: "BUILD",
      desks: ["hire_1", "hire_2", "hire_3"],
      rect: [5, 1, 7, 2],
      tint: "rgba(96,150,210,0.06)",
    },
    {
      label: "PLAN",
      desks: ["hire_4", "hire_5", "hire_6"],
      rect: [5, 9, 13, 11],
      tint: "rgba(210,160,90,0.06)",
    },
  ],
};
