// Pose Studio Replay — in-world half.
// The editor (the mod) opens a websocket link to this world when the player joins and runs
// commands through it: `/scriptevent psr:<name> <json>`. This script keeps the scene (saved in
// the world) and answers the editor's questions.
import { world, system, EasingType, WeatherType, BlockPermutation, BlockVolume, ItemStack, MolangVariableMap, StructureRotation, StructureSaveMode } from "@minecraft/server";

// ---- World -> editor channel ------------------------------------------------------------------
// The websocket can only run commands, so answers travel back as fake-player names on a
// scoreboard objective that is never shown (one per question): every name is `PSR[op|page|index|item]`, read by the
// editor with `scoreboard players list`. Page 0 starts with `M|ready|<pages>|<items>`, or
// `M|busy|<percent>` while a long answer (a terrain scan) is being worked out, or
// `M|error|<message>`. The editor asks for more pages, several at a time, with
// `psr:page {"op":..,"n":first,"k":count}`.
const PROTOCOL = 2;
const ITEMS_PER_PAGE = 30;
const MAX_PAGES_PER_BATCH = 16;
const MAX_ITEM_LENGTH = 90;

// Each question has its own answer and its own objective (psr_<op>), so a long answer (a scan)
// and the quick ones asked meanwhile don't get in each other's way. Old answers are dropped.
const answers = new Map(); // op -> { op, busy, progress, error, pages, at }
const ANSWER_LIFETIME_MS = 8000; // after the answer was last read

function cleanOp(op) {
  return String(op || "none").replace(/[^a-z0-9]/gi, "").slice(0, 12) || "none";
}

// Removes an answer's objective and its names first (left behind, each answer's names would pile
// up in the world's scoreboard over a long session, and every read of it gets slower).
function dropObjective(name) {
  const objective = world.scoreboard.getObjective(name);
  if (!objective) return;
  try {
    for (const p of objective.getParticipants()) objective.removeParticipant(p);
  } catch {
    // (gone already)
  }
  world.scoreboard.removeObjective(name);
}
system.runTimeout(() => {
  // (any left from before)
  for (const o of world.scoreboard.getObjectives()) if (o.id.startsWith("psr_")) dropObjective(o.id);
}, 1);

function publishPages(op, n, k = 1) {
  const answer = answers.get(op);
  if (!answer) return;
  answer.at = Date.now();
  const scoreboard = world.scoreboard;
  const name = `psr_${op}`;
  dropObjective(name);
  if (n < 0) return; // -1 = clean up
  const objective = scoreboard.addObjective(name, name);
  const count = Math.max(1, Math.min(MAX_PAGES_PER_BATCH, Math.floor(k) || 1));
  for (let page = n; page < n + count; page++) {
    const items = [];
    if (page === 0) {
      const total = answer.pages.reduce((sum, list) => sum + list.length, 0);
      if (answer.busy) items.push(`M|busy|${Math.round(answer.progress * 100)}`);
      else if (answer.error) items.push(`M|error|${escapeItem(answer.error).slice(0, 80)}`);
      else items.push(`M|ready|${answer.pages.length}|${total}`);
    }
    if (!answer.busy) items.push(...(answer.pages[page] ?? []));
    let score = 0;
    for (const item of items) objective.setScore(`PSR[${op}|${page}|${score}|${item}]`, score++);
    if (answer.busy) break;
  }
}

function beginAnswer(op) {
  const now = Date.now();
  for (const [old, answer] of answers) {
    if (answer.busy || now - answer.at < ANSWER_LIFETIME_MS) continue;
    answers.delete(old);
    try {
      dropObjective(`psr_${old}`);
    } catch {
      // already gone
    }
  }
  const answer = { op: cleanOp(op), busy: true, progress: 0, error: "", pages: [[]], at: now };
  answers.set(answer.op, answer);
  return answer;
}

function finishAnswer(answer, items) {
  const pages = [];
  for (let i = 0; i < items.length; i += ITEMS_PER_PAGE) pages.push(items.slice(i, i + ITEMS_PER_PAGE));
  answer.pages = pages.length ? pages : [[]];
  answer.busy = false;
  answer.at = Date.now();
}

function failAnswer(answer, error) {
  answer.busy = false;
  answer.error = String(error?.message ?? error);
  answer.at = Date.now();
}

function setAnswer(op, items) {
  const answer = beginAnswer(op);
  finishAnswer(answer, items);
  publishPages(answer.op, 0);
}

function setError(op, error) {
  const answer = beginAnswer(op);
  failAnswer(answer, error);
  publishPages(answer.op, 0);
}

// Text the editor reads back must not contain the characters that frame an item.
const escapeItem = (text) => String(text).replace(/%/g, "%25").replace(/\]/g, "%5D").replace(/\|/g, "%7C");

// Long text (JSON) as `J|` items.
function textItems(text) {
  const escaped = escapeItem(text);
  const items = [];
  const size = MAX_ITEM_LENGTH - 2;
  for (let i = 0; i < escaped.length; i += size) {
    let end = Math.min(i + size, escaped.length);
    // don't cut an escape sequence in half
    const cut = escaped.lastIndexOf("%", end - 1);
    if (cut > end - 3 && cut >= i && end < escaped.length) end = cut;
    items.push("J|" + escaped.slice(i, end));
    i = end - size;
  }
  return items.length ? items : ["J|"];
}

// ---- The scene --------------------------------------------------------------------------------
// Everything the editor places in this world, saved in the world itself so it travels with it.
// Saved as JSON in dynamic properties of at most 30000 characters each.
const SCENE_KEY = "psr:scene";
const CHUNK = 30000;

function loadScene() {
  try {
    const count = Number(world.getDynamicProperty(`${SCENE_KEY}.count`) ?? 0);
    let text = "";
    for (let i = 0; i < count; i++) text += String(world.getDynamicProperty(`${SCENE_KEY}.${i}`) ?? "");
    const scene = text ? JSON.parse(text) : null;
    if (scene && Array.isArray(scene.objects)) return { rev: Number(scene.rev) || 0, objects: scene.objects };
  } catch (error) {
    console.warn(`[Pose Studio Replay] scene could not be read: ${error}`);
  }
  return { rev: 0, objects: [] };
}

// Loaded on first use: a script cannot read world data while the world is still loading.
let loadedScene = null;
const currentScene = () => (loadedScene ??= loadScene());

// Wraps work done on the game's tick: says in the content log when it took long enough to be
// seen as a hitch (finding what makes the game stutter).
function timed(name, fn) {
  return (...args) => {
    const start = Date.now();
    try {
      return fn(...args);
    } finally {
      const took = Date.now() - start;
      if (took >= 8) console.warn(`[Pose Studio Replay] slow: ${name} took ${took} ms`);
    }
  };
}

// Saving writes the whole scene: while things are being dragged (many changes a second) it
// happens at most once a second.
let saveRun;
function saveSceneSoon() {
  if (saveRun !== undefined) return;
  saveRun = system.runTimeout(() => {
    saveRun = undefined;
    try {
      saveScene();
    } catch (error) {
      console.warn(`[Pose Studio Replay] scene could not be saved: ${error}`);
    }
  }, 20);
}

function saveScene() {
  const text = JSON.stringify(currentScene());
  const oldCount = Number(world.getDynamicProperty(`${SCENE_KEY}.count`) ?? 0);
  let count = 0;
  for (let i = 0; i < text.length; i += CHUNK) world.setDynamicProperty(`${SCENE_KEY}.${count++}`, text.slice(i, i + CHUNK));
  for (let i = count; i < oldCount; i++) world.setDynamicProperty(`${SCENE_KEY}.${i}`, undefined);
  world.setDynamicProperty(`${SCENE_KEY}.count`, count);
}

// Changes from the editor: {"t":"add","o":{...}}, {"t":"set","id":..,"p":{...}}, {"t":"remove","id":..}
function applyChange(change) {
  const index = currentScene().objects.findIndex((o) => o.id === change.id || (change.o && o.id === change.o.id));
  if (change.t === "add" && change.o?.id) {
    if (index >= 0) currentScene().objects[index] = change.o;
    else currentScene().objects.splice(Math.max(0, Math.min(currentScene().objects.length, change.at ?? currentScene().objects.length)), 0, change.o);
  } else if (change.t === "set" && index >= 0 && change.p) {
    Object.assign(currentScene().objects[index], change.p);
  } else if (change.t === "remove" && index >= 0) {
    currentScene().objects.splice(index, 1);
  } else {
    return false;
  }
  currentScene().rev += Math.max(1, Math.floor(Number(change.n) || 1)); // a merged change counts for those it stands for
  return true;
}

// ---- Terrain scan -----------------------------------------------------------------------------
// `psr:ask {"q":"scan","at":[x,y,z],"radius":48,"rays":20000,"dist":64}` — the blocks around a point
// (the editor's Working view; the player's eyes without "at"), in the player's dimension, for the
// editor's Working view (from Pose Studio's scan), in two passes:
//  1. Terrain: one ray straight down per block column within `radius`, so the ground has no gaps;
//     rays continue through leaves and logs to the ground under trees, and cliff sides are filled
//     in down to the lowest neighbouring column.
//  2. Eye rays: `rays` rays in every direction from the player's eyes (up to `dist` blocks), which
//     pick up trunks, overhangs, walls and anything under a canopy.
// The answer: `O|x|y|z` (the origin block), `P|index|type` (the palette), `C|max` if the scan was
// cut off, and `Q|` items of blocks: 8 characters each, x, y, z (from the origin, offset by 2048)
// and the palette index, two CODE_ALPHABET characters apiece.
const MAX_SCAN_BLOCKS = 1000000;
const CODE_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";
const code2 = (n) => CODE_ALPHABET[(n >> 6) & 63] + CODE_ALPHABET[n & 63];
const FOLIAGE = /leaves|log$|_wood$|stem$|hyphae|vine|mushroom_block|bamboo|azalea/;
const TERRAIN = /grass_block|dirt|podzol|mycelium|mud|stone|deepslate|andesite|granite|diorite|tuff|calcite|sand|gravel|clay|terracotta|snow|ice|netherrack|end_stone|moss_block|ore$/;
const MAX_CLIFF_FILL = 16;
const LIQUID = /^(flowing_)?(water|lava)$/;
// Blocks lower than a whole one: what's under them is wanted too (the ground under snow).
const THIN = /snow_layer|carpet|slab|stairs|pink_petals|leaf_litter|wildflowers|path|farmland|waterlily|lily_pad/;
// Blocks drawn by their states: slabs (top or bottom), snow layers (how deep), stairs (which way).
const SHAPED = /slab|stairs|snow_layer/;
// Plants two blocks tall: their top half is the block above.
const TALL = /^(tall_grass|large_fern|sunflower|lilac|rose_bush|peony|double_plant|tall_dry_grass|pitcher_plant|small_dripleaf_block)$/;
// Ground nothing grows or lies on (and water: a ray stops at its surface), so the block above it
// isn't looked at. (Not plain stone or sand: snow lies on mountain stone, dead bushes on sand.)
const BARE = /^(water|lava|flowing_water|flowing_lava|deepslate|cobbled_deepslate|tuff|gravel|andesite|granite|diorite|netherrack|basalt|blackstone|end_stone|bedrock|.*_ore|magma|obsidian|sandstone|red_sandstone|ice|packed_ice|blue_ice)$/;
// Blocks nothing shows (in game they're seen only in creative): not kept.
const INVISIBLE = /^(light_block(_\d+)?|structure_void)$/;
const SCAN_AREAS = ["psr_scan_0", "psr_scan_1", "psr_scan_2", "psr_scan_3"];

function stateOf(permutation, name) {
  for (const n of [`minecraft:${name}`, name]) {
    try {
      const value = permutation.getState(n);
      if (value !== undefined) return value;
    } catch {
      // (not this name)
    }
  }
  return undefined;
}

// A block as the scan keeps it: its type, and after a "#" what its shape needs.
function blockKey(block) {
  const type = block.typeId.replace(/^minecraft:/, "");
  if (!SHAPED.test(type) || type.includes("double_slab")) return type;
  const p = block.permutation;
  if (type === "snow_layer") return `${type}#${(Number(stateOf(p, "height")) || 0) + 1}`;
  if (type.includes("slab")) return `${type}#${stateOf(p, "vertical_half") === "top" ? "t" : "b"}`;
  return `${type}#${Number(stateOf(p, "weirdo_direction")) || 0}${stateOf(p, "upside_down_bit") ? "u" : "d"}`;
}

// Blocks as `V|` items (or `U|` with more than 64 block types): runs of blocks straight above
// each other, each run x, z and its lowest y (two characters apiece, offset by 2048), how many
// (one character), then each block's palette index (one character, or two for `U|`).
function packBlocks(blocks, paletteSize) {
  if (paletteSize > 64) {
    // (more types than one character holds: `Q|` items, each block on its own, which is smaller then)
    const items = [];
    let current = "";
    for (const [key, palette] of blocks) {
      const [x, y, z] = key.split(".").map(Number);
      current += code2(x + 2048) + code2(y + 2048) + code2(z + 2048) + code2(palette);
      if (current.length + 8 > MAX_ITEM_LENGTH - 2) {
        items.push("Q|" + current);
        current = "";
      }
    }
    if (current) items.push("Q|" + current);
    return items;
  }
  const width = paletteSize > 64 ? 2 : 1;
  const tag = width === 1 ? "V|" : "U|";
  const columns = new Map();
  for (const [key, palette] of blocks) {
    const [x, y, z] = key.split(".").map(Number);
    const column = `${x}.${z}`;
    let list = columns.get(column);
    if (!list) columns.set(column, (list = { x, z, blocks: [] }));
    list.blocks.push([y, palette]);
  }
  const room = MAX_ITEM_LENGTH - tag.length;
  const items = [];
  let current = "";
  const put = (run) => {
    if (current.length + run.length > room) {
      items.push(tag + current);
      current = "";
    }
    current += run;
  };
  for (const { x, z, blocks: list } of columns.values()) {
    list.sort((a, b) => a[0] - b[0]);
    for (let i = 0; i < list.length; ) {
      let n = 1;
      while (i + n < list.length && list[i + n][0] === list[i][0] + n && n < 63 && 7 + (n + 1) * width <= room) n++;
      let run = code2(x + 2048) + code2(z + 2048) + code2(list[i][0] + 2048) + CODE_ALPHABET[n];
      for (let k = 0; k < n; k++) run += width === 1 ? CODE_ALPHABET[list[i + k][1]] : code2(list[i + k][1]);
      put(run);
      i += n;
    }
  }
  if (current) items.push(tag + current);
  return items;
}

// Runs a job for up to `budget` ms of each tick (a scan finishes in far fewer ticks than with
// system.runJob, which only gives it what's left over of a tick).
function runFast(job, budget = 20) {
  const id = system.runInterval(() => {
    const end = Date.now() + budget;
    try {
      while (Date.now() < end) {
        if (job.next().done) {
          system.clearRun(id);
          return;
        }
      }
    } catch (error) {
      system.clearRun(id);
      console.warn(`Pose Studio Replay: ${error}`);
    }
  }, 1);
}

// Minecraft only keeps the chunks near players loaded: a bigger scan loads its area first with
// ticking areas (chunk-aligned boxes of at most 10×10 chunks), removed again when it is done.
function scanBoxes(eye, reach) {
  const c0x = Math.floor((eye.x - reach) / 16), c1x = Math.floor((eye.x + reach) / 16);
  const c0z = Math.floor((eye.z - reach) / 16), c1z = Math.floor((eye.z + reach) / 16);
  const split = (a, b) => {
    const n = Math.ceil((b - a + 1) / 10);
    const size = Math.ceil((b - a + 1) / n);
    const out = [];
    for (let c = a; c <= b; c += size) out.push([c, Math.min(b, c + size - 1)]);
    return out;
  };
  const boxes = [];
  for (const [ax, bx] of split(c0x, c1x)) for (const [az, bz] of split(c0z, c1z)) boxes.push({ x0: ax * 16, z0: az * 16, x1: bx * 16 + 15, z1: bz * 16 + 15 });
  return boxes.slice(0, SCAN_AREAS.length);
}

function setScanAreas(dim, boxes) {
  SCAN_AREAS.forEach((name, i) => {
    try {
      dim.runCommand(`tickingarea remove ${name}`);
    } catch {
      // none there
    }
    const b = boxes[i];
    if (!b) return;
    try {
      dim.runCommand(`tickingarea add ${b.x0} 0 ${b.z0} ${b.x1} 0 ${b.z1} ${name}`);
    } catch {
      // the world has its 10: what's loaded anyway is scanned
    }
  });
}

function startScan(player, op, request) {
  if (!player) return setError(op, "the scan needs a player in the world");
  const answer = beginAnswer(op);
  publishPages(answer.op, 0);
  const settings = {
    radius: Math.max(0, Math.min(144, Number(request.radius ?? 48))),
    rays: Math.max(0, Math.min(200000, Number(request.rays ?? 20000))),
    dist: Math.max(4, Math.min(160, Number(request.dist) || 64)),
    loc: request.loc ?? activeLoc(), // (where the scan is kept)
  };
  const dim = player.dimension;
  const at = Array.isArray(request.at) && request.at.length >= 3 ? request.at.map(Number) : null;
  const eye = at && at.every(Number.isFinite) ? { x: at[0], y: at[1], z: at[2] } : player.getHeadLocation();
  const reach = Math.max(settings.radius, settings.rays ? Math.min(settings.dist, 128) : 0);
  // Away from the player (or a big scan), the area may not be loaded: load it first.
  const head = player.getHeadLocation();
  const far = Math.hypot(eye.x - head.x, eye.z - head.z) > 16;
  const boxes = reach > 32 || far ? scanBoxes(eye, reach) : [];
  const run = () =>
    runFast(
      (function* () {
        try {
          yield* scanJob(answer, dim, eye, settings);
        } catch (error) {
          failAnswer(answer, error);
        } finally {
          if (boxes.length) setScanAreas(dim, []);
        }
      })(),
      40 // (a scan is a one-off: most of each tick, the game slows while it runs)
    );
  if (!boxes.length) return run();
  setScanAreas(dim, boxes);
  const y = Math.floor(eye.y);
  const loaded = (x, z) => {
    try {
      return dim.getBlock({ x, y, z }) !== undefined;
    } catch {
      return false;
    }
  };
  const ready = () => boxes.every((b) => loaded(b.x0, b.z0) && loaded(b.x1, b.z0) && loaded(b.x0, b.z1) && loaded(b.x1, b.z1));
  let tries = 0;
  const wait = system.runInterval(() => {
    // after 15 seconds, whatever has loaded is scanned
    if (!ready() && ++tries < 60) return;
    system.clearRun(wait);
    run();
  }, 5);
}

function* scanJob(answer, dimension, eye, { radius, rays, dist, loc }) {
  const started = Date.now();
  const ox = Math.floor(eye.x);
  const oy = Math.floor(eye.y);
  const oz = Math.floor(eye.z);
  const palette = new Map();
  const blocks = new Map();
  const add = (x, y, z, type) => {
    if (blocks.size >= MAX_SCAN_BLOCKS) return;
    const key = `${x - ox}.${y - oy}.${z - oz}`;
    if (blocks.has(key)) return;
    if (!palette.has(type)) palette.set(type, palette.size);
    blocks.set(key, palette.get(type));
  };
  const cast = (from, dir, maxDistance) => {
    try {
      return dimension.getBlockFromRay(from, dir, { maxDistance, includeLiquidBlocks: true, includePassableBlocks: false });
    } catch {
      return undefined; // unloaded chunk or outside the world
    }
  };
  const blockAt = (x, y, z) => {
    try {
      return dimension.getBlock({ x, y, z });
    } catch {
      return undefined; // unloaded
    }
  };

  // Rays skip what can be walked through (plants, snow, water), so just above the ground of each
  // column the blocks are looked at directly: a plant or snow there is kept, and a liquid is
  // followed up to its surface.
  const addAbove = (x, groundY, z) => {
    let surfaceY;
    let surfaceType;
    for (let y = groundY + 1; y < groundY + 64; y++) {
      const block = blockAt(x, y, z);
      if (!block || block.isAir) break;
      const type = block.typeId.replace(/^minecraft:/, "");
      const liquid = LIQUID.test(type);
      if (y === groundY + 1 && !liquid) {
        // The ray came down through it (rays stop at leaves and logs, then go on below them): marked
        // "~", for the editor to stand figures in it, not on it, whatever it's called.
        const through = FOLIAGE.test(type) ? "" : "~";
        if (!INVISIBLE.test(type)) add(x, y, z, blockKey(block) + through);
        // (a plant two blocks tall: its top half too)
        const bare = type.replace(/^[^:]*:/, "");
        if (TALL.test(bare) || /(^|_)(tall|double)_/.test(bare)) {
          const upper = blockAt(x, y + 1, z);
          if (upper?.typeId === block.typeId) add(x, y + 1, z, blockKey(upper) + through);
        }
      }
      // Seagrass and kelp are waterlogged: water too, as far as the surface goes.
      if (!liquid && !block.isWaterlogged) break;
      surfaceY = y;
      surfaceType = liquid ? type.replace(/^flowing_/, "") : "water";
    }
    if (surfaceType) add(x, surfaceY, z, surfaceType);
  };

  // ---- Pass 1: terrain columns ----
  const top = Math.min(dimension.heightRange.max - 1, oy + 64);
  const bottom = Math.max(dimension.heightRange.min, oy - 96);
  const ground = new Map(); // "x,z" -> { y, type }
  const columns = [];
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) if (dx * dx + dz * dz <= radius * radius) columns.push([ox + dx, oz + dz]);
  }
  const down = { x: 0, y: -1, z: 0 };
  for (let i = 0; i < columns.length; i++) {
    const [x, z] = columns[i];
    let y = top + 1;
    for (let hits = 0; hits < 8; hits++) {
      const hit = cast({ x: x + 0.5, y: y - 0.001, z: z + 0.5 }, down, y - bottom);
      if (!hit) break;
      const b = hit.block;
      const type = blockKey(b);
      add(b.location.x, b.location.y, b.location.z, type);
      y = b.location.y;
      if (!FOLIAGE.test(type)) {
        ground.set(`${x},${z}`, { y, type });
        // (under a thin block: the block it lies on)
        if (THIN.test(type)) {
          const under = blockAt(x, y - 1, z);
          if (under && !under.isAir) add(x, y - 1, z, blockKey(under));
        }
        // (nothing grows or settles on these: no need to look above them)
        if (!BARE.test(type)) addAbove(x, y, z);
        break;
      }
    }
    if (i % 64 === 0) {
      answer.progress = 0.5 * (i / columns.length);
      yield;
    }
  }

  // Fill cliff and slope sides so steps don't float.
  for (const [key, g] of ground) {
    if (!TERRAIN.test(g.type)) continue;
    const [x, z] = key.split(",").map(Number);
    let lowest = g.y;
    for (const [nx, nz] of [[x + 1, z], [x - 1, z], [x, z + 1], [x, z - 1]]) {
      const n = ground.get(`${nx},${nz}`);
      if (n) lowest = Math.min(lowest, n.y);
    }
    const fillType = /grass_block|mycelium|podzol|snow_layer/.test(g.type) ? "dirt" : g.type.replace(/#.*/, "").replace(/_slab$|_stairs$/, "");
    for (let y = g.y - 1; y > lowest && y >= g.y - MAX_CLIFF_FILL; y--) add(x, y, z, fillType);
  }
  yield;

  const columnsTook = Date.now() - started;
  // ---- Biomes: one for each 4×4 column of blocks (how Minecraft keeps them) ----
  const biomes = new Map(); // name -> index
  const cells = [];
  if (typeof dimension.getBiome === "function") {
    const reach = Math.max(radius, rays ? dist : 0) + 4;
    const cx0 = ox >> 2, cz0 = oz >> 2, cr = Math.ceil(reach / 4);
    let n = 0;
    for (let cx = cx0 - cr; cx <= cx0 + cr; cx++) {
      for (let cz = cz0 - cr; cz <= cz0 + cr; cz++) {
        if ((cx - cx0) ** 2 + (cz - cz0) ** 2 > cr * cr || (cx & 1) || (cz & 1)) continue;
        const x = cx * 4 + 2, z = cz * 4 + 2;
        const g = ground.get(`${x},${z}`);
        try {
          const id = dimension.getBiome({ x, y: g ? g.y + 1 : oy, z }).id.replace(/^minecraft:/, "");
          if (!biomes.has(id)) biomes.set(id, biomes.size);
          cells.push(code2(cx - cx0 + 2048) + code2(cz - cz0 + 2048) + code2(biomes.get(id)));
        } catch {
          // (unloaded)
        }
        if (++n % 64 === 0) {
          answer.progress = 0.5 + 0.1 * Math.min(1, (4 * n) / (Math.PI * cr * cr));
          yield;
        }
      }
    }
  }

  const biomesTook = Date.now() - started - columnsTook;
  // ---- Pass 2: rays from the eyes ----
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < rays; i++) {
    // Fibonacci sphere: evenly spread directions.
    const y = 1 - (2 * (i + 0.5)) / rays;
    const r = Math.sqrt(1 - y * y);
    const a = golden * i;
    const hit = cast(eye, { x: Math.cos(a) * r, y, z: Math.sin(a) * r }, dist);
    if (hit) add(hit.block.location.x, hit.block.location.y, hit.block.location.z, blockKey(hit.block));
    if (i % 100 === 0) {
      answer.progress = 0.6 + 0.4 * (i / rays);
      yield;
    }
  }

  const items = [`O|${ox}|${oy}|${oz}|${dimension.id}`];
  for (const [type, index] of palette) items.push(`P|${index}|${type}`);
  for (const [biome, index] of biomes) items.push(`R|${index}|${biome}`);
  const perItem = Math.floor((MAX_ITEM_LENGTH - 2) / 6);
  for (let i = 0; i < cells.length; i += perItem) items.push("B|" + cells.slice(i, i + perItem).join(""));
  if (blocks.size >= MAX_SCAN_BLOCKS) items.push(`C|${MAX_SCAN_BLOCKS}`);
  items.push(...packBlocks(blocks, palette.size));
  // (how it went, for the editor's log)
  items.push(`T|${Date.now() - started}|${columnsTook}|${biomesTook}|${blocks.size}|${biomes.size}|${typeof dimension.getBiome === "function" ? 1 : 0}`);
  finishAnswer(answer, items);
  // Kept in the world, so the editor finds the terrain again next time (and others get it with
  // the world).
  yield* saveTerrainScan(items, loc);
}

// ---- Saved terrain ------------------------------------------------------------------------------
// Every scan's answer (its O|, P|, C| and Q| items, one per line) in dynamic properties of at most
// 30000 characters: psr:terrain.<scan>.<part>, with psr:terrain.<scan>.parts and psr:terrain.count.
// (each location keeps its own: "psr:terrain.<location id>"; none: "psr:terrain")
const TERRAIN_KEY = "psr:terrain";
const terrainKey = (loc) => (loc ? `${TERRAIN_KEY}.${loc}` : TERRAIN_KEY);

function* saveTerrainScan(items, loc = activeLoc()) {
  try {
    const scan = Number(world.getDynamicProperty(`${terrainKey(loc)}.count`) ?? 0);
    const text = items.join("\n");
    let parts = 0;
    for (let i = 0; i < text.length; i += CHUNK) {
      world.setDynamicProperty(`${terrainKey(loc)}.${scan}.${parts++}`, text.slice(i, i + CHUNK));
      if (parts % 8 === 0) yield;
    }
    world.setDynamicProperty(`${terrainKey(loc)}.${scan}.parts`, parts);
    world.setDynamicProperty(`${terrainKey(loc)}.count`, scan + 1);
  } catch (error) {
    tell(`the scanned terrain could not be saved in the world: ${String(error).slice(0, 120)}`, false);
  }
}

function savedTerrainItems(loc = activeLoc()) {
  const items = [];
  const count = Number(world.getDynamicProperty(`${terrainKey(loc)}.count`) ?? 0);
  for (let scan = 0; scan < count; scan++) {
    const parts = Number(world.getDynamicProperty(`${terrainKey(loc)}.${scan}.parts`) ?? 0);
    let text = "";
    for (let part = 0; part < parts; part++) text += String(world.getDynamicProperty(`${terrainKey(loc)}.${scan}.${part}`) ?? "");
    if (text) items.push(...text.split("\n"));
  }
  return items;
}

function clearSavedTerrain(loc = activeLoc()) {
  const count = Number(world.getDynamicProperty(`${terrainKey(loc)}.count`) ?? 0);
  for (let scan = 0; scan < count; scan++) {
    const parts = Number(world.getDynamicProperty(`${terrainKey(loc)}.${scan}.parts`) ?? 0);
    for (let part = 0; part < parts; part++) world.setDynamicProperty(`${terrainKey(loc)}.${scan}.${part}`, undefined);
    world.setDynamicProperty(`${terrainKey(loc)}.${scan}.parts`, undefined);
  }
  world.setDynamicProperty(`${terrainKey(loc)}.count`, undefined);
}

// ---- Mannequins -------------------------------------------------------------------------------
// Every "player" object of the scene is a psr:mannequin entity in the world (tagged psr_id.<id>),
// posed through its properties like Pose Studio's: two 12-bit values per int property, the turns
// (x, y, z per bone, in 360/4096 steps) in psr:a0..14 and the moves in psr:o0..13. The whole
// figure faces its way through the pose_root bone (the entity itself keeps rotation 0).
// A player object: {"id","type":"player","name","dim","pos":[x,y,z] (feet),"rot":[0,yaw],
// "bones":{"head":[x,y,z],...} (degrees, Bedrock animation convention),"skin":0,"slim":false}.
const MANNEQUIN = "psr:mannequin";

// Locations: each object belongs to one (object.loc, a location object's id) or to none; only the
// active location's things (the location object with "active") are in the world.
const activeLoc = () => currentScene().objects.find((o) => o.type === "location" && o.active)?.id ?? "";
const locationOf = (object) =>
  object.loc && currentScene().objects.some((o) => o.type === "location" && o.id === object.loc) ? object.loc : ""; // (its location deleted: none)
// (in the active location and not hidden with its eye in the editor)
const inLoc = (object) => locationOf(object) === activeLoc() && !object.hidden;
// Mobs: an entity per model, psr:proxy_N (generated into both packs by the editor; psr:look picks
// its texture, psr:p0..29 hold 60 packed bone angles). All of them are in the family psr_proxy.
const PROXY_FAMILY = "psr_proxy";
// Steps of placing a mob, in Minecraft's content log (to find where something goes wrong).
const TRACE = false; // (on: every step of placing a mob goes in the content log)
const trace = (text) => TRACE && console.warn(`[PSR trace] ${text}`);
const entityTypeOf = (object) =>
  object?.type === "player" ? MANNEQUIN : object?.type === "entity" && Number.isFinite(Number(object.proxy)) ? `psr:proxy_${Math.round(Number(object.proxy))}` : undefined;
// Every entity of this world that shows a scene object (mannequins and mobs).
function sceneEntities(dim, tag) {
  const options = tag ? { tags: [tag] } : {};
  return [...dim.getEntities({ ...options, type: MANNEQUIN }), ...dim.getEntities({ ...options, families: [PROXY_FAMILY] })];
}
const ID_TAG = "psr_id.";
const POSED_BONES = ["waist", "body", "head", "rightArm", "leftArm", "rightLeg", "leftLeg", "rightItem", "leftItem"];
const ANGLE_PROPS = Array.from({ length: 15 }, (_, i) => `psr:a${i}`);
const OFFSET_PROPS = Array.from({ length: 14 }, (_, i) => `psr:o${i}`);
const encodeAngle = (deg) => ((Math.round(((Number(deg) || 0) + 180) * 4096 / 360) % 4096) + 4096) % 4096;
const encodeOffset = (u) => Math.max(0, Math.min(4095, Math.round((Number(u) || 0) * 64) + 2048));

function packPairs(values, count, encode) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(encode(values[i * 2]) * 4096 + encode(values[i * 2 + 1]));
  return out;
}

// The mannequin of an object; extra copies (a world loads its chunks before their entities, so
// one may have been placed again meanwhile) are removed.
function findMannequinEntity(dim, id, type = MANNEQUIN) {
  try {
    const found = dim.getEntities({ type, tags: [ID_TAG + id] });
    for (const extra of found.slice(1)) extra.remove();
    return found[0];
  } catch {
    return undefined;
  }
}

// What the game has for each mannequin (for the editor to show): `G|id|count|x|y|z|a0|a1|a2`.
function mannequinItems() {
  const items = [];
  for (const object of currentScene().objects) {
    if (!entityTypeOf(object)) continue;
    try {
      const found = world.getDimension(object.dim ?? "minecraft:overworld").getEntities({ type: entityTypeOf(object), tags: [ID_TAG + object.id] });
      const e = found[0];
      if (!e) {
        items.push(`G|${object.id}|0`);
        continue;
      }
      const l = e.location;
      const p = (name) => {
        try {
          return e.getProperty(name);
        } catch (error) {
          return "x";
        }
      };
      const problem = (equipmentProblems.get(object.id) ?? "").replace(/\|/g, "/").slice(0, 160);
      const angles = object.type === "entity" ? ["psr:p0", "psr:p1", "psr:p2"] : ["psr:a0", "psr:a1", "psr:a2"];
      items.push(`G|${object.id}|${found.length}|${l.x.toFixed(2)}|${l.y.toFixed(2)}|${l.z.toFixed(2)}|${p(angles[0])}|${p(angles[1])}|${p(angles[2])}|${problem}`);
    } catch (error) {
      items.push(`G|${object.id}|E|${escapeItem(String(error)).slice(0, 60)}`);
    }
  }
  return items;
}

// ---- Players and mobs too far away to be drawn (from Pose Studio) ------------------------------
// Two things stop Minecraft drawing a mannequin or mob where it belongs:
//
// It only shows a player the entities that are near them. One that's further from the player than
// `farBeyond` blocks is therefore kept near the player instead, a whole number of 16-block steps
// from where it's drawn on each axis, and told how many (psr:far): its animation moves the whole
// model that many steps.
//
// And it draws nothing further than its render distance from where the picture is taken (the game
// camera while the editor has it, else the player's eyes). One that's further than `farRange`
// blocks from there is drawn nearer and smaller instead: on the line from the eye to where it
// belongs, `farRange` blocks along it, and as much smaller as that's nearer. From the eye that
// looks the same. How much smaller is a number from 1 to 4095 (4096ths) kept in the spare room of
// a property the entity has anyway: psr:skin (in 128s) for a mannequin, psr:look (in 4096s) for a
// mob; 0 is full size. As the eye moves, where it's drawn and how small are worked out again.
//
// `psr:far {"d": blocks, "r": blocks}` says how far from the player is too far, and how far from
// the eye things are drawn (0: neither is done); `psr:eye {"x","y","z","yaw","pitch","dim"}` where the game
// camera is ({}: the player's eyes). psr:far: 0 in its own place, else (x steps + 64) + 128 *
// (y steps + 64) + 16384 * (z steps + 64), the steps from the entity to where it's drawn.
const FAR_KEY = "psr:farbeyond";
const FAR_STEP = 16;
const FAR_STEPS = 63;
const CARRY_UP = 16; // a carried one is kept about this far above the player (out of the way of what they click on)
const CARRY_REACH = 28; // ...and fetched again when the player is this far from where it's kept
const FAR_BACK = 6; // it's only put back in its place when the player is this much nearer than too far
let farBeyond = 0;
let farRange = 0;
let freeCamera = null; // where the game camera is while the editor has it: { dim, x, y, z }
const homes = new Map(); // entity id -> { entity, at, steps, code, small, plain, spot, drawn }

const farCode = (steps) => steps[0] + 64 + 128 * (steps[1] + 64) + 16384 * (steps[2] + 64);
const carriedAt = (at, steps) => ({ x: at.x - steps[0] * FAR_STEP, y: at.y - steps[1] * FAR_STEP, z: at.z - steps[2] * FAR_STEP });
// the property that has room for how much smaller an entity is drawn, and what one step of it is worth there
const smallSlot = (entity) => (entity.typeId === MANNEQUIN ? ["psr:skin", 128] : ["psr:look", PROXY_LOOKS]);
const PROXY_LOOKS = 4096; // (Proxies.cpp's kMaxLooks)

// A property set that shares its number with how small the entity is drawn: `value` is the property's own part.
function setShared(entity, value) {
  const [property, unit] = smallSlot(entity);
  const home = homes.get(entity.id);
  entity.setProperty(property, value + unit * ((home && home.small) || 0));
}
function setSmall(home, small) {
  if ((home.small || 0) === small) return;
  const [property, unit] = smallSlot(home.entity);
  const own = (Number(home.entity.getProperty(property)) || 0) % unit;
  home.entity.setProperty(property, own + unit * small);
  home.small = small;
}
function setFar(data) {
  farBeyond = Math.max(0, Math.min(1000, Number(data.d) || 0));
  farRange = Math.max(0, Math.min(1000, Number(data.r) || 0));
  world.setDynamicProperty(FAR_KEY, farBeyond || farRange ? `${farBeyond},${farRange}` : undefined);
  settleAll();
}
function viewer() {
  return world.getAllPlayers()[0] || null;
}
// Where the picture is taken from in a dimension: the game camera while the editor has it, else the player's eyes.
function eyeIn(dimension, player) {
  if (freeCamera && freeCamera.dim === dimension.id) return freeCamera;
  try {
    return player.getHeadLocation();
  } catch {
    return player.location;
  }
}
function isLoaded(dimension, at) {
  try {
    return !!dimension.getBlock({ x: Math.floor(at.x), y: Math.max(dimension.heightRange.min, Math.min(dimension.heightRange.max - 1, Math.floor(at.y))), z: Math.floor(at.z) });
  } catch {
    return false;
  }
}
// How many steps from the player's surroundings a place is: the entity is kept that many steps
// back, above the player's head if that's in the open (else a step higher, else level with them).
function stepsFor(at, player) {
  const v = player.location;
  const clamp = (n) => Math.max(-FAR_STEPS, Math.min(FAR_STEPS, n));
  const x = clamp(Math.round((at.x - v.x) / FAR_STEP));
  const z = clamp(Math.round((at.z - v.z) / FAR_STEP));
  const up = Math.round((at.y - (v.y + CARRY_UP)) / FAR_STEP);
  for (const y of [up, up - 1, up + 1]) {
    const steps = [x, clamp(y), z];
    try {
      const spot = carriedAt(at, steps);
      const block = player.dimension.getBlock({ x: Math.floor(spot.x), y: Math.floor(spot.y), z: Math.floor(spot.z) });
      if (!block || block.isAir) return steps;
    } catch {
      return steps; // (above or below the world: nothing in the way there)
    }
  }
  return [x, clamp(up), z];
}
// Carried or in its place, full size or smaller, as it should be now: answers where the entity itself is to be.
function settle(home) {
  const entity = home.entity;
  const player = home.plain ? null : viewer();
  let here = false;
  try {
    here = !!player && player.dimension.id === entity.dimension.id;
  } catch {
    here = false;
  }
  if (!here) return home.steps ? carriedAt(home.drawn || home.at, home.steps) : home.at;
  const at = home.at;
  const v = player.location;
  // further from the eye than the game draws: nearer and smaller, in line with where it belongs
  let drawn = at;
  let small = 0;
  if (farRange > 0) {
    const eye = eyeIn(entity.dimension, player);
    const d = Math.hypot(at.x - eye.x, at.y - eye.y, at.z - eye.z);
    if (d > farRange * (home.small ? 0.98 : 1)) {
      small = Math.max(1, Math.min(4095, Math.round((farRange / d) * 4096)));
      const k = small / 4096;
      drawn = { x: eye.x + (at.x - eye.x) * k, y: eye.y + (at.y - eye.y) * k, z: eye.z + (at.z - eye.z) * k };
    }
  }
  const tooFar = farBeyond > 0 && Math.hypot(v.x - at.x, v.y - at.y, v.z - at.z) > farBeyond - (home.steps ? FAR_BACK : 0);
  const unloaded = !!home.steps && !isLoaded(entity.dimension, at); // (its own place isn't loaded yet: it stays carried)
  if (small || tooFar || unloaded) {
    let steps = home.steps;
    if (steps) {
      const spot = carriedAt(drawn, steps);
      if (Math.hypot(spot.x - v.x, spot.y - (v.y + CARRY_UP), spot.z - v.z) > CARRY_REACH) steps = null;
    }
    if (!steps) steps = stepsFor(drawn, player);
    const keepable = (st) => {
      const spot = carriedAt(drawn, st);
      return Math.hypot(spot.x - v.x, spot.y - (v.y + CARRY_UP), spot.z - v.z) <= CARRY_REACH * 2 && isLoaded(entity.dimension, spot);
    };
    if (!keepable(steps)) {
      steps = stepsFor(drawn, player);
      if (!keepable(steps)) {
        if (home.steps || home.small) {
          home.steps = null;
          home.code = 0;
          home.drawn = null;
          entity.setProperty("psr:far", 0);
          setSmall(home, 0);
        }
        return at;
      }
    }
    const code = farCode(steps);
    try {
      if (code !== home.code) entity.setProperty("psr:far", code);
      setSmall(home, small);
    } catch {
      home.plain = true; // (its pack files are older than this: it stays where it is)
      home.steps = null;
      home.code = 0;
      home.small = 0;
      return at;
    }
    home.steps = steps;
    home.code = code;
    home.drawn = drawn;
    return carriedAt(drawn, steps);
  }
  if (home.steps || home.small) {
    home.steps = null;
    home.code = 0;
    home.drawn = null;
    try {
      entity.setProperty("psr:far", 0);
      setSmall(home, 0);
    } catch {
      home.plain = true;
    }
  }
  return at;
}
// Where the entity for a place is to be put: there, or (when it wouldn't be drawn there) near the player.
function farPlace(entity, at) {
  let home = homes.get(entity.id);
  if (!home) homes.set(entity.id, (home = { entity, at, steps: null, code: 0, small: 0, plain: false }));
  home.entity = entity;
  home.at = { x: at.x, y: at.y, z: at.z };
  home.spot = settle(home);
  return home.spot;
}
// Where a new entity for a place is made: there, or beside the player when it wouldn't be drawn (or loaded) there.
function spawnPlace(at, dimension) {
  const player = viewer();
  try {
    if (!player || player.dimension.id !== dimension.id || !(farBeyond > 0 || farRange > 0)) return at;
    const v = player.location;
    return Math.hypot(v.x - at.x, v.y - at.y, v.z - at.z) > Math.min(farBeyond || Infinity, farRange || Infinity) ? { x: v.x, y: v.y, z: v.z } : at;
  } catch {
    return at;
  }
}
// Everyone as they should be, as the player and the eye move about.
function settleAll() {
  for (const [id, home] of homes) {
    try {
      if (!home.entity.isValid) {
        homes.delete(id);
        continue;
      }
      const to = settle(home);
      const spot = home.spot;
      if (!spot || Math.abs(spot.x - to.x) + Math.abs(spot.y - to.y) + Math.abs(spot.z - to.z) > 0.0005) {
        home.entity.teleport(to, { rotation: { x: 0, y: 0 }, keepVelocity: false });
        home.spot = to;
      }
    } catch {
      // not loaded right now: tried again next time
    }
  }
}
// (every tick while what the eye sees matters: it can move every tick. Else now and then: the player walks)
let farTick = 0;
system.runInterval(timed("far", () => {
  if (!homes.size) return;
  if (farRange > 0 || (++farTick % 5 === 0 && (farBeyond > 0 || [...homes.values()].some((home) => home.steps)))) settleAll();
}), 1);
system.runTimeout(() => {
  const kept = String(world.getDynamicProperty(FAR_KEY) || "").split(",");
  farBeyond = Number(kept[0]) || 0;
  farRange = Number(kept[1]) || 0;
}, 1);

// Puts an entity where an object says. Changed properties only reach players along with a
// movement, so a still one is moved by a ten-thousandth of a block (up, then back down): invisible,
// and the new pose shows at once. While the timeline plays (object._next: where it will be a tick
// from now) it is pushed instead, so that the game glides it there rather than showing 20 jumps a
// second; it is put in place when it isn't where the last push should have taken it.
const glides = new Map(); // object id -> { step } while gliding
function placeEntity(entity, object, location) {
  if (liftBy) location = { ...location, y: location.y + liftBy }; // (a figures-only shot)
  // (too far to be drawn where it belongs: kept near the player, drawn there)
  const kept = farPlace(entity, location);
  if (kept !== location) {
    glides.delete(object.id);
    const nudge = (nudged.get(object.id) ?? false) ? 0 : 0.0001;
    nudged.set(object.id, !nudged.get(object.id));
    entity.teleport({ x: kept.x, y: kept.y + nudge, z: kept.z }, { rotation: { x: 0, y: 0 } });
    homes.get(entity.id).spot = kept;
    return;
  }
  const next = object._next && liftBy ? { ...object._next, y: object._next.y + liftBy } : object._next;
  const glide = glides.get(object.id);
  if (next && glide) {
    try {
      const at = entity.location;
      const miss = Math.hypot(at.x - location.x, at.y - location.y, at.z - location.z);
      let from = at;
      if (miss > 0.08 + glide.step * 0.5) {
        entity.teleport(location, { rotation: { x: 0, y: 0 } });
        from = location;
      }
      const push = { x: next.x - from.x, y: next.y - from.y, z: next.z - from.z };
      glide.step = Math.hypot(push.x, push.y, push.z);
      entity.clearVelocity();
      if (glide.step > 0.0005 && glide.step < 2) {
        entity.applyImpulse(push);
        return;
      }
    } catch {
      glides.delete(object.id); // not for this entity: placed from now on
    }
  } else if (next) {
    glides.set(object.id, { step: 0 });
  } else {
    glides.delete(object.id);
  }
  const nudge = (nudged.get(object.id) ?? false) ? 0 : 0.0001;
  nudged.set(object.id, !nudged.get(object.id));
  try {
    entity.clearVelocity();
  } catch {
    // (never pushed)
  }
  entity.teleport({ x: location.x, y: location.y + nudge, z: location.z }, { rotation: { x: 0, y: 0 } });
}

// ---- Move any part ------------------------------------------------------------------------------
// A big mob shown by several copies in the same spot (object.proxyParts: each copy's parts, bone
// numbers in its model), each part hanging from nothing: where it goes in the model and how it's
// turned are worked out here from the model's bones (object.proxyRig: [name, parent, pivot x, y,
// z, rest turn x, y, z]), everything that holds it counted in, as the editor's model does
// (model/Model.cpp: a bone's turn is z, then y, then x, the x and z turns the other way round).
const matMul = (a, b) => a.map((row) => [0, 1, 2, 3].map((c) => row[0] * b[0][c] + row[1] * b[1][c] + row[2] * b[2][c] + row[3] * b[3][c]));
const matMove = (x, y, z) => [[1, 0, 0, x], [0, 1, 0, y], [0, 0, 1, z], [0, 0, 0, 1]];
const matX = (a) => [[1, 0, 0, 0], [0, Math.cos(a), -Math.sin(a), 0], [0, Math.sin(a), Math.cos(a), 0], [0, 0, 0, 1]];
const matY = (a) => [[Math.cos(a), 0, Math.sin(a), 0], [0, 1, 0, 0], [-Math.sin(a), 0, Math.cos(a), 0], [0, 0, 0, 1]];
const matZ = (a) => [[Math.cos(a), -Math.sin(a), 0, 0], [Math.sin(a), Math.cos(a), 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
const DEG = Math.PI / 180;
const matTurn = (x, y, z) => matMul(matZ(-z * DEG), matMul(matY(y * DEG), matX(-x * DEG)));

// Each copy's 60 values (see Proxies.cpp: flatScripts): the model's turn, then 7 a part.
function flatCodes(object) {
  const rig = Array.isArray(object.proxyRig) ? object.proxyRig : [];
  const worlds = [];
  const three = (v) => [num(v?.[0]), num(v?.[1]), num(v?.[2])];
  const worldOf = (i, depth = 0) => {
    if (worlds[i]) return worlds[i];
    const [name, parent, px, py, pz, rx, ry, rz] = rig[i];
    const base = parent >= 0 && parent < rig.length && depth < 64 ? worldOf(parent, depth + 1) : matMove(0, 0, 0);
    const r = three(object.bones?.[name]), o = three(object.offsets?.[name]);
    worlds[i] = matMul(base, matMul(matMove(o[0] + px, o[1] + py, o[2] + pz), matMul(matTurn(r[0] + num(rx), r[1] + num(ry), r[2] + num(rz)), matMove(-px, -py, -pz))));
    return worlds[i];
  };
  const move = (u) => Math.max(0, Math.min(65535, Math.round(u * 64) + 32768));
  return object.proxyParts.map((part) => {
    const codes = new Array(60).fill(2048);
    for (let k = 0; k < 3; k++) codes[k] = encodeAngle(num(object.rot?.[k]));
    (Array.isArray(part) ? part : []).slice(0, 8).forEach((i, k) => {
      if (!(i >= 0 && i < rig.length)) return;
      const m = worldOf(i);
      // its turn: m's as z, then y, then x (then the x and z the other way round)
      const sy = Math.max(-1, Math.min(1, -m[2][0]));
      const ty = Math.asin(sy);
      let tx, tz;
      if (Math.abs(Math.cos(ty)) > 1e-6) (tx = Math.atan2(m[2][1], m[2][2])), (tz = Math.atan2(m[1][0], m[0][0]));
      else (tx = Math.atan2(-m[1][2], m[1][1])), (tz = 0);
      const at = 3 + k * 7;
      codes[at] = encodeAngle(-tx / DEG);
      codes[at + 1] = encodeAngle(ty / DEG);
      codes[at + 2] = encodeAngle(-tz / DEG);
      // its move: where its pivot lands, less where it is in the model (as the turn about it leaves it)
      const p = [num(rig[i][2]), num(rig[i][3]), num(rig[i][4])];
      const d = [0, 1, 2].map((r) => m[r][3] + m[r][0] * p[0] + m[r][1] * p[1] + m[r][2] * p[2] - p[r]);
      const [m0, m1, m2] = d.map(move);
      codes[at + 3] = m0 >> 4;
      codes[at + 4] = ((m0 & 15) << 8) | (m1 >> 8);
      codes[at + 5] = ((m1 & 255) << 4) | (m2 >> 12);
      codes[at + 6] = m2 & 4095;
    });
    return codes;
  });
}

// A mob: the proxy entity with this object's model (object.proxy), look (object.proxyLook) and pose
// (object.bones, in the order object.proxyBones gives; the first three angles turn the whole model).
function syncProxy(object) {
  const dim = world.getDimension(object.dim ?? "minecraft:overworld");
  const p = object.pos ?? [0, 0, 0];
  const location = { x: Number(p[0]) || 0, y: Number(p[1]) || 0, z: Number(p[2]) || 0 };
  const type = entityTypeOf(object);
  if (!type) return true;
  try {
    trace(`${object.id}: ${type} at ${JSON.stringify(location)}`);
    // (one of another look, from before the object's look changed, goes; a big one's copies stay)
    const copies = Array.isArray(object.proxyParts) && object.proxyParts.length > 1 && Array.isArray(object.proxyRig) ? object.proxyParts.length : 0;
    const copyNumber = (t) => (t.startsWith(type + "_") ? Number(t.slice(type.length + 1)) : -1);
    for (const old of sceneEntities(dim, ID_TAG + object.id)) if (old.typeId !== type && !(copyNumber(old.typeId) >= 1 && copyNumber(old.typeId) < copies)) old.remove();
    let entity = findMannequinEntity(dim, object.id, type);
    trace(`${object.id}: ${entity ? "found" : "spawning"}`);
    if (!entity) {
      entity = dim.spawnEntity(type, spawnPlace(location, dim));
      trace(`${object.id}: spawned`);
      entity.addTag(ID_TAG + object.id);
    }
    placeEntity(entity, object, location);
    // 60 values of 12 bits, two in each of psr:p0..29 (as Proxies.cpp lays them out): the model's
    // turn, each bone's turn, then how far parts are moved, for every bone, or (a mob with many
    // bones: object.proxySlots of them) in slots of a bone's number and its move
    const bones = (Array.isArray(object.proxyBones) ? object.proxyBones : []).slice(0, 19);
    const codes = new Array(60).fill(2048);
    for (let k = 0; k < 3; k++) codes[k] = encodeAngle(Number(object.rot?.[k]) || 0);
    bones.forEach((bone, b) => {
      const r = object.bones?.[bone] ?? [0, 0, 0];
      for (let k = 0; k < 3; k++) codes[3 + b * 3 + k] = encodeAngle(Number(r[k]) || 0);
    });
    const angles = 3 + bones.length * 3;
    const moveOf = (bone) => object.offsets?.[bone] ?? [0, 0, 0];
    const slots = Number.isFinite(Number(object.proxySlots)) ? Number(object.proxySlots) : -1;
    if (slots < 0) {
      bones.forEach((bone, b) => {
        for (let k = 0; k < 3; k++) codes[angles + b * 3 + k] = encodeOffset(moveOf(bone)[k]);
      });
    } else {
      const base = Math.ceil(angles / 2) * 2;
      const moved = bones.map((bone, b) => ({ bone, b })).filter(({ bone }) => moveOf(bone).some((v) => Math.abs(Number(v) || 0) > 1e-3));
      moved.slice(0, slots).forEach(({ bone, b }, slot) => {
        const at = base + slot * 4;
        for (let k = 0; k < 3; k++) codes[at + k] = encodeOffset(moveOf(bone)[k]);
        codes[at + 3] = b + 1;
      });
    }
    trace(`${object.id}: placed`);
    const look = Math.max(0, Math.min(PROXY_LOOKS - 1, Math.round(Number(object.proxyLook) || 0)));
    if (Array.isArray(object.proxyParts) && object.proxyParts.length && Array.isArray(object.proxyRig)) {
      // Move any part: this one draws the first parts, further copies (spawned here) the rest
      const all = flatCodes(object);
      all.forEach((copyCodes, k) => {
        let copy = entity;
        if (k) {
          copy = findMannequinEntity(dim, object.id, `${type}_${k}`);
          if (!copy) {
            copy = dim.spawnEntity(`${type}_${k}`, spawnPlace(location, dim));
            copy.addTag(ID_TAG + object.id);
          }
          placeEntity(copy, object, location);
        }
        for (let i = 0; i < 30; i++) copy.setProperty(`psr:p${i}`, copyCodes[i * 2] * 4096 + copyCodes[i * 2 + 1]);
        setShared(copy, look);
      });
    } else {
      for (let i = 0; i < 30; i++) entity.setProperty(`psr:p${i}`, codes[i * 2] * 4096 + codes[i * 2 + 1]);
      setShared(entity, look);
    }
    if (typeof object.label === "string" && entity.nameTag !== object.label) entity.nameTag = object.label; // (a camera marker's name)
    trace(`${object.id}: posed`);
    syncGear(object);
    failedOnce.delete(object.id);
    return true;
  } catch (error) {
    if (!failedOnce.has(object.id)) {
      failedOnce.add(object.id);
      const text = String(error?.message ?? error);
      const hint = /psr:proxy|property|not found|Invalid|identifier/i.test(text) ? " (reload Minecraft's packs from the editor)" : "";
      tell(`${object.name ?? object.id} could not be shown${hint}: ${text.slice(0, 120)}`, false);
    }
    return false;
  }
}

// Puts a player object's mannequin where the scene says, posed; false if its place isn't loaded.
function syncMannequin(object) {
  // (one of another location: not in the world now)
  if (!inLoc(object)) {
    removeMannequinEntity(object.id);
    removeMannequinEntity(`${object.id}_gear`); // (a mob's helper with it)
    return true;
  }
  if (object.type === "entity") return syncProxy(object);
  const dim = world.getDimension(object.dim ?? "minecraft:overworld");
  const p = object.pos ?? [0, 0, 0];
  const location = { x: Number(p[0]) || 0, y: Number(p[1]) || 0, z: Number(p[2]) || 0 };
  let entity = findMannequinEntity(dim, object.id);
  try {
    if (!entity) {
      entity = dim.spawnEntity(MANNEQUIN, spawnPlace(location, dim));
      entity.addTag(ID_TAG + object.id);
    }
    placeEntity(entity, object, location);
    const yaw = Number(object.rot?.[1]) || 0;
    const turns = [Number(object.rot?.[0]) || 0, yaw, Number(object.rot?.[2]) || 0]; // (about its middle)
    for (const bone of POSED_BONES) {
      // the pose, plus the holding pose for what the hands hold
      const r = object.bones?.[bone] ?? [0, 0, 0];
      const h = object.holdPose?.[bone] ?? [0, 0, 0];
      turns.push((Number(r[0]) || 0) + (Number(h[0]) || 0), (Number(r[1]) || 0) + (Number(h[1]) || 0), (Number(r[2]) || 0) + (Number(h[2]) || 0));
    }
    const angles = packPairs(turns, ANGLE_PROPS.length, encodeAngle);
    // parts moved (pixels, as the game's animations move a bone)
    const moves = [];
    for (const bone of POSED_BONES) {
      const o = object.offsets?.[bone] ?? [0, 0, 0];
      moves.push(Number(o[0]) || 0, Number(o[1]) || 0, Number(o[2]) || 0);
    }
    const offsets = packPairs(moves, OFFSET_PROPS.length, encodeOffset);
    for (let i = 0; i < angles.length; i++) entity.setProperty(ANGLE_PROPS[i], angles[i]);
    for (let i = 0; i < offsets.length; i++) entity.setProperty(OFFSET_PROPS[i], offsets[i]);
    setShared(entity, object.clear ? 64 : Math.max(0, Math.min(32, Math.round(Number(object.skin) || 0))));
    entity.setProperty("psr:slim", !!object.slim);
    applyEquipment(entity, object);
    failedOnce.delete(object.id);
    return true;
  } catch (error) {
    // Usually: not loaded here yet (tried again later, with the area kept loaded). Said once.
    if (!failedOnce.has(object.id)) {
      failedOnce.add(object.id);
      tell(`${object.name ?? object.id} could not be updated: ${String(error?.message ?? error).slice(0, 120)}`, false);
    }
    return false;
  }
}
const failedOnce = new Set();

// Equipment: real items in the mannequin's armour and hand slots, so Minecraft draws them the way
// it does on mobs (other packs' 3D items too). object.equipment = { head, chest, legs, feet,
// mainhand, offhand } of item ids. Only set again when it changes.
const EQUIP_SLOTS = {
  head: "slot.armor.head",
  chest: "slot.armor.chest",
  legs: "slot.armor.legs",
  feet: "slot.armor.feet",
  mainhand: "slot.weapon.mainhand",
  offhand: "slot.weapon.offhand",
};
const appliedEquipment = new Map(); // entity id -> equipment JSON
const equipmentProblems = new Map(); // object id -> what could not be put on
function applyEquipment(entity, object) {
  const equipment = object.equipment && typeof object.equipment === "object" ? object.equipment : {};
  const key = JSON.stringify(equipment);
  if (appliedEquipment.get(entity.id) === key) return;
  appliedEquipment.set(entity.id, key);
  const problems = [];
  for (const [slot, target] of Object.entries(EQUIP_SLOTS)) {
    const wanted = String(equipment[slot] || "air");
    if (!/^[a-z0-9_.:-]+$/i.test(wanted)) {
      problems.push(`${slot}: "${wanted}" is not an item id`);
      continue;
    }
    try {
      entity.runCommand(`replaceitem entity @s ${target} 0 ${wanted}`);
    } catch (e) {
      // Minecraft reports an item it doesn't have as a syntax error at the item's name
      const unknown = /Unexpected|unknown/i.test(String(e)) && String(e).includes(wanted);
      problems.push(unknown ? `${slot}: this world has no item called ${wanted}` : `${slot}: ${wanted} (${String(e?.message ?? e).slice(0, 60)})`);
    }
  }
  if (problems.length) {
    const said = problems.join("; ");
    if (equipmentProblems.get(object.id) !== said) console.warn(`[Pose Studio Replay] ${object.name ?? object.id} could not hold or wear: ${said}`);
    equipmentProblems.set(object.id, said);
  } else equipmentProblems.delete(object.id);
}
const nudged = new Map(); // mannequin id -> whether its last update was nudged up

// Minecraft only keeps chunks near the player loaded, and only there can scripts place or move
// entities. The editor flies anywhere, so the mannequins' places are kept loaded with ticking
// areas (at most four circles of four chunks: Minecraft allows ten per world).
const SCENE_AREAS = ["psr_scene_0", "psr_scene_1", "psr_scene_2", "psr_scene_3"];
let keptAreas = "";
function keepSceneLoaded(objects) {
  const centers = [];
  for (const object of objects) {
    if (!entityTypeOf(object) || !Array.isArray(object.pos) || !inLoc(object)) continue;
    const dim = object.dim ?? "minecraft:overworld";
    const [x, y, z] = object.pos.map(Number);
    if (centers.some((c) => c.dim === dim && Math.hypot(c.x - x, c.z - z) < 40)) continue;
    if (centers.length < SCENE_AREAS.length) centers.push({ dim, x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) });
  }
  const key = JSON.stringify(centers);
  if (key === keptAreas) return;
  keptAreas = key;
  SCENE_AREAS.forEach((name, i) => {
    for (const dimId of ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"]) {
      try {
        world.getDimension(dimId).runCommand(`tickingarea remove ${name}`);
      } catch {
        // none there
      }
    }
    const c = centers[i];
    if (!c) return;
    try {
      world.getDimension(c.dim).runCommand(`tickingarea add circle ${c.x} ${c.y} ${c.z} 4 ${name}`);
    } catch (error) {
      console.warn(`[Pose Studio Replay] ticking area ${name}: ${error}`);
    }
  });
}

function removeMannequinEntity(id) {
  for (const dimId of ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"]) {
    try {
      for (const e of sceneEntities(world.getDimension(dimId), ID_TAG + id)) e.remove();
    } catch {
      // not there
    }
  }
}

// ---- Keyframes -------------------------------------------------------------------------------
// An object's keys (object.keys: [{t, e, pos, rot, bones, fov}], e the ease to the next key:
// linear, smooth or hold) give it at the timeline's time; the editor says where the playhead is
// (psr:time) and whether it plays, and the world plays it by itself, a tick at a time. The same
// sums as the editor's (editor/Anim.cpp).
const anim = { t: 0, playing: false, length: 10, loop: false };
const posing = new Set(); // keyed objects being posed in the editor: shown as posed until keyed

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
function mix(a, b, f) {
  if (typeof a === "number" || typeof b === "number") return num(a) + (num(b) - num(a)) * f;
  if (Array.isArray(a) || Array.isArray(b)) {
    const n = Math.max(Array.isArray(a) ? a.length : 0, Array.isArray(b) ? b.length : 0);
    return Array.from({ length: n }, (_, i) => {
      const x = Array.isArray(a) ? num(a[i]) : 0;
      return x + ((Array.isArray(b) ? num(b[i]) : 0) - x) * f;
    });
  }
  if ((a && typeof a === "object") || (b && typeof b === "object")) {
    // bones: each turn; one missing from a key is unturned there
    const from = a && typeof a === "object" ? a : {};
    const to = b && typeof b === "object" ? b : {};
    const out = {};
    for (const name of Object.keys(from)) out[name] = mix(from[name], to[name] ?? [0, 0, 0], f);
    for (const name of Object.keys(to)) if (!(name in from)) out[name] = mix([0, 0, 0], to[name], f);
    return out;
  }
  return f < 1 ? a : b;
}
const eased = (ease, f) =>
  ease === "hold" ? 0 : ease === "smooth" || ease === "inout" ? f * f * (3 - 2 * f) : ease === "in" ? f * f : ease === "out" ? 1 - (1 - f) * (1 - f) : f;
// A key's own curve (a cubic Bezier with two handles, as CSS's): how far along at f. As editor/Anim.cpp.
function bezier(b, f) {
  const h = Array.isArray(b) ? b : [];
  const x1 = Math.max(0, Math.min(1, num(h[0] ?? 0.42))), y1 = num(h[1] ?? 0), x2 = Math.max(0, Math.min(1, num(h[2] ?? 0.58))), y2 = num(h[3] ?? 1);
  const at = (p1, p2, u) => 3 * (1 - u) * (1 - u) * u * p1 + 3 * (1 - u) * u * u * p2 + u * u * u;
  let lo = 0, hi = 1;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    if (at(x1, x2, mid) < f) lo = mid;
    else hi = mid;
  }
  return at(y1, y2, (lo + hi) / 2);
}
// A curve through the keys (Hermite): "curve" (Catmull-Rom), "steady" (never past a key). As editor/Anim.cpp.
function tangent(prev, here, next, tp, th, tn, havePrev, haveNext, steady) {
  const before = havePrev ? (here - prev) / Math.max(1e-6, th - tp) : 0, after = haveNext ? (next - here) / Math.max(1e-6, tn - th) : 0;
  if (!havePrev) return after;
  if (!haveNext) return before;
  if (steady) return before * after > 0 ? (2 * before * after) / (before + after) : 0;
  return (next - prev) / Math.max(1e-6, tn - tp);
}
function curved(p, a, b, n, tp, t0, t1, tn, f, steady) {
  if (typeof a === "number" || typeof b === "number") {
    const x0 = num(a), x1 = num(b), dt = t1 - t0;
    const m0 = tangent(p === undefined ? 0 : num(p), x0, x1, tp, t0, t1, p !== undefined, true, steady);
    const m1 = tangent(x0, x1, n === undefined ? 0 : num(n), t0, t1, tn, true, n !== undefined, steady);
    const f2 = f * f, f3 = f2 * f;
    return (2 * f3 - 3 * f2 + 1) * x0 + (f3 - 2 * f2 + f) * dt * m0 + (-2 * f3 + 3 * f2) * x1 + (f3 - f2) * dt * m1;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    const size = Math.max(Array.isArray(a) ? a.length : 0, Array.isArray(b) ? b.length : 0);
    const at = (v, i) => (v === undefined ? undefined : Array.isArray(v) && i < v.length ? v[i] : 0);
    return Array.from({ length: size }, (_, i) => curved(at(p, i), at(a, i) ?? 0, at(b, i) ?? 0, at(n, i), tp, t0, t1, tn, f, steady));
  }
  if ((a && typeof a === "object") || (b && typeof b === "object")) {
    const at = (v, k) => (v === undefined ? undefined : v && typeof v === "object" && k in v ? v[k] : [0, 0, 0]);
    const out = {};
    for (const k of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) out[k] = curved(at(p, k), at(a, k), at(b, k), at(n, k), tp, t0, t1, tn, f, steady);
    return out;
  }
  return f < 1 ? a : b;
}
// ---- Curves: each number of a key between keys on a curve with handles (as editor/Anim.cpp) ----
const partOf = (v, p) => (typeof v === "number" ? v : Array.isArray(v) && p < v.length ? num(v[p]) : 0);
function ownHandle(key, name, p) {
  const h = key.h?.[name]?.[p];
  return Array.isArray(h) && h.length >= 4 ? h : undefined;
}
function slopeAt(list, name, p, k, steady) {
  const havePrev = k > 0, haveNext = k + 1 < list.length;
  const v = partOf(list[k][name], p), t = num(list[k].t);
  const before = havePrev ? (v - partOf(list[k - 1][name], p)) / Math.max(1e-6, t - num(list[k - 1].t)) : 0;
  const after = haveNext ? (partOf(list[k + 1][name], p) - v) / Math.max(1e-6, num(list[k + 1].t) - t) : 0;
  if (!havePrev) return after;
  if (!haveNext) return before;
  if (steady) return before * after > 0 ? (2 * before * after) / (before + after) : 0;
  return (partOf(list[k + 1][name], p) - partOf(list[k - 1][name], p)) / Math.max(1e-6, num(list[k + 1].t) - num(list[k - 1].t));
}
function segmentHandles(list, name, p, i) {
  const a = list[i], b = list[i + 1];
  const dt = Math.max(1e-6, num(b.t) - num(a.t));
  const v0 = partOf(a[name], p), v1 = partOf(b[name], p), dv = v1 - v0;
  const e = a.e ?? "linear";
  let out, inn;
  if (e === "linear") (out = [dt / 3, dv / 3]), (inn = [dt / 3, -dv / 3]);
  else if (e === "in") (out = [dt / 3, 0]), (inn = [dt / 3, (-dv * 2) / 3]);
  else if (e === "out") (out = [dt / 3, (dv * 2) / 3]), (inn = [dt / 3, 0]);
  else if (e === "curve" || e === "steady") {
    const m0 = slopeAt(list, name, p, i, e === "steady"), m1 = slopeAt(list, name, p, i + 1, e === "steady");
    (out = [dt / 3, (m0 * dt) / 3]), (inn = [dt / 3, (-m1 * dt) / 3]);
  } else if (e === "bezier") {
    const bz = Array.isArray(a.b) ? a.b : [0.42, 0, 0.58, 1];
    (out = [partOf(bz, 0) * dt, partOf(bz, 1) * dv]), (inn = [(1 - partOf(bz, 2)) * dt, (partOf(bz, 3) - 1) * dv]);
  } else (out = [dt / 3, 0]), (inn = [dt / 3, 0]);
  const ha = ownHandle(a, name, p), hb = ownHandle(b, name, p);
  if (ha) out = [num(ha[2]), num(ha[3])];
  if (hb) inn = [num(hb[0]), num(hb[1])];
  out[0] = Math.max(0, Math.min(dt, out[0]));
  inn[0] = Math.max(0, Math.min(dt, inn[0]));
  return [out, inn];
}
const cubicAt = (p0, p1, p2, p3, u) => {
  const w = 1 - u;
  return w * w * w * p0 + 3 * w * w * u * p1 + 3 * w * u * u * p2 + u * u * u * p3;
};
function curveAt(list, name, p, t) {
  if (t <= num(list[0].t)) return partOf(list[0][name], p);
  if (t >= num(list[list.length - 1].t)) return partOf(list[list.length - 1][name], p);
  let i = 0;
  while (i + 1 < list.length && num(list[i + 1].t) <= t) i++;
  const a = list[i], v0 = partOf(a[name], p);
  if ((a.e ?? "linear") === "hold") return v0;
  const t0 = num(a.t), t1 = num(list[i + 1].t), v1 = partOf(list[i + 1][name], p);
  const [out, inn] = segmentHandles(list, name, p, i);
  let lo = 0, hi = 1;
  for (let k = 0; k < 40; k++) {
    const mid = (lo + hi) / 2;
    if (cubicAt(t0, t0 + out[0], t1 - inn[0], t1, mid) < t) lo = mid;
    else hi = mid;
  }
  return cubicAt(v0, v0 + out[1], v1 + inn[1], v1, (lo + hi) / 2);
}
// Each field (a track) between the keys that have it, so tracks are keyed apart (as editor/Anim.cpp).
function evaluateKeys(keys, t) {
  const sorted = [...keys].sort((a, b) => num(a.t) - num(b.t));
  const names = new Set();
  for (const key of sorted) for (const name of Object.keys(key)) if (!["t", "e", "h", "b"].includes(name)) names.add(name);
  const out = {};
  for (const name of names) {
    const list = sorted.filter((key) => name in key);
    // numbers and lists of numbers: each part on its curve
    if (typeof list[0][name] === "number") {
      out[name] = curveAt(list, name, 0, t);
      continue;
    }
    if (Array.isArray(list[0][name])) {
      out[name] = list[0][name].map((_, p) => curveAt(list, name, p, t));
      continue;
    }
    if (t <= num(list[0].t)) {
      out[name] = list[0][name];
      continue;
    }
    if (t >= num(list[list.length - 1].t)) {
      out[name] = list[list.length - 1][name];
      continue;
    }
    let i = 0;
    while (i + 1 < list.length && num(list[i + 1].t) <= t) i++;
    const a = list[i], b = list[i + 1];
    const t0 = num(a.t), t1 = num(b.t), f = (t - t0) / Math.max(1e-6, t1 - t0), ease = a.e ?? "linear";
    if (ease === "curve" || ease === "steady") {
      const p = list[i - 1], n = list[i + 2];
      out[name] = curved(p?.[name], a[name], b[name], n?.[name], p ? num(p.t) : t0, t0, t1, n ? num(n.t) : t1, f, ease === "steady");
    } else if (ease === "bezier") out[name] = mix(a[name], b[name], bezier(a.b, f));
    else out[name] = mix(a[name], b[name], eased(ease, f));
  }
  return out;
}
// Clips (object.clips: [{a, s, d, r, b, f, tr, mv}]): a mob's own animations baked by the editor, the
// turns ("tr") and moves ("mv", pixels as object.offsets) they add to bones at a time, faded in and out
// over b seconds (as editor/Anim.cpp): {tr: {bone: [x, y, z]}, mv: {...}}.
function clipMotion(object, t) {
  const out = { tr: {}, mv: {} };
  for (const clip of Array.isArray(object.clips) ? object.clips : []) {
    const local = t - num(clip.s);
    const duration = num(clip.d);
    if (local < 0 || local > duration) continue;
    const blend = num(clip.b);
    const weight = blend > 0 ? Math.max(0, Math.min(1, Math.min(local, duration - local) / blend)) : 1;
    const at = local * (num(clip.f) || 20);
    for (const field of ["tr", "mv"]) {
      for (const [bone, axes] of Object.entries(clip[field] ?? {})) {
        const into = (out[field][bone] ??= [0, 0, 0]);
        for (let k = 0; k < 3; k++) {
          const a = axes?.[k];
          let v = 0;
          if (typeof a === "number") v = a;
          else if (Array.isArray(a) && a.length) {
            const last = a.length - 1;
            const i = Math.min(Math.floor(at), last);
            const f = Math.max(0, Math.min(1, at - i));
            v = num(a[i]) + (num(a[Math.min(i + 1, last)]) - num(a[i])) * f;
          }
          into[k] += v * weight;
        }
      }
    }
  }
  return out;
}
const animated = (object) =>
  (Array.isArray(object.keys) && object.keys.length > 0) || (Array.isArray(object.clips) && object.clips.length > 0) || !!object.ride?.on;
// A rider (object.ride: {on: mob id, seat: [x, y, z]}) where its mob is shown: on the seat, facing
// the way the mob faces (as editor/Anim.cpp works it out).
function riderPlace(object, mob) {
  const p = mob.pos ?? [0, 0, 0];
  const s = object.ride?.seat ?? [0, 0, 0];
  const yaw = num(mob.rot?.[1]);
  const a = (yaw * Math.PI) / 180;
  const fx = -Math.sin(a), fz = Math.cos(a), rx = Math.cos(a), rz = Math.sin(a);
  return { pos: [num(p[0]) + rx * num(s[0]) + fx * num(s[2]), num(p[1]) + num(s[1]), num(p[2]) + rz * num(s[0]) + fz * num(s[2])], rot: [0, yaw] };
}
// The object as it shows now: as its keys give it at the timeline's time, its clips on top.
function shown(object, depth = 0) {
  if (!animated(object)) return object;
  if (object.ride?.on && depth < 4) {
    const mob = currentScene().objects.find((o) => o.id === object.ride.on);
    if (mob) object = { ...object, ...riderPlace(object, shown(mob, depth + 1)) };
  }
  let posed = Array.isArray(object.keys) && object.keys.length && !posing.has(object.id) ? { ...object, ...evaluateKeys(object.keys, anim.t) } : { ...object };
  // (the clips' turns on the pose's, their moves on its offsets)
  const motion = clipMotion(object, anim.t);
  for (const [field, into] of [["tr", "bones"], ["mv", "offsets"]]) {
    const added = motion[field];
    if (!Object.keys(added).length) continue;
    const values = { ...(posed[into] ?? {}) };
    for (const [bone, v] of Object.entries(added)) {
      const r = values[bone] ?? [0, 0, 0];
      values[bone] = [num(r[0]) + v[0], num(r[1]) + v[1], num(r[2]) + v[2]];
    }
    posed[into] = values;
  }
  return posed;
}
function showAnimated() {
  const next = new Map(); // object id -> where it will be a tick from now
  const objects = currentScene().objects;
  // (riders last, after the mobs they sit on)
  for (const object of [...objects.filter((o) => !o.ride?.on), ...objects.filter((o) => o.ride?.on)]) {
    if (!animated(object) || !entityTypeOf(object)) continue;
    const now = shown(object);
    if (anim.playing && Array.isArray(object.keys) && object.keys.length && !posing.has(object.id) && !object.ride?.on) {
      // where it will be a tick from now (to glide there)
      const p = evaluateKeys(object.keys, Math.min(anim.length, anim.t + (anim.step ?? 0.05))).pos ?? now.pos ?? [0, 0, 0];
      now._next = { x: num(p[0]), y: num(p[1]), z: num(p[2]) };
      next.set(object.id, now._next);
    } else if (anim.playing && object.ride?.on && next.has(object.ride.on)) {
      // with its mob
      const mob = objects.find((o) => o.id === object.ride.on);
      const at = next.get(object.ride.on);
      const place = riderPlace(object, { ...shown(mob), pos: [at.x, at.y, at.z] });
      now._next = { x: place.pos[0], y: place.pos[1], z: place.pos[2] };
    }
    if (!syncMannequin(now)) unsynced.add(object.id);
  }
}
let editorClock = null; // {t, at}: the editor's playhead as last told, and the tick it came
let exporting = false; // (psr:time "x": an export plays, driveCamera)
let exportTick = -1; // (the ticks played since the export started, counted as the clock steps)
system.runInterval(timed("playing", () => {
  if (!anim.playing) return;
  const from = anim.t;
  anim.step = 0.05 * playSpeed(anim.t);
  if (editorClock) {
    // where the editor's is now (as told, and played on since); a long way off: there at once
    const there = editorClock.t + (system.currentTick - editorClock.at) * anim.step;
    const off = there - (anim.t + anim.step);
    if (Math.abs(off) > 0.5) anim.step += off;
    else anim.step += Math.max(-0.2 * anim.step, Math.min(0.2 * anim.step, off * 0.1)); // (a tenth of the way a tick, at most a fifth faster or slower)
  }
  anim.t += anim.step;
  if (exporting) exportTick++;
  if (anim.t >= anim.length) {
    if (anim.loop) anim.t %= anim.length;
    else {
      anim.t = anim.length;
      anim.playing = false;
      exporting = false;
    }
  }
  showAnimated();
  momentsBetween(from, anim.t);
  driveCamera();
  driveWorld();
}), 1);

// ---- While playing: the Camera view's camera (or the cuts) and the timeline's time of day and
// weather, a tick at a time (as the figures, so the camera glides as smoothly as they move). The
// editor does it while paused. (As editor/Cuts.cpp and editor/View.cpp.)
// `psr:view {"c": the camera looked through, "cuts": following the cuts, "f": the game follows the
// Camera view}`
let viewState = { c: "", cuts: true, f: false };
const driven = { cam: "", fov: -1, time: -1, weather: "" };
const timelineObject = () => currentScene().objects.find((o) => o.type === "timeline" && locationOf(o) === activeLoc());
function timelineList(field) {
  const list = timelineObject()?.[field];
  return Array.isArray(list) ? [...list].sort((a, b) => num(a.t) - num(b.t)) : [];
}
const cameraObject = (id) => currentScene().objects.find((o) => o.id === id && o.type === "camera");
function cameraPoseAt(id, t) {
  const camera = cameraObject(id);
  if (!camera) return undefined;
  const keyed = Array.isArray(camera.keys) && camera.keys.length ? evaluateKeys(camera.keys, t) : {};
  const pos = keyed.pos ?? camera.pos ?? [0, 0, 0];
  const rot = keyed.rot ?? camera.rot ?? [0, 0];
  const shake = shakeAt(camera, t);
  return {
    x: num(pos[0]) + shake.x, y: num(pos[1]) + shake.y, z: num(pos[2]) + shake.z,
    pitch: Math.max(-90, Math.min(90, num(rot[0]) + shake.pitch)), yaw: num(rot[1]) + shake.yaw, fov: num(keyed.fov ?? camera.fov ?? 70),
  };
}

// How fast the timeline plays at a time (its Speed keys, in %: 1 is as recorded).
function playSpeed(t) {
  const keys = timelineObject()?.keys;
  if (!Array.isArray(keys) || !keys.some((k) => "speed" in k)) return 1;
  const v = evaluateKeys(keys, t).speed;
  return typeof v === "number" ? Math.max(0.01, Math.min(8, v / 100)) : 1;
}

// A camera's shake clips at a time (as editor/Shake.cpp: the same sums, so the export matches).
const SHAKE_PRESETS = {
  handheld: { hz: 1.2, rot: 1.2, pos: 0.03 },
  walking: { hz: 1.8, rot: 1.4, pos: 0.06 },
  impact: { hz: 14, rot: 3, pos: 0.12 },
  earthquake: { hz: 8, rot: 1.6, pos: 0.25 },
  drone: { hz: 0.3, rot: 1.5, pos: 0.2 },
};
function shakeWobble(t, hz, seed, channel) {
  const tau = 2 * Math.PI;
  const p = seed * 0.6180339887 + channel * 0.2718281828;
  return (Math.sin(tau * (hz * t + p)) + 0.5 * Math.sin(tau * (2.17 * hz * t + p * 1.7 + 0.31)) + 0.25 * Math.sin(tau * (4.31 * hz * t + p * 2.3 + 0.77))) / 1.75;
}
function shakeAt(camera, t) {
  const out = { x: 0, y: 0, z: 0, pitch: 0, yaw: 0, roll: 0 };
  const or = (v, d) => (typeof v === "number" ? v : d);
  const smooth = (f) => {
    f = Math.max(0, Math.min(1, f));
    return f * f * (3 - 2 * f);
  };
  for (const clip of Array.isArray(camera?.shakes) ? camera.shakes : []) {
    const start = or(clip.s, 0), length = or(clip.d, 0), u = t - start;
    if (u < 0 || u > length || length <= 0) continue;
    const id = SHAKE_PRESETS[clip.p] ? clip.p : "handheld";
    const preset = SHAKE_PRESETS[id];
    const fi = or(clip.fi, 0), fo = or(clip.fo, 0);
    let e = (fi > 0 ? smooth(u / fi) : 1) * (fo > 0 ? smooth((length - u) / fo) : 1);
    if (id === "impact") e *= Math.exp((-5 * u) / length);
    const a = or(clip.a, 0.5) * 2 * e;
    const hz = or(clip.hz, preset.hz), seed = or(clip.k, 0);
    const mix = Math.max(0, Math.min(1, or(clip.m, 0.5)));
    const turn = a * preset.rot * Math.min(1, 2 * mix), move = a * preset.pos * Math.min(1, 2 * (1 - mix));
    out.pitch += turn * shakeWobble(u, hz, seed, 0);
    out.yaw += turn * shakeWobble(u, hz, seed, 1);
    out.roll += turn * 0.6 * shakeWobble(u, hz, seed, 2);
    out.x += move * shakeWobble(u, hz, seed, 3);
    out.y += move * (id === "walking" ? 1.6 * Math.abs(shakeWobble(u, hz * 0.5, seed, 4)) - 0.8 : shakeWobble(u, hz, seed, 4));
    out.z += move * shakeWobble(u, hz, seed, 5);
  }
  return out;
}
// The Camera view at a time: the camera cut to (blending from the one before), else the one looked through.
function viewPoseAt(t) {
  let live;
  const cuts = viewState.cuts ? timelineList("cuts") : [];
  if (cuts.length) {
    let i = 0;
    while (i + 1 < cuts.length && num(cuts[i + 1].t) <= t) i++;
    if (cameraObject(cuts[i].c)) {
      const b = num(cuts[i].b);
      live = i > 0 && b > 0 && t < num(cuts[i].t) + b ? { from: cuts[i - 1].c, to: cuts[i].c, f: (t - num(cuts[i].t)) / b } : { to: cuts[i].c, f: 1 };
    }
  }
  if (!live && viewState.c) live = { to: viewState.c, f: 1 };
  if (!live) return undefined;
  const to = cameraPoseAt(live.to, t);
  const from = live.from && live.f < 1 ? cameraPoseAt(live.from, t) : undefined;
  if (!to || !from) return to && { ...to, cam: live.to };
  const f = live.f * live.f * (3 - 2 * live.f);
  const lerp = (a, b) => a + (b - a) * f;
  const turn = ((((to.yaw - from.yaw) % 360) + 540) % 360) - 180;
  // (while blending it's still the camera it came from: no snap)
  return { x: lerp(from.x, to.x), y: lerp(from.y, to.y), z: lerp(from.z, to.z), pitch: lerp(from.pitch, to.pitch), yaw: from.yaw + turn * f, fov: lerp(from.fov, to.fov), cam: live.from };
}
// Exporting (psr:time "x"): the camera put exactly where it is now each tick, not glided, its turn
// marked with which tick it is (a few hundredths of a degree, eight ticks round); the editor holds
// it back as the client gets it, reads the mark, and puts the camera on itself each frame, exactly
// where it is then (CameraFix.cpp: the same marks).
const exportMark = (n, pitch) => ((n % 8) - 3.5) * 0.02 / Math.max(Math.cos(pitch * DEG), 0.05);
function driveCamera() {
  if (!viewState.f) return;
  const player = firstPlayer();
  // where it will be a tick from now: glided there (a cut: straight there); exporting: where it is
  const p = player && viewPoseAt(exporting ? anim.t : Math.min(anim.length, anim.t + (anim.step ?? 0.05)));
  if (!p) return;
  const cut = p.cam !== driven.cam;
  driven.cam = p.cam;
  const yaw = exporting ? p.yaw + exportMark(exportTick, p.pitch) : p.yaw;
  const options = { location: { x: p.x, y: p.y, z: p.z }, rotation: { x: p.pitch, y: yaw } };
  if (!cut && !exporting) options.easeOptions = { easeTime: 0.05, easeType: EasingType.Linear };
  player.camera.setCamera("minecraft:free", options);
  const fov = Math.round(p.fov * 10) / 10;
  if (fov !== driven.fov) {
    driven.fov = fov;
    player.runCommand(`camera @s fov_set ${fov}`);
  }
}
function driveWorld() {
  const times = timelineList("times");
  if (times.length) {
    const ticks = (k) => ((Math.round(num(k.v ?? 6000)) % 24000) + 24000) % 24000;
    let value;
    if (anim.t <= num(times[0].t)) value = ticks(times[0]);
    else if (anim.t >= num(times[times.length - 1].t)) value = ticks(times[times.length - 1]);
    else {
      let i = 0;
      while (i + 1 < times.length && num(times[i + 1].t) <= anim.t) i++;
      const a = ticks(times[i]), b = ticks(times[i + 1]);
      const forward = (((b - a) % 24000) + 24000) % 24000; // (the sun goes on round: never back)
      const f = (anim.t - num(times[i].t)) / Math.max(1e-6, num(times[i + 1].t) - num(times[i].t));
      value = Math.round(a + forward * f) % 24000;
    }
    if (value !== driven.time) {
      driven.time = value;
      world.setTimeOfDay(value);
    }
  }
  const weathers = timelineList("weathers");
  if (weathers.length) {
    let i = 0;
    while (i + 1 < weathers.length && num(weathers[i + 1].t) <= anim.t) i++;
    const w = weathers[i].w ?? "clear";
    if (w !== driven.weather) {
      driven.weather = w;
      (firstPlayer()?.dimension ?? world.getDimension("overworld")).setWeather(w === "rain" ? WeatherType.Rain : w === "thunder" ? WeatherType.Thunder : WeatherType.Clear);
    }
  }
}

// Actions that happen at a moment (object.actions with k "hit": the hurt flash; "command": c run
// as the entity, so @s is it): done when playing passes their start.
function momentsBetween(from, to) {
  const passed = (s) => (to >= from ? s > from && s <= to : s > from || s <= to); // (looped round)
  for (const object of currentScene().objects) {
    const type = entityTypeOf(object);
    if (!type || !Array.isArray(object.actions)) continue;
    for (const action of object.actions) {
      if ((action.k !== "hit" && action.k !== "command") || !passed(num(action.s))) continue;
      try {
        const entity = findMannequinEntity(world.getDimension(object.dim ?? "minecraft:overworld"), object.id, type);
        if (!entity) continue;
        if (action.k === "hit") entity.applyDamage(1, { cause: "override" });
        else if (typeof action.c === "string" && action.c.trim()) entity.runCommand(action.c.trim().replace(/^\//, ""));
      } catch (error) {
        console.warn(`[Pose Studio Replay] ${object.name ?? object.id}: ${action.k}: ${error}`);
      }
    }
  }
}

// Actions (object.actions: [{k: "fire" | "invisible" | "particle", p: particle id, s, d}]): the
// ones at the timeline's time, applied a few times a second (fire and invisibility are kept up
// while they last and taken away after; particles rise around the entity).
const actionState = new Map(); // object id -> { fire, invisible } as last applied
system.runInterval(timed("actions", () => {
  for (const object of currentScene().objects) {
    const type = entityTypeOf(object);
    if (!type || !inLoc(object)) continue;
    const actions = Array.isArray(object.actions) ? object.actions : [];
    const was = actionState.get(object.id);
    if (!actions.length && !was) continue;
    const active = actions.filter((a) => anim.t >= num(a.s) && anim.t <= num(a.s) + num(a.d));
    const fire = active.some((a) => a.k === "fire");
    const invisible = active.some((a) => a.k === "invisible");
    let entity;
    try {
      const dim = world.getDimension(object.dim ?? "minecraft:overworld");
      entity = findMannequinEntity(dim, object.id, type);
      if (!entity) continue;
      if (fire) entity.setOnFire(1, true);
      else if (was?.fire) entity.extinguishFire(true);
      if (invisible) entity.addEffect("invisibility", 20, { amplifier: 0, showParticles: false });
      else if (was?.invisible) entity.removeEffect("invisibility");
      const at = entity.location;
      for (const a of active) {
        if (a.k !== "particle" || typeof a.p !== "string") continue;
        try {
          dim.spawnParticle(a.p, { x: at.x + (Math.random() - 0.5) * 0.8, y: at.y + 0.4 + Math.random() * 1.4, z: at.z + (Math.random() - 0.5) * 0.8 });
        } catch {
          // (a particle this game doesn't have)
        }
      }
    } catch {
      continue; // not loaded
    }
    if (fire || invisible || actions.length) actionState.set(object.id, { fire, invisible });
    else actionState.delete(object.id);
  }
}), 5);

// ---- Particle emitters --------------------------------------------------------------------------
// A particle object (type "particle", pos, p: the particle, rate a second, spread in blocks) sends
// them out all the time, around its place.
// Fog boxes (type "fog", pos: its middle, size, color, thickness): "particles" keeps a cloud of
// slow smoke in the box; "minecraft" pushes its own fog (psr:fog_<id>, written by the editor:
// Vibrant Visuals' fog between the box's bottom and top) while it's shown.
const fogOwed = new Map();
// "volume" (the default): a fog volume entity (psr:fogvolume) at the box's middle, the size of the box,
// its colour and thickness: soft fog thinning to its edges like a sphere (it works with Vibrant Visuals)
const FOGV_TAG = "psr_fogv.";
let fogvTick = 0;
const fogWarned = new Set();
// The fog volumes' slices face the camera: Minecraft's own (the player's) unless the editor's
// camera is shown, which Minecraft's queries don't know of: its turn is given to them.
function turnFogVolume(e) {
  const c = freeCamera;
  try {
    e.setProperty("psr:cv", !!c);
    if (!c) return;
    const yaw = ((((c.yaw + 180) % 360) + 360) % 360) - 180;
    e.setProperty("psr:cyaw", Math.round(yaw * 10));
    e.setProperty("psr:cpitch", Math.max(-900, Math.min(900, Math.round(c.pitch * 10))));
  } catch {}
}
function turnFogVolumes() {
  for (const dimId of ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"]) {
    for (const type of ["psr:fogvolume", "psr:still"]) {
      try {
        for (const e of world.getDimension(dimId).getEntities({ type })) turnFogVolume(e);
      } catch {}
    }
  }
}

// ---- Still particles: a plane with the particle's picture (psr:still), facing the camera ----
// Its texture (one of the particle textures the editor lists in the pack), the part of it (its
// frame), size and tint are its properties, kept with the particle object (still*).
const STILL_TAG = "psr_still.";
const stillWarned = new Set();
function syncStills() {
  const wanted = new Map();
  if (!shotHide.particles)
    for (const object of currentScene().objects) if (object.type === "particle" && object.still && inLoc(object)) wanted.set(object.id, object);
  for (const dimId of ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"]) {
    let dim;
    try {
      dim = world.getDimension(dimId);
    } catch {
      continue;
    }
    const have = new Set();
    let entities = [];
    try {
      entities = dim.getEntities({ type: "psr:still" });
    } catch {}
    for (const e of entities) {
      const tag = e.getTags().find((t) => t.startsWith(STILL_TAG));
      const id = tag?.slice(STILL_TAG.length);
      const object = id && wanted.get(id);
      if (!object || (object.dim ?? "minecraft:overworld") !== dimId || have.has(id)) {
        e.remove();
        continue;
      }
      have.add(id);
      placeStill(e, object);
    }
    for (const [id, object] of wanted) {
      if (have.has(id) || (object.dim ?? "minecraft:overworld") !== dimId) continue;
      try {
        const p = object.pos ?? [0, 0, 0];
        const e = dim.spawnEntity("psr:still", { x: num(p[0]), y: num(p[1]), z: num(p[2]) });
        e.addTag(STILL_TAG + id);
        placeStill(e, object);
        turnFogVolume(e);
      } catch (error) {
        const text = String(error?.message ?? error);
        if (!/unloaded|not loaded|LocationOutOfWorld|access location/i.test(text) && !stillWarned.has(id)) {
          stillWarned.add(id);
          tell(`${object.name ?? "Still particle"} can't be shown${/psr:still|not found|Invalid/i.test(text) ? " until Minecraft's packs are reloaded" : ""}: ${text.slice(0, 100)}`, false);
        }
      }
    }
  }
}
function placeStill(e, object) {
  const p = object.pos ?? [0, 0, 0];
  const at = { x: num(p[0]), y: num(p[1]), z: num(p[2]) };
  const l = e.location;
  if (Math.hypot(l.x - at.x, l.y - at.y, l.z - at.z) > 0.001 || Math.abs(e.getRotation().y) > 0.01) e.teleport(at, { rotation: { x: 0, y: 0 } });
  const uv = Array.isArray(object.stillUv) ? object.stillUv : [0, 0, 1, 1];
  const size = Array.isArray(object.stillSize) ? object.stillSize : [0.2, 0.2];
  const tint = Array.isArray(object.stillTint) ? object.stillTint : [1, 1, 1];
  const channel = (v) => Math.max(0, Math.min(255, Math.round(num(v) * 255)));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, num(v)));
  const values = {
    "psr:tex": Math.max(0, Math.min(255, Math.round(num(object.stillTex ?? 0)))),
    "psr:u0": clamp(uv[0], -1, 2),
    "psr:v0": clamp(uv[1], -1, 2),
    "psr:us": clamp(uv[2], -1, 1),
    "psr:vs": clamp(uv[3], -1, 1),
    "psr:w": clamp(size[0], 0, 64),
    "psr:h": clamp(size[1], 0, 64),
    "psr:col": channel(tint[0]) * 65536 + channel(tint[1]) * 256 + channel(tint[2]),
    "psr:tint": !!object.stillTinted,
    "psr:blend": !!object.stillBlend,
  };
  try {
    for (const [k, v] of Object.entries(values)) if (e.getProperty(k) !== v) e.setProperty(k, v);
  } catch {}
}
system.runInterval(timed("stills", () => {
  syncStills();
}), 1);
function syncFogVolumes() {
  const wanted = new Map();
  for (const object of currentScene().objects)
    if (object.type === "fog" && (object.mode ?? "volume") === "volume" && inLoc(object)) wanted.set(object.id, object);
  for (const dimId of ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"]) {
    let dim;
    try {
      dim = world.getDimension(dimId);
    } catch {
      continue;
    }
    const have = new Set();
    for (const e of dim.getEntities({ type: "psr:fogvolume" })) {
      const tag = e.getTags().find((t) => t.startsWith(FOGV_TAG));
      const id = tag?.slice(FOGV_TAG.length);
      const object = id && wanted.get(id);
      if (!object || (object.dim ?? "minecraft:overworld") !== dimId || have.has(id)) {
        e.remove();
        continue;
      }
      have.add(id);
      placeFogVolume(e, object);
    }
    for (const [id, object] of wanted) {
      if (have.has(id) || (object.dim ?? "minecraft:overworld") !== dimId) continue;
      try {
        const p = object.pos ?? [0, 0, 0];
        const e = dim.spawnEntity("psr:fogvolume", { x: num(p[0]), y: num(p[1]), z: num(p[2]) });
        e.addTag(FOGV_TAG + id);
        placeFogVolume(e, object);
        turnFogVolume(e);
      } catch (error) {
        // (not loaded there yet: next time; anything else said once)
        const text = String(error?.message ?? error);
        if (!/unloaded|not loaded|LocationOutOfWorld|access location/i.test(text) && !fogWarned.has(id)) {
          fogWarned.add(id);
          tell(`${object.name ?? "Fog"} can't be shown${/psr:fogvolume|not found|Invalid/i.test(text) ? " until Minecraft is restarted (its packs gained the fog volume)" : ""}: ${text.slice(0, 100)}`, false);
        }
      }
    }
  }
}
function placeFogVolume(e, object) {
  const p = object.pos ?? [0, 0, 0], s = object.size ?? [12, 4, 12];
  const at = { x: num(p[0]), y: num(p[1]), z: num(p[2]) };
  const l = e.location;
  // (kept facing south: spawned it faces anywhere, and its slices are turned to the camera from there)
  if (Math.hypot(l.x - at.x, l.y - at.y, l.z - at.z) > 0.01 || Math.abs(e.getRotation().y) > 0.01) e.teleport(at, { rotation: { x: 0, y: 0 } });
  const c = Array.isArray(object.color) ? object.color : [0.82, 0.84, 0.88];
  const channel = (v) => Math.max(0, Math.min(255, Math.round(num(v) * 255)));
  const values = {
    "psr:hx": Math.max(1, Math.round(num(s[0]) * 50)),
    "psr:hy": Math.max(1, Math.round(num(s[1]) * 50)),
    "psr:hz": Math.max(1, Math.round(num(s[2]) * 50)),
    "psr:col": channel(c[0]) * 65536 + channel(c[1]) * 256 + channel(c[2]),
    "psr:den": Math.max(0, Math.min(4, Math.round(num(object.thickness ?? 0.5) * 4))),
  };
  for (const [k, v] of Object.entries(values)) if (e.getProperty(k) !== v) e.setProperty(k, v);
}
const pushedFogs = new Set();
const fogName = (id) => String(id).toLowerCase().replace(/[^a-z0-9]/g, "_");
system.runInterval(timed("fog", () => {
  const shownFogs = new Set();
  for (const object of currentScene().objects) {
    if (object.type !== "fog" || !inLoc(object)) continue;
    if (object.mode === "minecraft") {
      shownFogs.add(object.id);
      continue;
    }
    if ((object.mode ?? "volume") === "volume") continue;
    if (shotHide.particles) continue;
    const p = object.pos ?? [0, 0, 0], s = object.size ?? [12, 4, 12];
    const h = [0, 1, 2].map((i) => Math.max(0.5, Math.min(64, num(s[i]) / 2)));
    const thick = Math.max(0.05, Math.min(1, num(object.thickness ?? 0.5)));
    // so many a second for its size and thickness, each lasting a while
    let owed = (fogOwed.get(object.id) ?? 0) + Math.min(60, thick * h[0] * h[1] * h[2] * 0.12) / 20;
    const color = Array.isArray(object.color) ? object.color : [0.82, 0.84, 0.88];
    const vars = new MolangVariableMap();
    vars.setVector3("variable.dir", { x: 0, y: 1, z: 0 });
    vars.setFloat("variable.speed", 0.05);
    vars.setFloat("variable.spread", 1);
    vars.setFloat("variable.size", 0.6 + thick * 0.9);
    vars.setFloat("variable.life", 6);
    vars.setFloat("variable.gravity", 0);
    vars.setColorRGB("variable.color", { red: num(color[0]), green: num(color[1]), blue: num(color[2]) });
    try {
      const dim = world.getDimension(object.dim ?? "minecraft:overworld");
      for (; owed >= 1; owed--) {
        const r = (k) => num(p[k]) + (Math.random() * 2 - 1) * h[k];
        dim.spawnParticle("psr:smoke", { x: r(0), y: r(1), z: r(2) }, vars);
      }
    } catch {
      owed = 0;
    }
    fogOwed.set(object.id, owed);
  }
  if (++fogvTick % 10 === 0) syncFogVolumes();
  // Minecraft's fog for the boxes shown, and off for the rest
  for (const player of world.getAllPlayers()) {
    for (const id of shownFogs) if (!pushedFogs.has(id)) player.runCommand(`fog @s push psr:fog_${fogName(id)} psr_area_${fogName(id)}`);
    for (const id of pushedFogs) if (!shownFogs.has(id)) player.runCommand(`fog @s remove psr_area_${fogName(id)}`);
  }
  pushedFogs.clear();
  for (const id of shownFogs) pushedFogs.add(id);
}), 1);

// A turned effect's copy (the editor writes it into the resource pack: see Particles.h).
const turnedParticle = (id) => "psr_fx:" + String(id).toLowerCase().replace(/[^a-z0-9_]/g, "_");
const emitted = new Map(); // object id -> particles owed (a fraction carried over between ticks)
const refusedParticles = new Map(); // object id -> a particle the game wouldn't send out (not tried again)
system.runInterval(timed("emitters", () => {
  if (shotHide.particles) return; // (a shot without particles)
  for (const object of currentScene().objects) {
    if (object.type !== "particle" || object.still || typeof object.p !== "string" || refusedParticles.get(object.id) === object.p || !inLoc(object)) continue;
    // (rate a second, or one every so many seconds)
    const every = num(object.every ?? 0);
    let owed = (emitted.get(object.id) ?? 0) + (every > 0 ? 1 / (Math.max(0.05, every) * 20) : Math.max(0, Math.min(200, num(object.rate ?? 5))) / 20);
    const p = object.pos ?? [0, 0, 0];
    const spread = Math.max(0, Math.min(16, num(object.spread ?? 0.5)));
    // an aimable one (the pack's own, psr:): sent where the emitter points, as it says
    const aimed = object.p.startsWith("psr:");
    let vars;
    if (aimed) {
      const pitch = (num(object.rot?.[0]) * Math.PI) / 180;
      const yaw = (num(object.rot?.[1]) * Math.PI) / 180;
      const color = Array.isArray(object.color) ? object.color : [1, 1, 1];
      vars = new MolangVariableMap();
      vars.setVector3("variable.dir", { x: -Math.sin(yaw) * Math.cos(pitch), y: -Math.sin(pitch), z: Math.cos(yaw) * Math.cos(pitch) });
      vars.setFloat("variable.speed", num(object.speed ?? 1));
      vars.setFloat("variable.spread", Math.max(0, Math.min(1, num(object.spread ?? 0.15))));
      vars.setFloat("variable.size", Math.max(0.01, num(object.size ?? 0.1)));
      vars.setFloat("variable.life", Math.max(0.05, num(object.life ?? 1)));
      vars.setFloat("variable.gravity", num(object.gravity ?? 0));
      vars.setColorRGB("variable.color", { red: num(color[0]), green: num(color[1]), blue: num(color[2]) });
    } else if (object.turn || (object.vars && typeof object.vars === "object" && Object.keys(object.vars).length)) {
      // the effect's own settings (a number, a vector [x, y, z], a colour {r, g, b})
      vars = new MolangVariableMap();
      if (object.turn) {
        // where the effect's own x, y and z point: turned by the marker (pitch, then yaw)
        const pitch = (num(object.rot?.[0]) * Math.PI) / 180, yaw = (num(object.rot?.[1]) * Math.PI) / 180;
        const [sp, cp, sy, cy] = [Math.sin(pitch), Math.cos(pitch), Math.sin(yaw), Math.cos(yaw)];
        vars.setVector3("variable.ps_x", { x: cy, y: 0, z: sy });
        vars.setVector3("variable.ps_y", { x: -sp * sy, y: cp, z: sp * cy });
        vars.setVector3("variable.ps_z", { x: -cp * sy, y: -sp, z: cp * cy });
      }
      for (const [name, value] of Object.entries(object.vars ?? {})) {
        if (typeof value === "number") vars.setFloat(`variable.${name}`, value);
        else if (Array.isArray(value)) vars.setVector3(`variable.${name}`, { x: num(value[0]), y: num(value[1]), z: num(value[2]) });
        else if (value && typeof value === "object") vars.setColorRGB(`variable.${name}`, { red: num(value.r ?? 1), green: num(value.g ?? 1), blue: num(value.b ?? 1) });
      }
    }
    try {
      const dim = world.getDimension(object.dim ?? "minecraft:overworld");
      for (; owed >= 1; owed--) {
        if (aimed) {
          dim.spawnParticle(object.p, { x: num(p[0]), y: num(p[1]), z: num(p[2]) }, vars);
          continue;
        }
        const r = () => (Math.random() - 0.5) * 2 * spread;
        dim.spawnParticle(object.turn ? turnedParticle(object.p) : object.p, { x: num(p[0]) + r(), y: num(p[1]) + r(), z: num(p[2]) + r() }, vars);
      }
    } catch (error) {
      owed = 0;
      // (not loaded here: tried again; no such particle: not)
      if (!/unloaded|not loaded|LocationOutOfWorld/i.test(String(error))) refusedParticles.set(object.id, object.p);
    }
    emitted.set(object.id, owed);
  }
}), 1);

// ---- Lights ------------------------------------------------------------------------------------
// A light object (type "light", pos, level 0-15) is an invisible light block in its block. Where
// each one was put is kept in the world, so the block can be taken back when the light moves or
// goes, even after a restart. Only air or a light block is ever replaced.
const LIGHTS_KEY = "psr:lights";
let lightBlocks = null; // object id -> [dim, x, y, z]
function placedLights() {
  if (lightBlocks) return lightBlocks;
  try {
    lightBlocks = JSON.parse(String(world.getDynamicProperty(LIGHTS_KEY) ?? "{}")) ?? {};
  } catch {
    lightBlocks = {};
  }
  return lightBlocks;
}
const saveLights = () => world.setDynamicProperty(LIGHTS_KEY, JSON.stringify(placedLights()));
const isLightBlock = (block) => !!block && block.typeId.startsWith("minecraft:light_block");
function clearLight(id) {
  const at = placedLights()[id];
  if (!at) return true;
  try {
    const block = world.getDimension(at[0]).getBlock({ x: at[1], y: at[2], z: at[3] });
    if (!block) return false; // not loaded: tried again later
    if (isLightBlock(block)) block.setType("minecraft:air");
  } catch {
    return false;
  }
  delete placedLights()[id];
  saveLights();
  return true;
}
// Puts a light's block in place; false if its place isn't loaded yet.
function syncLight(object) {
  if (!inLoc(object)) return clearLight(object.id);
  const p = object.pos ?? [0, 0, 0];
  const dim = object.dim ?? "minecraft:overworld";
  const at = [dim, Math.floor(num(p[0])), Math.floor(num(p[1])), Math.floor(num(p[2]))];
  const level = Math.max(0, Math.min(15, Math.round(num(object.level ?? 15))));
  const was = placedLights()[object.id];
  if (was && was.join() !== at.join() && !clearLight(object.id)) return false;
  try {
    const block = world.getDimension(dim).getBlock({ x: at[1], y: at[2], z: at[3] });
    if (!block) return false;
    if (block.typeId === "minecraft:air" || isLightBlock(block)) {
      if (block.typeId !== `minecraft:light_block_${level}`) block.setType(`minecraft:light_block_${level}`);
      placedLights()[object.id] = at;
      saveLights();
    }
    return true;
  } catch {
    return false;
  }
}

// ---- Cameras shown in the world -----------------------------------------------------------------
// `psr:cameramarkers {"on", "proxy", "look", "lift"}`: a tripod camera (a proxy model the editor
// made) stands at each scene camera, facing its way, its lens `lift` blocks up; kept in the world.
const MARKERS_KEY = "psr:cameramarkers";
let cameraMarkers = null;
function markerSettings() {
  if (cameraMarkers) return cameraMarkers;
  try {
    cameraMarkers = JSON.parse(String(world.getDynamicProperty(MARKERS_KEY) ?? "{}")) ?? {};
  } catch {
    cameraMarkers = {};
  }
  return cameraMarkers;
}
const markerId = (camera) => `${camera.id}_marker`;
function markerOf(camera) {
  const m = markerSettings();
  const p = camera.pos ?? [0, 0, 0];
  return {
    id: markerId(camera),
    type: "entity",
    label: camera.name,
    proxy: m.proxy,
    proxyLook: m.look ?? 0,
    proxyBones: [],
    loc: camera.loc,
    hidden: camera.hidden,
    dim: camera.dim ?? "minecraft:overworld",
    pos: [num(p[0]), num(p[1]) - num(m.lift ?? 1.5), num(p[2])],
    rot: [0, num(camera.rot?.[1])],
  };
}
// A humanoid mob's equipment: a mannequin with a clear skin (only the items show) where the mob
// is, turned as it is, its bones as the mob's (object.gear: for each player bone, the mob's bone
// "b" and its resting turn "r", from the editor).
const gearId = (object) => `${object.id}_gear`;
const wantsGear = (object) =>
  object.type === "entity" && object.gear && typeof object.gear === "object" && object.equipment && Object.values(object.equipment).some((v) => v);
function gearOf(object) {
  const bones = {}, offsets = {};
  for (const [bone, g] of Object.entries(object.gear ?? {})) {
    const pose = object.bones?.[g?.b] ?? [0, 0, 0];
    const rest = Array.isArray(g?.r) ? g.r : [0, 0, 0];
    bones[bone] = [0, 1, 2].map((k) => num(rest[k]) + num(pose[k]));
    if (object.offsets?.[g?.b]) offsets[bone] = object.offsets[g.b];
  }
  return {
    id: gearId(object),
    type: "player",
    clear: true,
    loc: object.loc,
    hidden: object.hidden,
    dim: object.dim ?? "minecraft:overworld",
    pos: object.pos,
    rot: object.rot,
    _next: object._next,
    bones,
    offsets,
    equipment: object.equipment,
  };
}
function syncGear(object) {
  if (wantsGear(object) && inLoc(object)) syncMannequin(gearOf(object));
  else removeMannequinEntity(gearId(object));
}

function syncMarkers() {
  const on = !!markerSettings().on && Number.isFinite(Number(markerSettings().proxy));
  for (const camera of currentScene().objects) {
    if (camera.type !== "camera") continue;
    if (on) syncMannequin(markerOf(camera));
    else removeMannequinEntity(markerId(camera));
  }
}

// Every few seconds: mannequins that could not be placed yet (unloaded), and ones whose object is
// gone (an undo, another editor), are put right.
const unsynced = new Set();
system.runInterval(timed("resync", () => {
  const scene = currentScene();
  keepSceneLoaded(scene.objects);
  for (const object of scene.objects) if (object.type === "light" && inLoc(object) && unsynced.has(object.id) && syncLight(object)) unsynced.delete(object.id);
  for (const id of Object.keys(placedLights())) if (!scene.objects.some((o) => o.id === id && o.type === "light" && inLoc(o))) clearLight(id);
  const wanted = new Set();
  if (markerSettings().on) {
    for (const camera of scene.objects) if (camera.type === "camera" && inLoc(camera)) wanted.add(markerId(camera));
    syncMarkers();
  }
  for (const object of scene.objects) {
    if (!entityTypeOf(object) || !inLoc(object)) continue;
    wanted.add(object.id);
    if (wantsGear(object)) wanted.add(gearId(object));
    if (unsynced.has(object.id) && syncMannequin(shown(object))) unsynced.delete(object.id);
  }
  for (const dimId of ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"]) {
    try {
      for (const e of sceneEntities(world.getDimension(dimId))) {
        const tag = e.getTags().find((t) => t.startsWith(ID_TAG));
        if (!tag || !wanted.has(tag.slice(ID_TAG.length))) e.remove();
      }
    } catch {
      // dimension not loaded
    }
  }
  // Objects whose mannequin is missing (e.g. after a world was copied without its entities).
  for (const object of scene.objects) {
    if (!entityTypeOf(object)) continue;
    if (!findMannequinEntity(world.getDimension(object.dim ?? "minecraft:overworld"), object.id, entityTypeOf(object))) unsynced.add(object.id);
  }
}), 60);

function afterChange(change) {
  const id = change.id ?? change.o?.id;
  const object = currentScene().objects.find((o) => o.id === id);
  // a keyed object being posed shows as posed; once keyed, as its keys give it
  if (change.t === "set" && change.p && "keys" in change.p) posing.delete(id);
  else if (change.t === "set" && change.p && ["pos", "rot", "bones", "fov"].some((f) => f in change.p)) posing.add(id);
  if (change.t === "remove" || !object) {
    unsynced.delete(id);
    posing.delete(id);
    removeMannequinEntity(id);
    if (!clearLight(id)) unsynced.add(id);
  } else if (object.type === "light") {
    if (!syncLight(object)) {
      unsynced.add(id);
      keepSceneLoaded(currentScene().objects);
    }
  } else if (entityTypeOf(object) && !syncMannequin(shown(object))) {
    unsynced.add(id);
    keepSceneLoaded(currentScene().objects); // load its place now rather than at the next check
  }
  // a camera's marker with it
  if (object?.type === "camera" && markerSettings().on) syncMannequin(markerOf(object));
  if (change.t === "remove") removeMannequinEntity(`${id}_marker`), removeMannequinEntity(`${id}_gear`);
  // another location made active (or one deleted, or a thing moved to another): what's in the world changes
  if ((object?.type === "location" && change.t === "set" && change.p && "active" in change.p) || (change.t === "remove" && !object)) showLocation();
  else if (object && change.t === "set" && change.p && "loc" in change.p) showLocation();
  // its riders with it
  if (change.t !== "remove" && object?.type === "entity")
    for (const rider of currentScene().objects) if (rider.ride?.on === id && !syncMannequin(shown(rider))) unsynced.add(rider.id);
}

// The active location's things put in the world, the others' taken out.
function showLocation() {
  keepSceneLoaded(currentScene().objects);
  for (const object of currentScene().objects) {
    if (entityTypeOf(object)) {
      if (!syncMannequin(shown(object))) unsynced.add(object.id);
    } else if (object.type === "light" && !syncLight(object)) unsynced.add(object.id);
  }
  syncMarkers();
}

// ---- Questions from the editor ----------------------------------------------------------------

function firstPlayer(source) {
  if (source?.typeId === "minecraft:player") return source;
  return world.getAllPlayers()[0];
}

const round = (n, digits = 3) => Number(n.toFixed(digits));

// This world's own id (made up once, kept in it): the editor keeps things for each world by it.
function worldId() {
  let id = world.getDynamicProperty("psr:worldId");
  if (typeof id !== "string" || !id) {
    id = Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
    world.setDynamicProperty("psr:worldId", id);
  }
  return id;
}

// Messages for the editor (it shows them in its corner: chat is hidden while it's open), also
// said in chat. Each has a number that only grows (the editor shows each once).
const notices = [];
let lastNotice = 0;
function tell(text, ok = true) {
  lastNotice = Math.max(lastNotice + 1, Date.now());
  notices.push({ seq: lastNotice, ok, text: String(text) });
  while (notices.length > 6) notices.shift();
  world.sendMessage(`${ok ? "§b" : "§e"}[Pose Studio Replay]§r ${text}`);
}

function stateItems(player) {
  const items = [`V|${PROTOCOL}|${currentScene().rev}`, `W|${worldId()}`];
  try {
    let weather = "";
    try {
      weather = String(world.getDimension("minecraft:overworld").getWeather()).toLowerCase();
    } catch {
      // (an older game)
    }
    items.push(`T|${world.getTimeOfDay()}|${weather}`);
  } catch {
    // (not readable yet)
  }
  // the last few messages (older ones than 30 seconds are left out)
  for (const n of notices) if (Date.now() - n.seq < 30000) items.push(`N|${n.seq}|${n.ok ? 1 : 0}|${escapeItem(n.text).slice(0, 70)}`);
  if (player) {
    const head = player.getHeadLocation();
    const rotation = player.getRotation();
    items.push(`P|${round(head.x)}|${round(head.y)}|${round(head.z)}|${round(rotation.y, 2)}|${round(rotation.x, 2)}|${player.dimension.id}`);
  }
  return items;
}

function ask(message, source) {
  const request = JSON.parse(message || "{}");
  const op = request.op;
  try {
    switch (request.q) {
      case "state":
        return setAnswer(op, stateItems(firstPlayer(source)));
      case "scene":
        return setAnswer(op, [`V|${PROTOCOL}|${currentScene().rev}`, ...textItems(JSON.stringify(currentScene().objects))]);
      case "mannequins":
        return setAnswer(op, mannequinItems());
      case "terrain":
        return setAnswer(op, savedTerrainItems(request.loc ?? activeLoc()));
      case "scan":
        return startScan(firstPlayer(source), op, request);
      case "exportblocks":
        return startBlockExport(op, request);
      case "putblocks":
        return startBlockImport(op, request);
      case "moveblocks":
        return startBlockMove(op, request);
      case "backdrop":
        return setBackdrop(op, request);
      case "heights":
        return setAnswer(op, freeHeights(request));
      case "lookblock": {
        // the block the player looks at (up to 64 away)
        const player = firstPlayer(source);
        const hit = player?.getBlockFromViewDirection({ maxDistance: 64, includeLiquidBlocks: false });
        if (!hit) return setError(op, "not looking at a block (within 64 blocks)");
        const l = hit.block.location;
        return setAnswer(op, [`R|${l.x}|${l.y}|${l.z}`]);
      }
      default:
        return setError(op, `unknown question ${request.q}`);
    }
  } catch (error) {
    setError(op, error);
  }
}

system.afterEvents.scriptEventReceive.subscribe((event) => timed(event.id, onScriptEvent)(event));
function onScriptEvent({ id, message, sourceEntity }) {
  if (!id.startsWith("psr:")) return;
  try {
    switch (id) {
      case "psr:hello": {
        // (the world's folder, from the mod: a copy of a world has its id, so one that's moved to
        // another folder takes an id of its own; the editor keeps things for each world by it)
        const folder = String(JSON.parse(message || "{}").folder ?? "");
        const was = world.getDynamicProperty("psr:worldFolder");
        if (folder && was !== folder) {
          if (typeof was === "string" && was) world.setDynamicProperty("psr:worldId", undefined);
          world.setDynamicProperty("psr:worldFolder", folder);
        }
        tell(`linked to the editor`, true);
        break;
      }
      case "psr:ask":
        ask(message, sourceEntity);
        break;
      case "psr:terrainclear": {
        const request = JSON.parse(message || "{}");
        if (request.all) {
          // every location's saved terrain (what the world keeps; the mod's own copy stays)
          let removed = 0;
          for (const id of world.getDynamicPropertyIds()) {
            if (id !== TERRAIN_KEY && !id.startsWith(TERRAIN_KEY + ".")) continue;
            world.setDynamicProperty(id, undefined);
            ++removed;
          }
          world.sendMessage(`Pose Studio Replay: removed ${removed} saved terrain values (${world.getDynamicPropertyTotalByteCount()} bytes left)`);
        } else clearSavedTerrain(request.loc ?? activeLoc());
        break;
      }
      case "psr:hide": {
        // Hides the player while the view is a scene camera, so they are not in the shot.
        const player = firstPlayer(sourceEntity);
        if (!player) break;
        if (JSON.parse(message || "{}").on) player.addEffect("invisibility", 20000000, { amplifier: 0, showParticles: false });
        // (only the editor's own, far longer than any potion's: a potion's is the player's)
        else if ((player.getEffect("invisibility")?.duration ?? 0) > 1000000) player.removeEffect("invisibility");
        break;
      }
      case "psr:page": {
        const request = JSON.parse(message || "{}");
        publishPages(cleanOp(request.op), Math.floor(Number(request.n) || 0), Number(request.k) || 1);
        break;
      }
      case "psr:store": {
        // Text the editor sends in pieces to be used later (blocks to place): "<key> <i> <n> <data>".
        const [key, i, n] = message.split(" ", 3);
        const data = message.slice(key.length + i.length + n.length + 3).replace(/!/g, " "); // (spaces travel as "!")
        const pieces = stored.get(key) ?? [];
        pieces[Math.floor(Number(i) || 0)] = data;
        pieces.expected = Math.floor(Number(n) || 0);
        stored.set(key, pieces);
        break;
      }
      case "psr:part": {
        // A long change in pieces (long commands take the world down): put back together, then applied.
        const part = JSON.parse(message || "{}");
        const key = String(part.k);
        const pieces = parts.get(key) ?? [];
        pieces[Math.floor(Number(part.i) || 0)] = String(part.d ?? "");
        parts.set(key, pieces);
        const count = Math.floor(Number(part.n) || 0);
        if (pieces.filter((p) => p !== undefined).length < count) break;
        parts.delete(key);
        applyChangeMessage(pieces.join(""));
        break;
      }
      case "psr:change": {
        applyChangeMessage(message);
        break;
      }
      case "psr:blocks": {
        const request = JSON.parse(message || "{}");
        if (request.op === "undo" || request.op === "redo") undoBlocks(request.op === "redo");
        break;
      }
      case "psr:backdrop": {
        endBackdrop();
        break;
      }
      case "psr:shothide": {
        setShotHide(JSON.parse(message || "{}"));
        break;
      }
      case "psr:far": {
        setFar(JSON.parse(message || "{}"));
        break;
      }
      case "psr:eye": {
        const eye = JSON.parse(message || "{}");
        freeCamera = Number.isFinite(Number(eye.x)) ? { dim: eye.dim ?? "minecraft:overworld", x: num(eye.x), y: num(eye.y), z: num(eye.z), yaw: num(eye.yaw), pitch: num(eye.pitch) } : null;
        turnFogVolumes();
        break;
      }
      case "psr:outline": {
        const request = JSON.parse(message || "{}");
        outline = { boxes: Array.isArray(request.boxes) ? request.boxes.slice(0, 9) : [], until: Date.now() + 1500, dim: request.dim ?? "minecraft:overworld" };
        break;
      }
      case "psr:goto": {
        const player = firstPlayer(sourceEntity);
        if (player) goTo(player, JSON.parse(message || "{}"));
        break;
      }
      case "psr:clearmobs": {
        const player = firstPlayer(sourceEntity);
        if (player) clearMobs(player, JSON.parse(message || "{}"));
        break;
      }
      case "psr:goback": {
        const player = firstPlayer(sourceEntity);
        if (player) goBack(player);
        break;
      }
      case "psr:cameramarkers": {
        cameraMarkers = JSON.parse(message || "{}");
        world.setDynamicProperty(MARKERS_KEY, JSON.stringify(cameraMarkers));
        syncMarkers();
        break;
      }
      case "psr:view": {
        viewState = { c: "", cuts: true, f: false, ...JSON.parse(message || "{}") };
        driven.cam = "";
        driven.fov = -1;
        break;
      }
      case "psr:time": {
        // the editor's playhead: {"t": seconds, "p": playing, "l": length, "o": loop}
        const time = JSON.parse(message || "{}");
        if (time.s) {
          // (while playing, the editor's clock: kept with it, so the game and the Working view match;
          // eased into a little a tick, never put back, which would show a tick twice: "playing")
          if (anim.playing) editorClock = { t: num(time.t), at: system.currentTick };
          break;
        }
        editorClock = null;
        exporting = !!time.x;
        exportTick = -1;
        anim.length = Math.max(0.05, num(time.l) || 10);
        anim.t = Math.max(0, Math.min(anim.length, num(time.t)));
        anim.playing = !!time.p;
        anim.loop = !!time.o;
        driven.time = -1;
        driven.weather = "";
        driven.cam = "";
        driven.fov = -1;
        posing.clear();
        showAnimated();
        break;
      }
    }
  } catch (error) {
    console.warn(`[Pose Studio Replay] ${id}: ${error}`);
    tell(`${id} failed: ${String(error).slice(0, 160)}`, false);
  }
}

const parts = new Map(); // key -> the pieces of a long change received so far
const stored = new Map(); // key -> the pieces of stored text (psr:store) received so far

// ---- Moving blocks --------------------------------------------------------------------------------
// `psr:blocks {"op": "move", "dim", "a": [x, y, z], "b": [x, y, z], "by": [dx, dy, dz], "turn": 0-3,
// "copy", "skipAir"}`: the blocks between corners a and b moved (or copied) so the box's lowest
// corner lands `by` from where it is, turned a quarter `turn` times clockwise (seen from above);
// their old place left as air unless copied. Done with the game's structures, so what's in chests,
// on signs and the like goes along, and turned blocks (stairs, doors) face the right way.
// `{"op": "undo"}` / `{"op": "redo"}`: the last ten moves taken back and done again, exactly.
const TILE = 64; // (a structure is at most 64 x 384 x 64)
const TILE_HEIGHT = 384;
const MAX_MOVE_BLOCKS = 1048576;
let structureCount = 0;
const ROTATIONS = [StructureRotation.None, StructureRotation.Rotate90, StructureRotation.Rotate180, StructureRotation.Rotate270];

// The box (lo, hi) in tiles a structure can hold.
function tilesOf(lo, hi) {
  const tiles = [];
  for (let x = lo[0]; x <= hi[0]; x += TILE)
    for (let y = lo[1]; y <= hi[1]; y += TILE_HEIGHT)
      for (let z = lo[2]; z <= hi[2]; z += TILE)
        tiles.push({ from: [x, y, z], to: [Math.min(hi[0], x + TILE - 1), Math.min(hi[1], y + TILE_HEIGHT - 1), Math.min(hi[2], z + TILE - 1)] });
  return tiles;
}
const vec = (a) => ({ x: a[0], y: a[1], z: a[2] });
// The blocks in a box, kept in memory: [{ from, to, structure }].
function capture(dimension, lo, hi) {
  return tilesOf(lo, hi).map((tile) => ({
    ...tile,
    structure: world.structureManager.createFromWorld(`psr:blocks_${++structureCount}`, dimension, vec(tile.from), vec(tile.to), {
      includeEntities: false,
      includeBlocks: true,
      saveMode: StructureSaveMode.Memory,
    }),
  }));
}
function forget(captured) {
  for (const tile of captured) {
    try {
      world.structureManager.delete(tile.structure);
    } catch {
      // (gone)
    }
  }
}
// A box's blocks set to air, a part at a time (the game fills at most 32768 blocks at once).
function clearBox(dimension, lo, hi) {
  for (let x = lo[0]; x <= hi[0]; x += 32)
    for (let y = lo[1]; y <= hi[1]; y += 32)
      for (let z = lo[2]; z <= hi[2]; z += 32)
        dimension.fillBlocks(new BlockVolume(vec([x, y, z]), vec([Math.min(hi[0], x + 31), Math.min(hi[1], y + 31), Math.min(hi[2], z + 31)])), "minecraft:air");
}
// Block moves, kept in the world so undo survives leaving it: each move's regions as they were and
// as they became, saved as structures (psr:mv_*), listed in a dynamic property; the last ten.
const MOVES_KEY = "psr:blockmoves";
let moveHistory;
function history() {
  if (!moveHistory) {
    try {
      const saved = JSON.parse(String(world.getDynamicProperty(MOVES_KEY) ?? "{}"));
      moveHistory = { done: Array.isArray(saved.done) ? saved.done : [], undone: Array.isArray(saved.undone) ? saved.undone : [] };
    } catch {
      moveHistory = { done: [], undone: [] };
    }
  }
  return moveHistory;
}
const saveHistory = () => world.setDynamicProperty(MOVES_KEY, JSON.stringify(moveHistory));
let savedCount = 0;
// A box's blocks saved in the world: [{ from, to, name }].
function save(dimension, lo, hi) {
  const stamp = Date.now().toString(36);
  return tilesOf(lo, hi).map((tile) => {
    const name = `psr:mv_${stamp}_${++savedCount}`;
    world.structureManager.createFromWorld(name, dimension, vec(tile.from), vec(tile.to), {
      includeEntities: false,
      includeBlocks: true,
      saveMode: StructureSaveMode.World,
    });
    return { from: tile.from, to: tile.to, name };
  });
}
function restore(dimension, saved) {
  for (const tile of saved) {
    const structure = world.structureManager.get(tile.name);
    if (structure) world.structureManager.place(structure, dimension, vec(tile.from), { includeEntities: false });
  }
}
function drop(saved) {
  for (const tile of saved ?? []) {
    try {
      world.structureManager.delete(tile.name);
    } catch {
      // (gone)
    }
  }
}

// `moveblocks`: the box a..b moved (or copied) by `by`, turned `turn` quarter turns, `copies` times
// (each a further `by` on), once its area has loaded; all of it or none (put back if anything fails).
function startBlockMove(op, request) {
  const dimension = world.getDimension(request.dim ?? "minecraft:overworld");
  const a = request.a ?? [0, 0, 0];
  const b = request.b ?? [0, 0, 0];
  const lo = [0, 1, 2].map((i) => Math.min(num(a[i]), num(b[i])));
  const hi = [0, 1, 2].map((i) => Math.max(num(a[i]), num(b[i])));
  const by = [0, 1, 2].map((i) => Math.round(num(request.by?.[i])));
  const turn = ((Math.round(num(request.turn)) % 4) + 4) % 4;
  const copies = Math.max(1, Math.min(8, Math.round(num(request.copies ?? 1))));
  const size = [0, 1, 2].map((i) => hi[i] - lo[i] + 1);
  if (size[0] * size[1] * size[2] * copies > MAX_MOVE_BLOCKS) return setError(op, `too many blocks (${MAX_MOVE_BLOCKS} at most)`);
  if (!by.some((v) => v !== 0) && !turn && !request.copy) return setError(op, "nothing to do: it would land where it is");
  const turned = turn % 2 ? [size[2], size[1], size[0]] : size;
  const targets = [];
  for (let k = 1; k <= copies; k++) {
    const to = [lo[0] + by[0] * k, lo[1] + by[1] * k, lo[2] + by[2] * k];
    targets.push({ to, toHi: [to[0] + turned[0] - 1, to[1] + turned[1] - 1, to[2] + turned[2] - 1] });
  }
  const allLo = [0, 1, 2].map((i) => Math.min(lo[i], ...targets.map((t) => t.to[i])));
  const allHi = [0, 1, 2].map((i) => Math.max(hi[i], ...targets.map((t) => t.toHi[i])));
  const answer = beginAnswer(op);
  publishPages(answer.op, 0);
  withAreaLoaded(dimension, allLo, allHi, function* () {
    let before = [];
    let content = [];
    let placed = false;
    try {
      // as it was (to undo, or to put back if this fails)
      before = save(dimension, lo, hi);
      for (const t of targets) before.push(...save(dimension, t.to, t.toHi));
      answer.progress = 0.2;
      yield;
      content = capture(dimension, lo, hi);
      if (request.skipAir)
        for (const tile of content) {
          for (let x = 0; x <= tile.to[0] - tile.from[0]; x++)
            for (let y = 0; y <= tile.to[1] - tile.from[1]; y++)
              for (let z = 0; z <= tile.to[2] - tile.from[2]; z++)
                if (tile.structure.getBlockPermutation({ x, y, z })?.type.id === "minecraft:air") tile.structure.setBlockPermutation({ x, y, z }, undefined);
          yield;
        }
      answer.progress = 0.4;
      placed = true;
      if (!request.copy) clearBox(dimension, lo, hi);
      let step = 0;
      for (const t of targets) {
        for (const tile of content) {
          const tx = tile.from[0] - lo[0], tz = tile.from[2] - lo[2];
          const sx = tile.to[0] - tile.from[0] + 1, sz = tile.to[2] - tile.from[2] + 1;
          const [rx, rz] = [
            [tx, tz],
            [size[2] - tz - sz, tx],
            [size[0] - tx - sx, size[2] - tz - sz],
            [tz, size[0] - tx - sx],
          ][turn];
          world.structureManager.place(tile.structure, dimension, vec([t.to[0] + rx, t.to[1] + (tile.from[1] - lo[1]), t.to[2] + rz]), {
            rotation: ROTATIONS[turn],
            includeEntities: false,
          });
          answer.progress = 0.4 + 0.4 * (++step / (targets.length * content.length));
          yield;
        }
      }
      const after = save(dimension, lo, hi);
      for (const t of targets) after.push(...save(dimension, t.to, t.toHi));
      const h = history();
      h.done.push({ dim: dimension.id, before, after });
      while (h.done.length > 10) {
        const old = h.done.shift();
        drop(old.before), drop(old.after);
      }
      for (const old of h.undone.splice(0)) drop(old.before), drop(old.after);
      saveHistory();
      before = null; // (kept: it's the undo now)
      const count = size[0] * size[1] * size[2];
      tell(`${count} blocks ${request.copy ? "copied" : "moved"}${copies > 1 ? ` (${copies} copies)` : ""}${turn ? `, turned ${turn * 90}°` : ""}`, true);
      finishAnswer(answer, ["R|moved"]);
    } catch (error) {
      // all or nothing: what was there goes back
      if (placed && before?.length) {
        try {
          restore(dimension, before);
        } catch {
          // (as much as could be)
        }
      }
      tell(`blocks not moved${placed ? " (put back as they were)" : ""}: ${String(error?.message ?? error).slice(0, 120)}`, false);
      failAnswer(answer, error);
    } finally {
      forget(content);
      if (before) drop(before);
    }
  });
}
function undoBlocks(redo) {
  const h = history();
  const move = (redo ? h.undone : h.done).pop();
  if (!move) return tell(`nothing to ${redo ? "redo" : "undo"}`, false);
  try {
    restore(world.getDimension(move.dim), redo ? move.after : move.before);
    (redo ? h.done : h.undone).push(move);
    saveHistory();
    tell(`block move ${redo ? "done again" : "undone"}`, true);
  } catch (error) {
    (redo ? h.undone : h.done).push(move);
    tell(`could not ${redo ? "redo" : "undo"} (is it loaded?): ${String(error?.message ?? error).slice(0, 120)}`, false);
  }
}

// For the editor's layered shots: the figures lifted out of sight, or no particles (no new ones,
// still ones taken away). `psr:shothide {"figures", "particles"}`; {} shows all again. Undone
// after a minute anyway. (liftBy: how far up the figures are meanwhile.)
let liftBy = 0;
let shotHide = { figures: false, particles: false };
let shotHideAt = 0;
function setShotHide(request) {
  shotHide = { figures: !!request.figures, particles: !!request.particles };
  shotHideAt = Date.now();
  liftBy = shotHide.figures ? 600 : 0;
  resyncFigures();
}
function resyncFigures() {
  for (const object of currentScene().objects) if (entityTypeOf(object) && inLoc(object)) syncMannequin(shown(object));
}
system.runInterval(() => {
  if ((shotHide.figures || shotHide.particles) && Date.now() - shotHideAt > 60000) setShotHide({});
}, 20);

// Figures only (as Pose Studio's entity shots): for a moment, the blocks in a box round the scene
// and the camera are saved and cleared, and a box of one flat, unlit colour (c: 0 magenta, 1 green)
// goes just inside its walls, so only the scene's mannequins and mobs are left in front of it. The
// editor takes its two shots, then `psr:backdrop {"off": true}` puts every block back exactly as it
// was. Nothing moves; players in the box are held where they are. The saved blocks are listed in the
// world until they're back, so a world closed mid-shot gets them back when it opens again.
// `backdrop` (asked): {"dim", "lo", "hi", "c", "clear"}.
const BACKDROP_TYPE = "psr:backdrop";
const BACKDROP_TAG = "psr_backdrop";
const CLEARED_KEY = "psr:cleared";
const SHOT_AREA = "psr_shot";
let backdropShot = false; // blocks are out for a shot right now
let heldPlayers = []; // [{ player, at, rotation }] while the box is cleared
let holdRun;

function holdPlayers() {
  for (const held of heldPlayers) {
    try {
      const l = held.player.location;
      if (Math.hypot(l.x - held.at.x, l.y - held.at.y, l.z - held.at.z) > 0.01) held.player.teleport(held.at, { rotation: held.rotation, keepVelocity: false });
    } catch {
      // left the game
    }
  }
}
function removeBackdropBoxes() {
  for (const dimension of ["overworld", "nether", "the_end"]) {
    try {
      for (const e of world.getDimension(dimension).getEntities({ tags: [BACKDROP_TAG] })) e.remove();
    } catch {
      // dimension not loaded
    }
  }
}
function restoreCleared() {
  heldPlayers = [];
  backdropShot = false;
  if (holdRun !== undefined) system.clearRun(holdRun);
  holdRun = undefined;
  const raw = world.getDynamicProperty(CLEARED_KEY);
  if (typeof raw !== "string") return;
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    world.setDynamicProperty(CLEARED_KEY, undefined);
    return;
  }
  const dim = world.getDimension(record.dim);
  const left = [];
  for (const piece of record.pieces || []) {
    try {
      world.structureManager.place(piece.id, dim, piece.at, { includeEntities: false });
      world.structureManager.delete(piece.id);
    } catch (e) {
      console.warn(`[Pose Studio Replay] couldn't put back blocks at ${JSON.stringify(piece.at)} yet: ${e}`);
      left.push(piece);
    }
  }
  if (record.drops !== undefined) {
    try {
      world.gameRules.doTileDrops = record.drops;
    } catch {
      // older versions
    }
  }
  world.setDynamicProperty(CLEARED_KEY, left.length ? JSON.stringify(Object.assign(record, { pieces: left })) : undefined);
}
function clearShotBox(dim, min, max) {
  restoreCleared(); // anything still out from an earlier shot goes back first
  const record = { dim: dim.id, pieces: [] };
  const stamp = Date.now().toString(36);
  // saved first, all of it, then cleared; if any of it can't be saved (not loaded yet), nothing is cleared
  try {
    for (let x = min.x; x < max.x; x += 32)
      for (let y = min.y; y < max.y; y += 32)
        for (let z = min.z; z < max.z; z += 32) {
          const from = { x, y, z };
          const to = { x: Math.min(max.x, x + 32) - 1, y: Math.min(max.y, y + 32) - 1, z: Math.min(max.z, z + 32) - 1 };
          const id = `psr:cleared_${stamp}_${record.pieces.length}`;
          world.structureManager.createFromWorld(id, dim, from, to, { includeBlocks: true, includeEntities: false, saveMode: StructureSaveMode.World });
          record.pieces.push({ id, at: from, to });
        }
  } catch (e) {
    for (const piece of record.pieces) {
      try {
        world.structureManager.delete(piece.id);
      } catch {
        // already gone
      }
    }
    throw e;
  }
  try {
    record.drops = world.gameRules.doTileDrops;
    world.gameRules.doTileDrops = false; // a torch losing its wall drops nothing
  } catch {
    // older versions
  }
  world.setDynamicProperty(CLEARED_KEY, JSON.stringify(record));
  backdropShot = true;
  for (const piece of record.pieces) dim.fillBlocks(new BlockVolume(piece.at, piece.to), "minecraft:air");
  // players in the box would fall: held where they are until the blocks are back
  heldPlayers = world
    .getAllPlayers()
    .filter((p) => p.dimension.id === dim.id)
    .filter((p) => ["x", "y", "z"].every((k) => p.location[k] >= min[k] - 2 && p.location[k] <= max[k] + 2))
    .map((p) => ({ player: p, at: Object.assign({}, p.location), rotation: p.getRotation() }));
  if (heldPlayers.length) holdRun = system.runInterval(holdPlayers, 1);
  // water (and lava) from round the box flows back in: cleared again every tick while it's out
  const liquids = { includeTypes: ["minecraft:water", "minecraft:flowing_water", "minecraft:lava", "minecraft:flowing_lava"] };
  const drain = system.runInterval(() => {
    if (!backdropShot) return system.clearRun(drain);
    for (const piece of record.pieces) {
      try {
        dim.fillBlocks(new BlockVolume(piece.at, piece.to), "minecraft:air", { blockFilter: liquids });
      } catch {
        // (not loaded)
      }
    }
  }, 1);
}
function removeShotArea() {
  for (const dimension of ["overworld", "nether", "the_end"]) {
    try {
      world.getDimension(dimension).runCommand(`tickingarea remove ${SHOT_AREA}`);
    } catch {
      // none there
    }
  }
}
function endBackdrop() {
  removeBackdropBoxes();
  restoreCleared();
  removeShotArea();
}
// Ready once the blocks are out and the box is up, retried for up to 15 seconds while the chunks load.
function setBackdrop(op, request) {
  const dim = world.getDimension(request.dim ?? "minecraft:overworld");
  const lo = (request.lo ?? []).map((v) => Math.floor(num(v)));
  const hi = (request.hi ?? []).map((v) => Math.ceil(num(v)));
  if (lo.length < 3 || hi.length < 3 || [0, 1, 2].some((i) => hi[i] - lo[i] < 2 || hi[i] - lo[i] > 128)) return setError(op, "the box doesn't fit");
  const min = { x: lo[0], y: lo[1], z: lo[2] };
  const max = { x: hi[0], y: hi[1], z: hi[2] };
  // the walls: just inside the cleared blocks, so the blocks beyond are hidden without flicker
  const place = () => {
    const mid = { x: (min.x + max.x) / 2, y: (min.y + max.y) / 2, z: (min.z + max.z) / 2 };
    let box = dim.getEntities({ tags: [BACKDROP_TAG] })[0];
    if (!box) {
      box = dim.spawnEntity(BACKDROP_TYPE, mid);
      box.addTag(BACKDROP_TAG);
    } else {
      box.teleport(mid, { dimension: dim });
    }
    box.setProperty("psr:hx", Math.round(((max.x - min.x) / 2 - 0.05) * 100));
    box.setProperty("psr:hy", Math.round(((max.y - min.y) / 2 - 0.05) * 100));
    box.setProperty("psr:hz", Math.round(((max.z - min.z) / 2 - 0.05) * 100));
    box.setProperty("psr:c", request.c ? 1 : 0);
  };
  const clearing = request.clear && world.getDynamicProperty(CLEARED_KEY) === undefined;
  if (clearing) {
    try {
      dim.runCommand(`tickingarea add ${min.x} ${min.y} ${min.z} ${max.x - 1} ${max.y - 1} ${max.z - 1} ${SHOT_AREA} true`);
    } catch {
      // there already, or the world has its 10; the chunks may be loaded anyway
    }
  }
  const answer = beginAnswer(op);
  publishPages(answer.op, 0);
  let tries = 0;
  const attempt = () => {
    try {
      if (clearing) clearShotBox(dim, min, max);
      place();
      finishAnswer(answer, ["R|ready"]);
      return true;
    } catch (e) {
      if (/unloaded|not loaded|LocationOutOfWorld|UnloadedChunk/i.test(String(e)) && ++tries < 60) return false;
      failAnswer(answer, e);
      return true;
    }
  };
  if (attempt()) return;
  const run = system.runInterval(() => {
    if (attempt()) system.clearRun(run);
  }, 5);
}
// (a backdrop left behind: the world closed mid-shot)
system.runTimeout(endBackdrop, 20);

// The editor's structure boxes shown in the game: their edges in particles, for a moment (the
// editor asks again while its Structures tool is open). `psr:outline {"dim", "boxes": [[lo, hi], ...]}`
let outline = { boxes: [], until: 0, dim: "minecraft:overworld" };
system.runInterval(timed("outline", () => {
  if (Date.now() > outline.until || !outline.boxes.length) return;
  let budget = 900;
  try {
    const dimension = world.getDimension(outline.dim);
    outline.boxes.forEach(([lo, hi], i) => {
      const particle = i === 0 ? "minecraft:villager_happy" : "minecraft:blue_flame_particle";
      const a = [num(lo[0]), num(lo[1]), num(lo[2])], b = [num(hi[0]) + 1, num(hi[1]) + 1, num(hi[2]) + 1];
      const corners = [];
      for (let c = 0; c < 8; c++) corners.push([c & 1 ? b[0] : a[0], c & 2 ? b[1] : a[1], c & 4 ? b[2] : a[2]]);
      const edges = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
      for (const [p, q] of edges) {
        const from = corners[p], to = corners[q];
        const length = Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
        const steps = Math.max(1, Math.min(64, Math.round(length * 2)));
        for (let k = 0; k <= steps && budget > 0; k++, budget--) {
          const t = k / steps;
          try {
            dimension.spawnParticle(particle, { x: from[0] + (to[0] - from[0]) * t, y: from[1] + (to[1] - from[1]) * t, z: from[2] + (to[2] - from[2]) * t });
          } catch {
            // (not loaded there)
          }
        }
      }
    });
  } catch {
    // (no such dimension)
  }
}), 10);

// ---- Going places -------------------------------------------------------------------------------
// `psr:goto {"at": [x, y, z], "rot": [pitch, yaw], "dim", "surface", "remember"}`: takes the player
// there; with "surface", onto the ground at x, z (high up first, then down once the ground there
// has loaded). "remember" keeps where they were before the first such trip, for `psr:goback`.
const BACK_KEY = "psr:back";
function goTo(player, request) {
  const at = request.at ?? [0, 0, 0];
  const dimension = world.getDimension(request.dim ?? player.dimension.id);
  const rotation = Array.isArray(request.rot) ? { x: num(request.rot[0]), y: num(request.rot[1]) } : undefined;
  if (request.remember && world.getDynamicProperty(BACK_KEY) === undefined) {
    const l = player.location;
    const r = player.getRotation();
    world.setDynamicProperty(BACK_KEY, JSON.stringify({ at: [l.x, l.y, l.z], rot: [r.x, r.y], dim: player.dimension.id }));
  }
  const x = num(at[0]);
  const z = num(at[2]);
  if (!request.surface) {
    player.teleport({ x, y: num(at[1]), z }, { dimension, rotation });
    return;
  }
  // high up, out of the way, until the ground below has loaded
  player.teleport({ x, y: Math.min(dimension.heightRange.max - 2, 200), z }, { dimension, rotation });
  let tries = 0;
  const wait = system.runInterval(() => {
    tries++;
    try {
      const top = dimension.getTopmostBlock({ x, z });
      if (top) {
        player.teleport({ x, y: top.location.y + 1, z }, { dimension, rotation });
        system.clearRun(wait);
        return;
      }
    } catch {
      // not loaded yet
    }
    if (tries > 100) system.clearRun(wait); // (five seconds: left up there)
  }, 1);
}
// `psr:clearmobs {"radius", "items", "spawning"}`: the mobs around the player gone (never players
// or the scene's own), dropped items and experience too if asked, and mob spawning on or off.
function clearMobs(player, request) {
  const radius = Math.max(4, Math.min(256, num(request.radius) || 64));
  let removed = 0;
  for (const entity of player.dimension.getEntities({ location: player.location, maxDistance: radius })) {
    if (entity.typeId === "minecraft:player" || entity.matches({ families: ["psr"] })) continue;
    const loose = entity.typeId === "minecraft:item" || entity.typeId === "minecraft:xp_orb";
    if (loose && !request.items) continue;
    try {
      entity.remove();
      removed++;
    } catch {
      // (already gone)
    }
  }
  if (typeof request.spawning === "boolean") player.dimension.runCommand(`gamerule domobspawning ${request.spawning}`);
  tell(`${removed} removed within ${radius} blocks${request.spawning === false ? "; mobs no longer spawn" : ""}`, true);
}
function goBack(player) {
  const back = world.getDynamicProperty(BACK_KEY);
  if (back === undefined) return;
  world.setDynamicProperty(BACK_KEY, undefined);
  goTo(player, JSON.parse(String(back)));
}

// A scene change from the editor: {"c": [changes]} (see applyChange).
function applyChangeMessage(message) {
  const parsed = JSON.parse(message || "{}");
  // (made in another world's scene: the editor still had that one. Not this world's)
  if (parsed.w && parsed.w !== worldId()) {
    console.warn(`[Pose Studio Replay] changes made for another world (${parsed.w}) left out`);
    return;
  }
  const changes = parsed.c ?? [];
  let changed = false;
  for (const change of changes) {
    if (applyChange(change)) {
      changed = true;
      afterChange(change);
    } else tell(`could not apply a change: ${JSON.stringify(change).slice(0, 120)}`, false);
  }
  if (changed) saveSceneSoon();
}

// A summary of what this world has, in the content log a little after it loads (finding what
// makes a world stutter): the scene by type, actions and emitters, the world's entities by type,
// and how much the pack keeps in the world.
system.runTimeout(() => {
  try {
    const objects = currentScene().objects;
    const byType = {};
    let actions = 0;
    const emitters = [];
    for (const o of objects) {
      byType[o.type ?? "?"] = (byType[o.type ?? "?"] ?? 0) + 1;
      if (Array.isArray(o.actions)) actions += o.actions.length;
      if (o.type === "particle") emitters.push(`${o.p} ${num(o.rate ?? 5)}/s${inLoc(o) ? "" : " (not shown)"}`);
    }
    console.warn(`[Pose Studio Replay] world summary: ${objects.length} scene objects ${JSON.stringify(byType)}, ${actions} actions, active location "${activeLoc() ?? ""}"`);
    if (emitters.length) console.warn(`[Pose Studio Replay] world summary: emitters ${emitters.join(", ")}`);
    for (const dimId of ["minecraft:overworld", "minecraft:nether", "minecraft:the_end"]) {
      try {
        const counts = {};
        const all = world.getDimension(dimId).getEntities();
        for (const e of all) counts[e.typeId] = (counts[e.typeId] ?? 0) + 1;
        const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([t, n]) => `${t} ${n}`);
        console.warn(`[Pose Studio Replay] world summary: ${dimId} has ${all.length} loaded entities: ${top.join(", ")}`);
      } catch {
        // (not loaded)
      }
    }
    // the gamerules (one set high, like randomTickSpeed, slows every tick)
    const rules = [];
    for (const key of new Set([...Object.keys(world.gameRules), ...Object.getOwnPropertyNames(Object.getPrototypeOf(world.gameRules))])) {
      try {
        const value = world.gameRules[key];
        if (key !== "constructor" && typeof value !== "function") rules.push(`${key}=${value}`);
      } catch {
        // (not readable)
      }
    }
    console.warn(`[Pose Studio Replay] world summary: gamerules ${rules.join(" ")}`);
    try {
      const areas = world.getDimension("minecraft:overworld").runCommand("tickingarea list all-dimensions");
      console.warn(`[Pose Studio Replay] world summary: ticking areas ${JSON.stringify(areas)}`);
    } catch (error) {
      console.warn(`[Pose Studio Replay] world summary: ticking areas: ${error}`);
    }
    const ids = world.getDynamicPropertyIds();
    console.warn(`[Pose Studio Replay] world summary: ${ids.length} saved values, ${world.getDynamicPropertyTotalByteCount()} bytes; kept areas ${keptAreas || "none"}`);
  } catch (error) {
    console.warn(`[Pose Studio Replay] world summary failed: ${error}`);
  }
}, 200);

// ---- Moving a scene to another world: an area's blocks -------------------------------------
// As text (the editor keeps it in a file and sends it back to place it in another world):
// lines joined by "~": "PSRB 1", "A x y z dx dy dz" (the lowest corner and the size), palette
// lines "P typeId states" (states "name=<n|b|s>value,..."), "R" lines of runs through the box
// (x fastest, then z, then y): "index" or "index*count" joined by ".", then extras: "W x y z"
// (waterlogged), "C x y z slot:typeId:amount:name,..." (a container's items), "S x y z front back"
// (a sign's text). Text in names and states is percent-encoded, so none of "~ .,:*" appear in it.
const pct = (text) => encodeURIComponent(String(text)).replace(/[!'()*~.]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const unpct = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};
function encodeStates(states) {
  return Object.entries(states)
    .map(([k, v]) => `${pct(k)}=${typeof v === "number" ? "n" + v : typeof v === "boolean" ? "b" + (v ? 1 : 0) : "s" + pct(v)}`)
    .join(",");
}
function decodeStates(text) {
  const states = {};
  if (!text) return states;
  for (const pair of text.split(",")) {
    const eq = pair.indexOf("=");
    if (eq < 0) continue;
    const kind = pair[eq + 1];
    const raw = pair.slice(eq + 2);
    states[unpct(pair.slice(0, eq))] = kind === "n" ? Number(raw) : kind === "b" ? raw === "1" : unpct(raw);
  }
  return states;
}
const HAS_ITEMS = /chest|barrel|shulker_box|hopper|dispenser|dropper|furnace|smoker|crafter|brewing_stand/;
const HAS_TEXT = /sign/;

// Chunk-aligned areas covering a box's columns (for the scan's ticking areas).
function areaBoxes(x0, z0, x1, z1) {
  const c0x = Math.floor(x0 / 16), c1x = Math.floor(x1 / 16), c0z = Math.floor(z0 / 16), c1z = Math.floor(z1 / 16);
  const split = (a, b) => {
    const n = Math.ceil((b - a + 1) / 10);
    const size = Math.ceil((b - a + 1) / n);
    const out = [];
    for (let c = a; c <= b; c += size) out.push([c, Math.min(b, c + size - 1)]);
    return out;
  };
  const boxes = [];
  for (const [ax, bx] of split(c0x, c1x)) for (const [az, bz] of split(c0z, c1z)) boxes.push({ x0: ax * 16, z0: az * 16, x1: bx * 16 + 15, z1: bz * 16 + 15 });
  return boxes.slice(0, SCAN_AREAS.length);
}

// Runs `run` once a box's area is loaded (kept loaded meanwhile; after 20 seconds, whatever has
// loaded is used).
function withAreaLoaded(dim, lo, hi, run) {
  const boxes = areaBoxes(lo[0], lo[2], hi[0], hi[2]);
  setScanAreas(dim, boxes);
  const y = Math.max(lo[1], Math.min(hi[1], 64));
  const loaded = (x, z) => {
    try {
      return dim.getBlock({ x, y, z }) !== undefined;
    } catch {
      return false;
    }
  };
  const ready = () => boxes.every((b) => loaded(b.x0, b.z0) && loaded(b.x1, b.z0) && loaded(b.x0, b.z1) && loaded(b.x1, b.z1));
  let tries = 0;
  const wait = system.runInterval(() => {
    if (!ready() && ++tries < 80) return;
    system.clearRun(wait);
    system.runJob(
      (function* () {
        try {
          yield* run();
        } finally {
          setScanAreas(dim, []);
        }
      })()
    );
  }, 5);
}

// The box asked for, kept to what one export can hold and the dimension's heights.
function blockBox(dim, request) {
  const lo = (request.lo ?? []).map((v) => Math.floor(Number(v) || 0));
  const hi = (request.hi ?? []).map((v) => Math.floor(Number(v) || 0));
  if (lo.length < 3 || hi.length < 3) throw new Error("no box given");
  const range = dim.heightRange;
  lo[1] = Math.max(lo[1], range.min);
  hi[1] = Math.min(hi[1], range.max - 1);
  for (let a = 0; a < 3; a++) {
    if (hi[a] < lo[a]) throw new Error("the box is empty");
    if (hi[a] - lo[a] + 1 > (a === 1 ? 384 : 256)) hi[a] = lo[a] + (a === 1 ? 384 : 256) - 1;
  }
  return { lo, hi, size: [hi[0] - lo[0] + 1, hi[1] - lo[1] + 1, hi[2] - lo[2] + 1] };
}

function startBlockExport(op, request) {
  const dim = world.getDimension(request.dim ?? "minecraft:overworld");
  const { lo, hi, size } = blockBox(dim, request);
  const answer = beginAnswer(op);
  publishPages(answer.op, 0);
  withAreaLoaded(dim, lo, hi, function* () {
    try {
      yield* exportJob(answer, dim, lo, size);
    } catch (error) {
      failAnswer(answer, error);
    }
  });
}

function* exportJob(answer, dim, lo, [dx, dy, dz]) {
  const palette = new Map(); // "typeId states" -> index
  const paletteLines = [];
  const indexOf = (typeId, states) => {
    const key = `${typeId} ${states}`;
    let index = palette.get(key);
    if (index === undefined) {
      index = palette.size;
      palette.set(key, index);
      paletteLines.push(`P ${typeId} ${states}`);
    }
    return index;
  };
  const air = indexOf("minecraft:air", "");
  const tokens = [];
  let last = -1;
  let count = 0;
  const flush = () => {
    if (count) tokens.push(count === 1 ? last.toString(36) : `${last.toString(36)}*${count.toString(36)}`);
  };
  const extras = [];
  const total = dx * dy * dz;
  let done = 0;
  for (let y = lo[1]; y < lo[1] + dy; y++) {
    for (let z = lo[2]; z < lo[2] + dz; z++) {
      for (let x = lo[0]; x < lo[0] + dx; x++) {
        let index = air;
        let block;
        try {
          block = dim.getBlock({ x, y, z });
        } catch {
          block = undefined;
        }
        if (block && !block.isAir) {
          const permutation = block.permutation;
          const typeId = permutation.type.id;
          index = indexOf(typeId, encodeStates(permutation.getAllStates()));
          try {
            if (block.isWaterlogged) extras.push(`W ${x} ${y} ${z}`);
          } catch {
            // (a block that can't be)
          }
          if (HAS_ITEMS.test(typeId)) {
            try {
              const container = block.getComponent("minecraft:inventory")?.container;
              const items = [];
              for (let slot = 0; container && slot < container.size; slot++) {
                const item = container.getItem(slot);
                if (item) items.push(`${slot}:${item.typeId}:${item.amount}:${pct(item.nameTag ?? "")}`);
              }
              if (items.length) extras.push(`C ${x} ${y} ${z} ${items.join(",")}`);
            } catch {
              // (no inventory to read)
            }
          } else if (HAS_TEXT.test(typeId)) {
            try {
              const sign = block.getComponent("minecraft:sign");
              const front = sign?.getText("Front") ?? "";
              const back = sign?.getText("Back") ?? "";
              if (front || back) extras.push(`S ${x} ${y} ${z} ${pct(front)} ${pct(back)}`);
            } catch {
              // (no text to read)
            }
          }
        }
        if (index === last) ++count;
        else {
          flush();
          last = index;
          count = 1;
        }
        if (++done % 256 === 0) {
          answer.progress = done / total;
          yield;
        }
      }
    }
  }
  flush();
  const lines = ["PSRB 1", `A ${lo[0]} ${lo[1]} ${lo[2]} ${dx} ${dy} ${dz}`, ...paletteLines];
  for (let i = 0; i < tokens.length; i += 1000) lines.push("R " + tokens.slice(i, i + 1000).join("."));
  lines.push(...extras);
  finishAnswer(answer, textItems(lines.join("~")));
}

// `heights {dim, pts: [[x, y, z]...]}`: for each feet position, the first free block up from it
// (nothing solid there or in the block above): "H|index|y". Up to 64 points, 24 blocks up.
function freeHeights(request) {
  const dim = world.getDimension(request.dim ?? "minecraft:overworld");
  // (solid: a short ray down inside the block hits it; grass, flowers and the like let it through)
  const solid = (x, y, z) => {
    try {
      return !!dim.getBlockFromRay({ x: x + 0.5, y: y + 0.98, z: z + 0.5 }, { x: 0, y: -1, z: 0 }, { maxDistance: 0.96, includeLiquidBlocks: false, includePassableBlocks: false });
    } catch {
      return false;
    }
  };
  const items = [];
  (Array.isArray(request.pts) ? request.pts : []).slice(0, 64).forEach((p, i) => {
    const x = Math.floor(Number(p[0]));
    const z = Math.floor(Number(p[2]));
    const feet = Number(p[1]);
    if (![x, z, feet].every(Number.isFinite)) return;
    let y = Math.floor(feet + 0.01);
    for (let k = 0; k < 24 && (solid(x, y, z) || solid(x, y + 1, z)); k++) y++;
    if (y > Math.floor(feet + 0.01)) items.push(`H|${i}|${y}`);
  });
  return items;
}

function startBlockImport(op, request) {
  const pieces = stored.get(String(request.k));
  if (!pieces || pieces.filter((p) => p !== undefined).length < pieces.expected) return setError(op, "the blocks did not all arrive");
  stored.delete(String(request.k));
  const lines = pieces.join("").split("~");
  const area = (lines.find((l) => l.startsWith("A ")) ?? "").split(" ").slice(1).map(Number);
  if (lines[0] !== "PSRB 1" || area.length < 6 || !area.every(Number.isFinite)) return setError(op, "these are not blocks this version can place");
  const dim = world.getDimension(request.dim ?? "minecraft:overworld");
  // (moved by whole blocks: imported where the editor's user is)
  const by = Array.isArray(request.by) && request.by.length === 3 && request.by.every(Number.isFinite) ? request.by : [0, 0, 0];
  const lo = area.slice(0, 3).map((v, i) => v + by[i]);
  const size = area.slice(3, 6);
  const hi = [lo[0] + size[0] - 1, lo[1] + size[1] - 1, lo[2] + size[2] - 1];
  const answer = beginAnswer(op);
  publishPages(answer.op, 0);
  withAreaLoaded(dim, lo, hi, function* () {
    try {
      yield* importJob(answer, dim, lines, lo, size, by);
    } catch (error) {
      failAnswer(answer, error);
    }
  });
}

function* importJob(answer, dim, lines, lo, [dx, dy, dz], by = [0, 0, 0]) {
  const missing = new Set();
  const palette = [];
  for (const line of lines) {
    if (!line.startsWith("P ")) continue;
    const [, typeId, states = ""] = line.split(" ");
    try {
      palette.push(BlockPermutation.resolve(typeId, decodeStates(states)));
    } catch {
      try {
        palette.push(BlockPermutation.resolve(typeId)); // (its states differ in this version)
      } catch {
        palette.push(null);
        missing.add(typeId);
      }
    }
  }
  const total = dx * dy * dz;
  let at = 0;
  let placed = 0;
  let notLoaded = 0;
  for (const line of lines) {
    if (!line.startsWith("R ")) continue;
    for (const token of line.slice(2).split(".")) {
      const star = token.indexOf("*");
      const index = parseInt(star < 0 ? token : token.slice(0, star), 36);
      const count = star < 0 ? 1 : parseInt(token.slice(star + 1), 36);
      const permutation = palette[index];
      for (let i = 0; i < count; i++, at++) {
        const x = lo[0] + (at % dx);
        const z = lo[2] + (Math.floor(at / dx) % dz);
        const y = lo[1] + Math.floor(at / (dx * dz));
        if (permutation) {
          try {
            const block = dim.getBlock({ x, y, z });
            if (!block) ++notLoaded;
            else if (!(block.isAir && permutation.type.id === "minecraft:air")) {
              block.setPermutation(permutation);
              ++placed;
            }
          } catch {
            ++notLoaded;
          }
        }
        if (at % 256 === 0) {
          answer.progress = at / total;
          yield;
        }
      }
    }
  }
  for (const line of lines) {
    const parts = line.split(" ");
    const kind = parts[0];
    if (kind !== "W" && kind !== "C" && kind !== "S") continue;
    try {
      const block = dim.getBlock({ x: Number(parts[1]) + by[0], y: Number(parts[2]) + by[1], z: Number(parts[3]) + by[2] });
      if (!block) continue;
      if (kind === "W") block.setWaterlogged(true);
      else if (kind === "S") {
        const sign = block.getComponent("minecraft:sign");
        if (parts[4]) sign?.setText(unpct(parts[4]), "Front");
        if (parts[5]) sign?.setText(unpct(parts[5]), "Back");
      } else {
        const container = block.getComponent("minecraft:inventory")?.container;
        for (const entry of (parts[4] ?? "").split(",")) {
          const [slot, typeId, amount, name] = entry.split(":").length > 4 ? (() => {
            // typeId has its own ":" (namespace): slot:ns:id:amount:name
            const e = entry.split(":");
            return [e[0], `${e[1]}:${e[2]}`, e[3], e[4]];
          })() : entry.split(":");
          try {
            const item = new ItemStack(typeId, Math.max(1, Number(amount) || 1));
            if (name) item.nameTag = unpct(name);
            container?.setItem(Number(slot), item);
          } catch {
            missing.add(typeId);
          }
        }
      }
    } catch {
      // (not there to change)
    }
  }
  finishAnswer(answer, [`I|${placed}|${notLoaded}|${escapeItem([...missing].join(",")).slice(0, 70)}`]);
}
