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
 *   image? on any object but a desk: a picture drawn instead of its built-in drawing
 *           (packsmith's scripts/sprite.mjs: centred on the footprint, its bottom edge on the
 *           footprint's front corner, 128 px across a tile). Not on wall decor or a rug. A
 *           sofa's image names its seats: sofa.png → sofa-left.png, sofa-mid.png, sofa-right.png.
 *           The picture is fixed: render it turned to match face (--turn 1 for "east").
 *   prop  { sprite, col, row, w?, h?, solid? }   free decoration:
 *           sprite = a prop the renderer draws (fridge / counter / beanbag / sofa /
 *           cabinet / cactus / large_plant / bin / coffee / island (w×h kitchen island) /
 *           sofa (every tile a seat) / coffee_table / floor_lamp / rug (w×h, under things) /
 *           coat_rack / printer;
 *           clock / small_painting / small_painting_2 on the north wall, or at col 0 on the west wall, h rows tall) or an image
 *           path. solid blocks pathfinding.
 *           face: "east" turns fridge / counter / coffee to front +x (default south).
 *   table { rect:[c0,r0,c1,r1], image? }   meeting table, inclusive bounds (its image: 2×1 only)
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
    { type: "desk", col: 3, row: 4, id: "hire_4", face: "up", seat: [3, 5] },
    { type: "desk", col: 5, row: 4, id: "hire_5", face: "up", seat: [5, 5] },
    { type: "desk", col: 7, row: 4, id: "hire_6", face: "up", seat: [7, 5] },
    { type: "plant", col: 1, row: 1, image: "assets/packsmith/plant.png" },
    { type: "plant", col: 18, row: 1, image: "assets/packsmith/plant.png" },
    { type: "plant", col: 18, row: 11, image: "assets/packsmith/plant.png" },
    { type: "water", col: 10, row: 11, image: "assets/packsmith/water.png" },
    { type: "snack", col: 1, row: 10, image: "assets/packsmith/snack.png", face: "east" },
    { type: "break", col: 3, row: 8, face: "down" },
    { type: "break", col: 4, row: 8, face: "down" },
    { type: "break", col: 3, row: 10, face: "up" },
    { type: "break", col: 5, row: 9, face: "left" },
    { type: "shelf", col: 1, row: 5, image: "assets/packsmith/shelf.png" },
    { type: "shelf", col: 1, row: 6, image: "assets/packsmith/shelf-2.png" },
    { type: "shelf", col: 1, row: 7, image: "assets/packsmith/shelf-3.png" },
    { type: "table", rect: [9, 6, 10, 6], image: "assets/packsmith/meeting-table.png" },
    { type: "door", col: 9, row: 12 },
    { type: "inbox", col: 7, row: 11, image: "assets/packsmith/inbox.png" },
    {
      type: "prop",
      col: 1,
      row: 11,
      sprite: "fridge",
      solid: true,
      image: "assets/packsmith/fridge.png",
      face: "east",
    },
    {
      type: "prop",
      col: 1,
      row: 8,
      sprite: "counter",
      solid: true,
      image: "assets/packsmith/counter.png",
      face: "east",
    },
    {
      type: "prop",
      col: 3,
      row: 9,
      sprite: "island",
      w: 2,
      solid: true,
      image: "assets/packsmith/island.png",
    },
    { type: "prop", col: 14, row: 9, sprite: "rug", w: 3, h: 3 },
    {
      type: "prop",
      col: 14,
      row: 9,
      sprite: "sofa",
      w: 3,
      solid: true,
      image: "assets/packsmith/sofa.png",
    },
    {
      type: "prop",
      col: 15,
      row: 10,
      sprite: "coffee_table",
      solid: true,
      image: "assets/packsmith/coffee-table.png",
    },
    {
      type: "prop",
      col: 17,
      row: 9,
      sprite: "floor_lamp",
      solid: true,
      image: "assets/packsmith/floor-lamp.png",
    },
    {
      type: "prop",
      col: 11,
      row: 11,
      sprite: "coat_rack",
      solid: true,
      image: "assets/packsmith/coat-rack.png",
    },
    {
      type: "prop",
      col: 10,
      row: 1,
      sprite: "printer",
      solid: true,
      image: "assets/packsmith/printer.png",
    },
    { type: "prop", col: 18, row: 0, sprite: "small_painting_2", h: 2 },
    { type: "prop", col: 9, row: 0, sprite: "small_painting", h: 2 },
    { type: "prop", col: 11, row: 0, sprite: "clock", h: 2 },
    {
      type: "prop",
      col: 8,
      row: 1,
      sprite: "cactus",
      solid: true,
      image: "assets/packsmith/cactus.png",
    },
    {
      type: "prop",
      col: 14,
      row: 4,
      sprite: "large_plant",
      w: 2,
      h: 3,
      solid: true,
      image: "assets/packsmith/planter.png",
    },
    {
      type: "prop",
      col: 2,
      row: 11,
      sprite: "bin",
      solid: true,
      image: "assets/packsmith/bin.png",
    },
    {
      type: "prop",
      col: 1,
      row: 9,
      sprite: "coffee",
      solid: true,
      image: "assets/packsmith/coffee.png",
      face: "east",
    },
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
    { type: "prop", col: 17, row: 1, sprite: "assets/packsmith/plant.png", solid: true },
    { type: "prop", col: 11, row: 3, sprite: "assets/packsmith/desk.png", w: 2, solid: true },
    { type: "prop", col: 18, row: 3, sprite: "assets/packsmith/server-rack.png", solid: true },
    { type: "prop", col: 1, row: 4, sprite: "assets/packsmith/lockers.png", solid: true },
    { type: "prop", col: 7, row: 7, sprite: "assets/packsmith/whiteboard.png", solid: true },
    { type: "prop", col: 8, row: 11, sprite: "assets/packsmith/umbrella-stand.png", solid: true },
    { type: "prop", col: 3, row: 11, sprite: "assets/packsmith/recycling.png", solid: true },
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
      rect: [3, 4, 7, 5],
      tint: "rgba(210,160,90,0.06)",
    },
  ],
};
