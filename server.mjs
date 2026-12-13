// Connecteur Minecraft : un serveur MCP (Streamable HTTP, sans session) qui fait jouer un bot.
// POST /mcp avec la clé (en-tête « Authorization: Bearer <clé> » ou paramètre ?key=<clé>).
// Tout client MCP peut le brancher : Plateau, Claude, ChatGPT…
// Le bot est créé au premier appel et reste connecté.
import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { timingSafeEqual } from "node:crypto";
import mineflayer from "mineflayer";
import pathfinderModule from "mineflayer-pathfinder";
import { Vec3 } from "vec3";
import prismarineWindows from "prismarine-windows";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { pathfinder, Movements, goals } = pathfinderModule;
const PORT = Number(process.env.PORT ?? 8095);
const TOKEN = process.env.MINECRAFT_MCP_KEY ?? "";
const VERSION = process.env.MINECRAFT_VERSION ?? "26.2";
const SERVER = {
  hote: process.env.MINECRAFT_HOST ?? "minecraft",
  port: Number(process.env.MINECRAFT_PORT ?? 25565),
  nom: process.env.MINECRAFT_BOT ?? "PlateauBot",
};
if (TOKEN.length < 16) { console.error("MINECRAFT_MCP_KEY (16 caractères ou plus) est requis"); process.exit(1); }

class Failure extends Error {}
const bots = new Map();

function key(s) { return `${s.hote}:${s.port}:${s.nom}`; }

/** Bot connecté pour ce serveur (créé si besoin), prêt à jouer. */
async function botFor(s) {
  const k = key(s);
  const known = bots.get(k);
  if (known?.ready) return known.bot;
  if (known?.pending) return known.pending;
  const bot = mineflayer.createBot({ host: s.hote, port: s.port, username: s.nom, auth: "offline", version: VERSION });
  bot.loadPlugin(pathfinder);
  bot.commandTree = null;
  fixWindowTypes(bot);
  bot._client.on("declare_commands", (packet) => { bot.commandTree = packet; });
  const entry = { bot, ready: false };
  entry.pending = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { bot.quit(); reject(new Failure("Le serveur Minecraft ne répond pas (30 s)")); }, 30_000);
    bot.once("spawn", () => {
      clearTimeout(timer);
      const moves = new Movements(bot);
      moves.canDig = true;
      moves.allow1by1towers = false;
      // Prudence : pas de sauts risqués, pas de chute de plus de 3 blocs (la lave est déjà évitée).
      moves.allowParkour = false;
      moves.maxDropDown = 3;
      bot.pathfinder.setMovements(moves);
      startInstincts(bot);
      entry.ready = true;
      resolve(bot);
    });
    bot.once("kicked", (reason) => { clearTimeout(timer); reject(new Failure("Refusé par le serveur : " + JSON.stringify(reason).slice(0, 200))); });
    bot.once("error", (e) => { clearTimeout(timer); reject(new Failure(`serveur Minecraft ${s.hote}:${s.port} injoignable (${e.code ?? e.message})`)); });
  });
  entry.pending.catch(() => bots.delete(k));
  bot.on("end", (reason) => { console.log(`bot déconnecté (${reason})`); bots.delete(k); });
  bot.on("kicked", (reason) => console.log("bot expulsé :", JSON.stringify(reason).slice(0, 300)));
  bot.on("error", (e) => console.error("erreur du bot :", e.message));
  bots.set(k, entry);
  return entry.pending;
}

function within(promise, ms, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Failure(label)), ms); })]).finally(() => clearTimeout(timer));
}

function num(args, k, min = -30_000_000, max = 30_000_000) {
  const v = Number(args[k]);
  if (!Number.isFinite(v) || v < min || v > max) throw new Failure(`Champ « ${k} » : nombre attendu`);
  return v;
}
function text(args, k) {
  const v = args[k];
  if (typeof v !== "string" || !v.trim()) throw new Failure(`Champ « ${k} » manquant`);
  return v.trim();
}
/** « chêne », « oak_log » ou « minecraft:oak_log » → identifiant Minecraft. */
function itemName(raw) { return raw.toLowerCase().replace(/^minecraft:/, "").trim().replace(/\s+/g, "_"); }

function pos(p) { return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }; }

function observe(bot) {
  const me = bot.entity.position;
  const inventory = new Map();
  for (const i of bot.inventory.items()) inventory.set(i.name, (inventory.get(i.name) ?? 0) + i.count);
  const players = Object.values(bot.players).filter((p) => p.entity && p.username !== bot.username)
    .map((p) => ({ nom: p.username, distance: Math.round(p.entity.position.distanceTo(me)) }));
  const nearby = new Map();
  for (const p of bot.findBlocks({ matching: (b) => b && b.name !== "air" && /log|ore|crafting_table|chest|furnace/.test(b.name), maxDistance: 16, count: 400 })) {
    const name = bot.blockAt(p)?.name;
    if (name) nearby.set(name, (nearby.get(name) ?? 0) + 1);
  }
  const hostile = Object.values(bot.entities).filter((e) => e.type === "hostile" && e.position.distanceTo(me) < 16)
    .map((e) => ({ type: e.name, distance: Math.round(e.position.distanceTo(me)) }));
  return {
    position: pos(me), vie: bot.health, faim: bot.food, dimension: bot.game.dimension,
    inventaire: [...inventory].map(([objet, nombre]) => ({ objet, nombre })),
    joueurs: players, blocs_proches: Object.fromEntries(nearby), dangers: hostile,
    nuit: bot.time ? bot.time.timeOfDay >= 13000 && bot.time.timeOfDay < 23000 : null,
    arme: weapon(bot)?.name ?? null,
    dernier_reflexe: bot.lastInstinct ?? null,
  };
}

async function goTo(bot, goal, ms) {
  try { await within(bot.pathfinder.goto(goal), ms, "Trajet trop long"); }
  catch (e) { bot.pathfinder.stop(); throw e instanceof Failure ? e : new Failure("Chemin impossible : " + e.message); }
}

async function mine(bot, args) {
  const name = itemName(text(args, "bloc"));
  const wanted = args.nombre === undefined || args.nombre === "" ? 1 : num(args, "nombre", 1, 16);
  const type = bot.registry.blocksByName[name];
  if (!type) throw new Failure(`Bloc inconnu : ${name}`);
  let done = 0;
  for (let i = 0; i < wanted; i++) {
    const at = bot.findBlock({ matching: type.id, maxDistance: 32 });
    if (!at) break;
    await goTo(bot, new goals.GoalLookAtBlock(at.position, bot.world), 45_000);
    const tool = bot.pathfinder.bestHarvestTool(at);
    if (tool) await bot.equip(tool, "hand");
    if (!at.canHarvest(bot.heldItem?.type ?? null)) throw new Failure(`Aucun outil adapté pour ${name}`);
    await within(bot.dig(at), 30_000, "Minage trop long");
    done++;
  }
  if (!done) throw new Failure(`Aucun bloc ${name} à moins de 32 blocs`);
  await new Promise((r) => setTimeout(r, 800)); // ramassage des objets tombés
  return { mine: done, bloc: name, position: pos(bot.entity.position) };
}

/**
 * Fenêtres (établi, four, coffre) : en 26.x les numéros de type peuvent ne plus correspondre à ceux
 * que connaît prismarine-windows, et la fenêtre ne s'ouvre jamais côté bot. Le titre, lui, est fiable :
 * on corrige le type d'après lui avant que mineflayer ne lise le paquet.
 */
const WINDOW_BY_TITLE = [
  ["container.crafting", "minecraft:crafting"], ["container.furnace", "minecraft:furnace"],
  ["container.blast_furnace", "minecraft:blast_furnace"], ["container.smoker", "minecraft:smoker"],
  ["container.chestDouble", "minecraft:generic_9x6"], ["container.chest", "minecraft:generic_9x3"],
  ["container.barrel", "minecraft:generic_9x3"], ["container.enderchest", "minecraft:generic_9x3"],
];
function fixWindowTypes(bot) {
  bot._client.prependListener("open_window", (packet) => {
    const title = JSON.stringify(packet.windowTitle ?? "");
    bot.lastWindow = { type: packet.inventoryType, titre: title.slice(0, 120) };
    const hit = WINDOW_BY_TITLE.find(([key]) => title.includes(key));
    if (!hit) return;
    const known = bot.registry && windowsFor(bot)[hit[1]];
    if (known && packet.inventoryType !== known.type) packet.inventoryType = known.type;
  });
}
let windowTable;
function windowsFor(bot) { return (windowTable ??= prismarineWindows(bot.registry).windows); }

/** Fabrique, à l'établi si la recette l'exige : s'en approcher, le regarder, puis réessayer une fois si la fenêtre ne s'ouvre pas. */
async function craftAt(bot, recipe, times, table) {
  if (!recipe.requiresTable) return within(bot.craft(recipe, times, null), 30_000, "Fabrication trop longue");
  if (!table) throw new Failure("Il faut un établi");
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    await goTo(bot, new goals.GoalLookAtBlock(table.position, bot.world, { reach: 3 }), 30_000);
    await bot.lookAt(table.position.offset(0.5, 0.5, 0.5), true);
    try { return await within(bot.craft(recipe, times, table), 30_000, "Fabrication trop longue"); }
    catch (e) {
      last = e;
      bot.closeWindow?.(bot.currentWindow);
      await sleep(500);
    }
  }
  throw new Failure(`L'établi ne s'ouvre pas (${last?.message ?? "inconnu"} ; dernière fenêtre reçue : ${JSON.stringify(bot.lastWindow ?? null)})`);
}

async function craft(bot, args) {
  const name = itemName(text(args, "objet"));
  const count = args.nombre === undefined || args.nombre === "" ? 1 : num(args, "nombre", 1, 64);
  const item = bot.registry.itemsByName[name];
  if (!item) throw new Failure(`Objet inconnu : ${name}`);
  const table = bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 32 });
  let recipe = bot.recipesFor(item.id, null, 1, null)[0];
  if (!recipe && table) {
    await goTo(bot, new goals.GoalNear(table.position.x, table.position.y, table.position.z, 2), 30_000);
    recipe = bot.recipesFor(item.id, null, 1, table)[0];
  }
  if (!recipe) {
    const any = bot.recipesAll(item.id, null, true)[0];
    if (any?.requiresTable && !table) throw new Failure(`Il faut un établi à moins de 32 blocs pour fabriquer ${name}`);
    throw new Failure(`Ingrédients manquants pour ${name}`);
  }
  const times = Math.ceil(count / recipe.result.count);
  await craftAt(bot, recipe, times, recipe.requiresTable ? table : null);
  return { fabrique: times * recipe.result.count, objet: name };
}

// ——— Obtenir : un objectif, le bot trouve seul le chemin (explorer, récolter, fabriquer). ———

const OBTAIN_MS = 130_000;
const count = (bot, name) => bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);

/** Blocs qui donnent cet objet quand on les casse (ex. cobblestone ← stone), le bloc lui-même d'abord. */
function sources(bot, itemName) {
  const item = bot.registry.itemsByName[itemName];
  if (!item) return [];
  const list = Object.values(bot.registry.blocks).filter((b) => b.drops?.includes(item.id) && b.diggable && !/spawner|infested|budding/.test(b.name) || (b.name === itemName && b.diggable));
  return [...new Set(list)].sort((a, b) => (a.name === itemName ? -1 : 0) - (b.name === itemName ? -1 : 0));
}

/** Pas assez proche : marcher 40 blocs dans une direction nouvelle, puis chercher à nouveau. */
async function explore(bot, round) {
  const angle = (round * 2.4) % (2 * Math.PI);
  const p = bot.entity.position;
  const goal = new goals.GoalXZ(Math.round(p.x + Math.cos(angle) * 40), Math.round(p.z + Math.sin(angle) * 40));
  await within(bot.pathfinder.goto(goal), 40_000, "exploration trop longue").catch(() => bot.pathfinder.stop());
}

/** Exécute une étape ; si un ennemi l'a interrompue, attend la fin du réflexe et dit de recommencer. */
async function step(bot, fn) {
  try { await fn(); return true; }
  catch (e) {
    if (bot.reflex) { await bot.reflex; return false; }
    if (e instanceof Failure) throw e;
    return false;
  }
}

/** Récolte `wanted` exemplaires de l'objet en cassant ses blocs sources (avec le bon outil, en explorant). */
async function gather(bot, itemName, wanted, ctx) {
  const blocks = sources(bot, itemName);
  if (!blocks.length) throw new Failure(`Je ne sais pas où trouver ${itemName}`);
  const ids = blocks.map((b) => b.id);
  let round = 0;
  while (count(bot, itemName) < wanted) {
    if (Date.now() > ctx.deadline) return;
    const at = bot.findBlock({ matching: ids, maxDistance: 64 });
    if (!at) {
      if (round >= 8) throw new Failure(`Aucun bloc pour ${itemName} trouvé après exploration`);
      ctx.log.push(`explore pour trouver ${itemName}`);
      await explore(bot, round++); continue;
    }
    // Il faut un outil (ex. pioche pour la pierre) : l'obtenir d'abord.
    if (at.harvestTools && !Object.keys(at.harvestTools).some((id) => count(bot, bot.registry.items[id].name) > 0)) {
      const tool = Object.keys(at.harvestTools).map((id) => bot.registry.items[id].name).sort((a, b) => TIERS.indexOf(b.split("_")[0]) - TIERS.indexOf(a.split("_")[0]))[0];
      ctx.log.push(`il faut ${tool} pour ${at.name}`);
      await obtainItem(bot, tool, 1, ctx);
      continue;
    }
    await step(bot, async () => {
      await goTo(bot, new goals.GoalLookAtBlock(at.position, bot.world), 45_000);
      const tool = bot.pathfinder.bestHarvestTool(at);
      if (tool) await bot.equip(tool, "hand");
      await within(bot.dig(at), 30_000, "Minage trop long");
      // Ramasser ce qui est tombé.
      await within(bot.pathfinder.goto(new goals.GoalNear(at.position.x, at.position.y, at.position.z, 0)), 5_000, "ramassage").catch(() => {});
      await sleep(400);
    });
  }
  ctx.log.push(`récolté ${itemName} (${count(bot, itemName)})`);
}

/** Établi à moins de 32 blocs, sinon en fabrique un et le pose à côté. */
async function tableNear(bot, ctx) {
  const id = bot.registry.blocksByName.crafting_table.id;
  let table = bot.findBlock({ matching: id, maxDistance: 32 });
  if (table) return table;
  await obtainItem(bot, "crafting_table", 1, ctx);
  const item = bot.inventory.items().find((i) => i.name === "crafting_table");
  if (!item) throw new Failure("Établi fabriqué mais introuvable dans l'inventaire");
  await bot.equip(item, "hand");
  const below = bot.findBlock({ matching: (b) => b && b.boundingBox === "block", maxDistance: 4,
    useExtraInfo: (b) => { const up = bot.blockAt(b.position.offset(0, 1, 0)); return up?.name === "air" && b.position.distanceTo(bot.entity.position.floored()) >= 1.5; } });
  if (!below) throw new Failure("Pas de place pour poser l'établi");
  await bot.placeBlock(below, new Vec3(0, 1, 0));
  ctx.log.push("établi posé");
  return bot.findBlock({ matching: id, maxDistance: 6 });
}

/** Fabrique `wanted` objets : choisit la recette la plus facile, obtient les ingrédients, puis fabrique. */
async function craftItem(bot, itemName, wanted, ctx) {
  const item = bot.registry.itemsByName[itemName];
  const recipes = usefulRecipes(bot, itemName, ctx);
  if (!recipes.length) return false;
  // Recette dont on a déjà le plus d'ingrédients, puis dont la matière est la plus proche
  // (planches de chêne si des chênes sont autour, pas de cerisier introuvable).
  const near = (name) => {
    const raw = [name, name.replace(/_planks$/, "_log"), name.replace(/_planks$/, "_stem")];
    const ids = raw.flatMap((n) => sources(bot, n).map((b) => b.id));
    return ids.length && bot.findBlock({ matching: ids, maxDistance: 48 }) ? 1 : 0;
  };
  const score = (r) => r.delta.filter((d) => d.count < 0).reduce((n, d) => {
    const name = bot.registry.items[d.id].name;
    return n + 10 * Math.min(count(bot, name), -d.count) + near(name);
  }, 0);
  const scored = recipes.map((r) => [score(r), r]).sort((a, b) => b[0] - a[0]);
  const recipe = scored[0][1];
  const times = Math.ceil((wanted - count(bot, itemName)) / recipe.result.count);
  for (const d of recipe.delta.filter((x) => x.count < 0)) {
    await obtainItem(bot, bot.registry.items[d.id].name, -d.count * times, ctx);
  }
  const table = recipe.requiresTable ? await tableNear(bot, ctx) : null;
  const ready = bot.recipesFor(item.id, null, 1, table)[0];
  if (!ready) throw new Failure(`Ingrédients réunis mais recette de ${itemName} introuvable`);
  await craftAt(bot, ready, times, table);
  ctx.log.push(`fabriqué ${itemName} ×${times * ready.result.count}`);
  return true;
}

/** Obtient l'objet : déjà là, sinon fabrication si une recette existe, sinon récolte. */
class OutOfTime extends Failure {}

/** Recettes utiles : on écarte celles qui repassent par un bloc de stockage (coal ← coal_block) ou par l'objet en cours. */
export function usefulRecipes(bot, itemName, ctx) {
  const item = bot.registry.itemsByName[itemName];
  return bot.recipesAll(item.id, null, true).filter((r) => r.delta.filter((d) => d.count < 0).every((d) => {
    const n = bot.registry.items[d.id]?.name;
    return n && !n.endsWith("_block") && !n.endsWith("_nugget") && !ctx.stack.includes(n);
  }));
}

/** Obtient l'objet : déjà là ; sinon fabrication s'il a une vraie recette (planches ← bûches) ; sinon récolte. */
async function obtainItem(bot, itemName, wanted, ctx) {
  if (count(bot, itemName) >= wanted) return;
  if (Date.now() > ctx.deadline) throw new OutOfTime(`temps écoulé en cherchant ${itemName}`);
  if (++ctx.depth > 60 || ctx.stack.length > 8) throw new Failure("Objectif trop compliqué");
  if (!bot.registry.itemsByName[itemName]) throw new Failure(`Objet inconnu : ${itemName}`);
  ctx.stack.push(itemName);
  try {
    if (usefulRecipes(bot, itemName, ctx).length) await craftItem(bot, itemName, wanted, ctx);
    else if (sources(bot, itemName).length) await gather(bot, itemName, wanted, ctx);
    else throw new Failure(`Je ne sais ni récolter ni fabriquer ${itemName}`);
  } finally { ctx.stack.pop(); }
  if (count(bot, itemName) < wanted) {
    if (Date.now() > ctx.deadline) throw new OutOfTime(`temps écoulé : ${itemName} ${count(bot, itemName)}/${wanted}`);
    throw new Failure(`${itemName} : ${count(bot, itemName)}/${wanted} seulement`);
  }
}

async function obtain(bot, args) {
  const name = itemName(text(args, "objet"));
  const wanted = args.nombre === undefined || args.nombre === "" ? 1 : num(args, "nombre", 1, 64);
  const ctx = { deadline: Date.now() + OBTAIN_MS, log: [], depth: 0, stack: [] };
  bot.busy = true;
  try { await obtainItem(bot, name, wanted, ctx); }
  catch (e) { if (!(e instanceof OutOfTime)) throw new Failure(`${e.message}. Étapes : ${ctx.log.slice(-6).join(" ; ") || "aucune"}`); }
  finally { bot.busy = false; }
  const have = count(bot, name);
  if (have < wanted) throw new Failure(`En cours : ${name} ${have}/${wanted} après ${OBTAIN_MS / 1000} s. Relancez la carte, il reprend où il en est. Étapes : ${ctx.log.slice(-6).join(" ; ")}`);
  return { objet: name, nombre: have, etapes: ctx.log };
}

// ——— Pilote : la boucle vertueuse. Observer, choisir l'objectif suivant, le faire, vérifier, retenir. ———

/** Progression de survie, dans l'ordre. Un objectif atteint est sauté ; un objectif raté deux fois attend 5 min. */
const PROGRESSION = [
  ["wooden_pickaxe", 1], ["crafting_table", 1], ["stone_pickaxe", 1], ["stone_sword", 1], ["stone_axe", 1],
  ["furnace", 1], ["coal", 8], ["torch", 16], ["cobblestone", 64], ["raw_iron", 6],
];

/** Mémoire du pilote : gardée hors du bot (survit à une reconnexion) et sur disque (survit à un redémarrage). */
const MEMORY_FILE = process.env.MINECRAFT_MEMORY_FILE ?? join(tmpdir(), "minecraft-mcp-pilote.json");
let pilotMemory;
function loadMemory() {
  if (pilotMemory) return pilotMemory;
  try { pilotMemory = JSON.parse(readFileSync(MEMORY_FILE, "utf8")); } catch { pilotMemory = null; }
  if (!pilotMemory || typeof pilotMemory !== "object") pilotMemory = { tour: 0, echecs: {}, reussis: [] };
  return pilotMemory;
}
function saveMemory() {
  try { pilotMemory.reussis = pilotMemory.reussis.slice(-50); writeFileSync(MEMORY_FILE, JSON.stringify(pilotMemory)); }
  catch (e) { console.error("mémoire du pilote non enregistrée :", e.message); }
}

async function pilot(bot) {
  const memory = loadMemory();
  memory.tour++;
  const now = Date.now();
  const next = PROGRESSION.find(([name, n]) => count(bot, name) < n && !((memory.echecs[name]?.jusqua ?? 0) > now));
  if (!next) {
    await explore(bot, memory.tour);
    saveMemory();
    return { tour: memory.tour, objectif: "explorer", reussi: true, etapes: ["progression terminée, exploration"], position: pos(bot.entity.position) };
  }
  const [name, n] = next;
  let error = null, steps = [];
  try { steps = (await obtain(bot, { objet: name, nombre: n })).etapes; }
  catch (e) { error = e.message; }
  // Vérifier sur l'inventaire réel, pas sur ce que l'action a dit.
  const ok = count(bot, name) >= n;
  if (ok) { memory.reussis.push(name); delete memory.echecs[name]; }
  else {
    const f = (memory.echecs[name] ??= { fois: 0 });
    f.fois++;
    f.derniere = error;
    if (f.fois >= 2) f.jusqua = now + 5 * 60_000;
  }
  saveMemory();
  const after = PROGRESSION.find(([nm, k]) => count(bot, nm) < k && !((memory.echecs[nm]?.jusqua ?? 0) > Date.now()));
  return {
    tour: memory.tour, objectif: `${name} ×${n}`, reussi: ok, avance: `${count(bot, name)}/${n}`,
    erreur: ok ? null : error, etapes: steps, prochain: after ? `${after[0]} ×${after[1]}` : "explorer",
    vie: Math.round(bot.health), faim: bot.food, dernier_reflexe: bot.lastInstinct ?? null,
  };
}

/** Ennemi le plus proche à moins de `range` blocs. */
function threat(bot, range = 8) {
  const me = bot.entity.position;
  return Object.values(bot.entities)
    .filter((e) => e.type === "hostile" && e.isValid !== false && e.position.distanceTo(me) < range)
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0];
}

// ——— Instincts : éviter les incidents plutôt que s'arrêter dessus. ———
// Toujours actifs, même sans carte en cours : s'équiper quand un ennemi est en vue, combattre s'il
// peut gagner, fuir sinon (et toujours devant un creeper), manger avant d'avoir faim.

/** Ennemis qu'on ne combat jamais : on s'en éloigne. */
const AVOID = new Set(["creeper", "warden", "enderman", "ravager", "evoker", "vindicator", "elder_guardian", "wither", "ender_dragon", "piglin_brute", "breeze"]);
const TIERS = ["netherite", "diamond", "iron", "stone", "golden", "wooden"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Meilleure arme de l'inventaire (épée puis hache, du meilleur matériau au moins bon). */
export function weapon(bot) {
  const items = bot.inventory.items();
  for (const kind of ["sword", "axe"]) for (const t of TIERS) {
    const it = items.find((i) => i.name === `${t}_${kind}`);
    if (it) return it;
  }
  return null;
}

/** Peut-il battre cet ennemi ? Jamais les dangereux ; sinon il faut assez de vie (moins s'il est armé). */
export function canWin(bot, enemy) {
  if (AVOID.has(enemy.name)) return false;
  const others = Object.values(bot.entities).filter((e) => e !== enemy && e.type === "hostile" && e.position.distanceTo(bot.entity.position) < 10).length;
  if (others >= 2) return false;
  return bot.health >= (weapon(bot) ? 8 : 14);
}

function note(bot, event) { bot.lastInstinct = { ...event, vie: Math.round(bot.health), quand: new Date().toISOString() }; }

/** Combat : suit l'ennemi et frappe au rythme de l'arme ; fuit si la vie baisse trop. */
async function fight(bot, enemy) {
  const w = weapon(bot);
  if (w && bot.heldItem?.name !== w.name) await bot.equip(w, "hand").catch(() => {});
  bot.pathfinder.setGoal(new goals.GoalFollow(enemy, 1.5), true);
  const end = Date.now() + 20_000;
  try {
    while (enemy.isValid !== false && bot.entities[enemy.id] && Date.now() < end) {
      if (bot.health < 6) return flee(bot, enemy, "vie basse pendant le combat");
      if (enemy.position.distanceTo(bot.entity.position) < 3.2) {
        await bot.lookAt(enemy.position.offset(0, (enemy.height ?? 1.6) * 0.8, 0), true);
        bot.attack(enemy);
      }
      await sleep(650);
    }
  } finally { bot.pathfinder.setGoal(null); }
  const won = !bot.entities[enemy.id] || enemy.isValid === false;
  return { issue: won ? "vaincu" : "combat abandonné", ennemi: enemy.name };
}

/** Fuite : court à l'opposé jusqu'à être à 18 blocs (15 s au plus). */
async function flee(bot, enemy, why = "trop dangereux") {
  bot.pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(enemy, 18)), true);
  bot.setControlState("sprint", true);
  const end = Date.now() + 15_000;
  try {
    while (bot.entities[enemy.id] && enemy.position.distanceTo(bot.entity.position) < 18 && Date.now() < end) await sleep(300);
  } finally { bot.pathfinder.setGoal(null); bot.setControlState("sprint", false); }
  const far = !bot.entities[enemy.id] || enemy.position.distanceTo(bot.entity.position) >= 18;
  return { issue: far ? "à l'abri" : "poursuivi", ennemi: enemy.name, raison: why };
}

/** Réagit à un ennemi proche : combat ou fuite. Une seule réaction à la fois. */
function survive(bot, enemy) {
  if (bot.reflex) return bot.reflex;
  bot.pathfinder.stop(); bot.stopDigging?.(); bot.clearControlStates();
  bot.reflex = (async () => {
    const creeper = enemy.name === "creeper";
    const result = !creeper && canWin(bot, enemy) ? await fight(bot, enemy) : await flee(bot, enemy, creeper ? "creeper" : "trop dangereux");
    note(bot, result);
    return result;
  })().catch((e) => { const r = { issue: "réaction ratée : " + e.message, ennemi: enemy.name }; note(bot, r); return r; })
    .finally(() => { bot.reflex = null; });
  return bot.reflex;
}

const FOODS = ["cooked_beef", "cooked_porkchop", "cooked_mutton", "cooked_chicken", "cooked_salmon", "cooked_cod", "bread", "baked_potato", "golden_carrot", "carrot", "apple", "sweet_berries", "melon_slice", "cookie", "potato", "beef", "porkchop", "mutton", "chicken"];

/** Surveillance permanente (toutes les 400 ms). */
function startInstincts(bot) {
  let eating = false;
  const timer = setInterval(async () => {
    if (!bot.entity || bot.reflex) return;
    const near = threat(bot, 16);
    if (near) {
      const d = near.position.distanceTo(bot.entity.position);
      // Un ennemi en vue : arme en main d'avance.
      const w = weapon(bot);
      if (w && bot.heldItem?.name !== w.name && !bot.busy) bot.equip(w, "hand").catch(() => {});
      if (d < (near.name === "creeper" ? 10 : 8)) survive(bot, near);
      return;
    }
    // Manger avant d'avoir faim, quand il ne fait rien d'autre.
    if (!eating && !bot.busy && bot.food <= 14) {
      const food = FOODS.map((n) => bot.inventory.items().find((i) => i.name === n)).find(Boolean);
      if (!food) return;
      eating = true;
      try { await bot.equip(food, "hand"); await bot.consume(); note(bot, { issue: "a mangé", objet: food.name }); }
      catch { /* interrompu */ }
      finally { eating = false; }
    }
  }, 400);
  bot.once("end", () => clearInterval(timer));
}

/**
 * Une action qui bouge le bot passe après les instincts : si un ennemi le force à combattre ou à fuir
 * pendant l'action, l'action reprend une fois le calme revenu ; sinon la carte échoue avec la raison.
 */
async function guarded(bot, work) {
  if (bot.reflex) await bot.reflex;
  bot.busy = true;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = bot.lastInstinct;
      try {
        return await work();
      } catch (e) {
        if (bot.reflex) await bot.reflex;
        const event = bot.lastInstinct;
        if (event === before || !event?.ennemi) throw e;        // pas d'ennemi en cause : vraie erreur
        const calm = !threat(bot, 16) && bot.health >= 8;
        if (attempt === 0 && calm) continue;                    // ennemi réglé : on reprend
        throw new Failure(`Ennemi ${event.ennemi} : ${event.issue} (vie ${event.vie}/20) — action interrompue`);
      }
    }
  } finally { bot.busy = false; }
}

async function run(bot, op, args) {
  if (op.startsWith("key:")) return guarded(bot, () => press(bot, op.slice(4), args));
  if (["goto", "mine", "craft"].includes(op)) return guarded(bot, () => act(bot, op, args));
  return act(bot, op, args);
}

async function act(bot, op, args) {
  switch (op) {
    case "observe": return observe(bot);
    case "goto": {
      const x = num(args, "x"), y = num(args, "y", -64, 320), z = num(args, "z");
      await goTo(bot, new goals.GoalNear(x, y, z, 1), 90_000);
      return { arrive: true, position: pos(bot.entity.position) };
    }
    case "mine": return mine(bot, args);
    case "craft": return craft(bot, args);
    case "obtain": return obtain(bot, args);
    case "pilot": return pilot(bot);
    case "clic_gauche": return leftClick(bot);
    case "clic_droit": return rightClick(bot);
    case "objet_en_main": return slot(bot, args);
    case "regarder": return look(bot, args);
    case "chat": { const m = text(args, "message").slice(0, 240); bot.chat(m); return { envoye: true }; }
    case "stop":
      bot.pathfinder.stop(); bot.clearControlStates(); bot.stopDigging?.();
      return { arrete: true, position: pos(bot.entity.position) };
    default: throw new Failure("Opération inconnue");
  }
}

/** Commandes d'administration du serveur jamais proposées : elles pourraient vous enfermer dehors ou l'arrêter. */
const HIDDEN = new Set(["stop", "op", "deop", "ban", "ban-ip", "pardon", "pardon-ip", "whitelist", "kick", "save-off", "transfer", "debug", "jfr", "perf"]);

/**
 * Commandes que le serveur autorise au bot (liste envoyée à la connexion), avec quelques
 * exemples d'usage tirés de l'arbre : [{nom, usages}]. Un bot opérateur en voit beaucoup plus.
 */
export function commands(bot) {
  const tree = bot?.commandTree;
  if (!tree) return [];
  const nodes = tree.nodes;
  const label = (n) => n.flags.command_node_type === 1 ? n.extraNodeData.name : `<${n.extraNodeData.name}>`;
  const out = [];
  for (const i of nodes[tree.rootIndex].children) {
    const top = nodes[i];
    if (top?.flags.command_node_type !== 1) continue;
    const nom = top.extraNodeData.name;
    if (HIDDEN.has(nom) || !/^[a-z0-9_-]{1,40}$/.test(nom)) continue;
    const usages = [];
    const walk = (idx, path, depth) => {
      if (usages.length >= 8) return;
      const n = nodes[idx];
      const here = [...path, label(n)];
      if (n.flags.has_command) usages.push(here.join(" "));
      if (n.flags.has_redirect_node || depth >= 4) { if (n.children.length || n.flags.has_redirect_node) usages.push(here.join(" ") + " …"); return; }
      for (const c of n.children) walk(c, here, depth + 1);
    };
    walk(i, [], 0);
    out.push({ nom, usages: [...new Set(usages)].slice(0, 8) });
  }
  return out.sort((a, b) => a.nom.localeCompare(b.nom));
}

/** Lance « /commande arguments » et renvoie ce que le serveur répond dans les 1,5 s. */
async function command(bot, nom, args) {
  if (HIDDEN.has(nom) || !commands(bot).some((c) => c.nom === nom)) throw new Failure(`Commande /${nom} non autorisée pour le bot`);
  const rest = typeof args.arguments === "string" ? args.arguments.trim() : args.arguments === undefined ? "" : String(args.arguments);
  if (rest.length > 200 || /[\r\n]/.test(rest)) throw new Failure("Arguments trop longs ou sur plusieurs lignes");
  const line = `/${nom}${rest ? " " + rest : ""}`;
  const reponse = [];
  const listen = (msg, position) => { if (position !== "chat") reponse.push(String(msg).slice(0, 300)); };
  bot.on("messagestr", listen);
  try {
    bot.chat(line);
    await new Promise((r) => setTimeout(r, 1500));
  } finally { bot.off("messagestr", listen); }
  return { commande: line, reponse: reponse.slice(0, 20) };
}

/** Libellés des touches du joueur ; la liste elle-même vient du bot (bot.controlState). */
const KEY_LABELS = { forward: "Avancer", back: "Reculer", left: "Aller à gauche", right: "Aller à droite", jump: "Sauter", sprint: "Sprinter", sneak: "S'accroupir" };
const KEYS = Object.keys(KEY_LABELS);

/** Touches du joueur : celles du bot s'il est connecté, sinon les touches de base de Minecraft. */
function keys(bot) { return bot ? Object.keys(bot.controlState) : KEYS; }

/** Appuie sur une touche pendant `duree` ms (5 s au plus), puis la relâche. */
async function press(bot, key, args) {
  if (!(key in bot.controlState)) throw new Failure(`Touche inconnue : ${key}`);
  const ms = args.duree === undefined || args.duree === "" ? 500 : num(args, "duree", 50, 5000);
  bot.setControlState(key, true);
  try { await new Promise((r) => setTimeout(r, ms)); } finally { bot.setControlState(key, false); }
  return { touche: key, duree: ms, position: pos(bot.entity.position) };
}

/** Clic gauche : frappe ce que le joueur vise (créature) ou casse le bloc visé. */
async function leftClick(bot) {
  const target = bot.entityAtCursor?.(4);
  if (target) { bot.attack(target); return { clic: "gauche", frappe: target.name ?? target.username ?? target.type }; }
  const block = bot.blockAtCursor(5);
  if (!block || block.name === "air") { bot.swingArm(); return { clic: "gauche", vise: "rien" }; }
  await within(bot.dig(block), 30_000, "Bloc trop long à casser");
  return { clic: "gauche", casse: block.name, position: pos(block.position) };
}

/** Clic droit : utilise le bloc visé (porte, coffre, établi), pose le bloc tenu, ou utilise l'objet en main. */
async function rightClick(bot) {
  const block = bot.blockAtCursor(5);
  const held = bot.heldItem;
  if (block && block.name !== "air") {
    if (held && bot.registry.blocksByName[held.name]) {
      const face = new Vec3(0, 1, 0);
      await within(bot.placeBlock(block, face), 5_000, "Pose impossible");
      return { clic: "droit", pose: held.name, position: pos(block.position.plus(face)) };
    }
    await bot.activateBlock(block);
    return { clic: "droit", utilise: block.name };
  }
  bot.activateItem();
  await new Promise((r) => setTimeout(r, 1600)); // manger, boire, tirer à l'arc
  bot.deactivateItem();
  return { clic: "droit", objet: held?.name ?? "main vide" };
}

/** Molette ou touches 1 à 9 : choisit l'objet en main. */
function slot(bot, args) {
  const n = num(args, "case", 1, 9);
  bot.setQuickBarSlot(n - 1);
  return { case: n, en_main: bot.heldItem?.name ?? "rien" };
}

/** Souris : tourne la tête de `gauche_droite` et `haut_bas` degrés. */
async function look(bot, args) {
  const dx = args.gauche_droite === undefined || args.gauche_droite === "" ? 0 : num(args, "gauche_droite", -360, 360);
  const dy = args.haut_bas === undefined || args.haut_bas === "" ? 0 : num(args, "haut_bas", -180, 180);
  const rad = Math.PI / 180;
  const pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, bot.entity.pitch - dy * rad));
  await bot.look(bot.entity.yaw - dx * rad, pitch, true);
  const b = bot.blockAtCursor(5);
  return { vise: b?.name ?? "rien" };
}

/** Bot connecté s'il l'est déjà ou se connecte vite ; sinon rien (la liste des outils n'attend pas). */
async function botIfReachable(ms) {
  try { return await within(botFor(SERVER), ms, "lent"); } catch { return null; }
}

function authorized(req, url) {
  const raw = (req.headers.authorization ?? "").replace(/^Bearer /, "") || url.searchParams.get("key") || "";
  const given = Buffer.from(raw);
  const expected = Buffer.from(TOKEN);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

const value = z.union([z.number(), z.string()]);
/** Les outils du bot. readOnlyHint : Observer et Stop partent directement, le reste est marqué comme une action (les clients qui le gèrent demandent validation). */
const TOOLS = [
  ["observer", "Observer", "Position, vie, inventaire, blocs utiles et ennemis proches du bot.", {}, true, "observe"],
  ["aller", "Aller à", "Le bot marche jusqu'aux coordonnées x, y, z (90 s au plus). Si un ennemi approche, il se défend ou fuit, puis reprend.",
    { x: value, y: value, z: value }, false, "goto"],
  ["miner", "Miner", "Le bot casse des blocs d'un type (ex. oak_log) à moins de 32 blocs et ramasse ce qui tombe. Si un ennemi approche, il se défend ou fuit, puis reprend.",
    { bloc: z.string(), nombre: value.optional() }, false, "mine"],
  ["fabriquer", "Fabriquer", "Le bot fabrique un objet (ex. wooden_pickaxe) avec son inventaire, à l'établi s'il en faut un. Si un ennemi approche, il se défend ou fuit, puis reprend.",
    { objet: z.string(), nombre: value.optional() }, false, "craft"],
  ["obtenir", "Obtenir", "Objectif : le bot obtient seul l'objet (ex. wooden_pickaxe, 1). Il explore, récolte, fabrique l'établi et les outils nécessaires, se défend en route. Au-delà de 130 s, la carte échoue avec sa progression ; relancée, elle reprend où il en est.",
    { objet: z.string(), nombre: value.optional() }, false, "obtain"],
  ["pilote", "Pilote (un tour)", "Boucle autonome, un tour : le bot regarde où il en est, choisit l'objectif suivant de sa progression de survie (pioche en bois, établi, outils en pierre, four, charbon, torches, fer…), le réalise, vérifie sur son inventaire et retient les échecs pour passer à autre chose. À mettre dans une Boucle pour qu'il continue tout seul. Ne lève pas d'erreur sur un objectif raté : le rapport le dit.",
    {}, false, "pilot"],
  ["parler", "Parler", "Le bot écrit un message dans le chat du jeu.", { message: z.string() }, false, "chat"],
  ["stop", "Stop", "Arrête tout de suite ce que fait le bot.", {}, true, "stop"],
  // La souris du joueur.
  ["clic_gauche", "Clic gauche", "Comme le clic gauche du joueur : frappe la créature visée ou casse le bloc visé.", {}, false, "clic_gauche"],
  ["clic_droit", "Clic droit", "Comme le clic droit : utilise le bloc visé (porte, coffre…), pose le bloc tenu, ou utilise l'objet en main (manger, arc…).", {}, false, "clic_droit"],
  ["objet_en_main", "Objet en main", "Comme les touches 1 à 9 : prend en main l'objet de cette case de la barre.", { case: value }, false, "objet_en_main"],
  ["regarder", "Regarder", "Comme la souris : tourne la tête (degrés ; gauche_droite positif = à gauche, haut_bas positif = vers le haut).", { gauche_droite: value.optional(), haut_bas: value.optional() }, false, "regarder"],
];

/** Exécute une opération du bot et la met en forme MCP (erreur lisible si ça échoue). */
function tool(op) {
  return async (args) => {
    try {
      const bot = await botFor(SERVER);
      const result = await run(bot, op, args ?? {});
      return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e instanceof Failure ? e.message : "Erreur du bot : " + e.message }] };
    }
  };
}

async function mcpServer() {
  const server = new McpServer({ name: "minecraft", title: "Minecraft", version: "0.3.0" });
  for (const [name, title, description, inputSchema, readOnly, op] of TOOLS) {
    server.registerTool(name, { title, description, inputSchema, annotations: { title, readOnlyHint: readOnly } }, tool(op));
  }
  const bot = await botIfReachable(10_000);
  // Une carte par touche du joueur (la liste vient du bot), comme une manette.
  for (const key of keys(bot)) {
    const title = KEY_LABELS[key] ?? key;
    server.registerTool("touche_" + key, {
      title,
      description: `Comme la touche « ${title} » du joueur : appuyée pendant « duree » millisecondes (500 par défaut, 5000 au plus). Si un ennemi approche, il se défend ou fuit, puis reprend.`,
      inputSchema: { duree: value.optional() },
      annotations: { title, readOnlyHint: false },
    }, tool("key:" + key));
  }
  // Une carte par commande du jeu que le serveur autorise au bot (validation à chaque fois).
  for (const c of commands(bot)) {
    const title = "/" + c.nom;
    const description = `Lance la commande ${title} dans le jeu et renvoie la réponse du serveur. Usages : ${c.usages.join(" · ") || title}`;
    server.registerTool("commande_" + c.nom, {
      title, description,
      inputSchema: { arguments: z.string().optional().describe("Ce qui suit la commande, ex. « set day » pour /time") },
      annotations: { title, readOnlyHint: false },
    }, async (args) => {
      try {
        const b = await botFor(SERVER);
        const result = await command(b, c.nom, args ?? {});
        return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: e instanceof Failure ? e.message : "Erreur du bot : " + e.message }] };
      }
    });
  }
  return server;
}

export const app = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://connecteur");
  if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true, bot: bots.size > 0 });
  if (url.pathname !== "/mcp") return send(res, 404, { erreur: "Introuvable" });
  if (!authorized(req, url)) return send(res, 401, { erreur: "Clé refusée" });
  if (req.method !== "POST") return send(res, 405, { erreur: "POST attendu" });
  let body = "";
  for await (const chunk of req) { body += chunk; if (body.length > 64_000) return send(res, 413, { erreur: "Trop volumineux" }); }
  let parsed;
  try { parsed = JSON.parse(body || "null"); } catch { return send(res, 400, { erreur: "JSON invalide" }); }
  const server = await mcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, parsed);
  } catch (e) {
    if (!res.headersSent) send(res, 500, { erreur: e.message });
  }
});

// Une erreur oubliée dans un événement du bot ne doit pas tuer le serveur (et le bot avec).
process.on("unhandledRejection", (e) => console.error("promesse rejetée non gérée :", e?.stack ?? e));
process.on("uncaughtException", (e) => console.error("exception non gérée :", e?.stack ?? e));

if (process.argv[1]?.endsWith("server.mjs")) {
  app.listen(PORT, "0.0.0.0", () => console.log(`Connecteur Minecraft (MCP) prêt sur le port ${PORT}, bot ${SERVER.nom} → ${SERVER.hote}:${SERVER.port} (Minecraft ${VERSION})`));
}
