// node --test : la liste des commandes vient de l'arbre envoyé par le serveur.
process.env.MINECRAFT_MCP_KEY ??= "0123456789abcdef0123";
import test from "node:test";
import assert from "node:assert/strict";
const { commands } = await import("./server.mjs");

const lit = (name, children = [], cmd = false) => ({ flags: { command_node_type: 1, has_command: cmd, has_redirect_node: false }, children, extraNodeData: { name } });
const arg = (name, children = [], cmd = true) => ({ flags: { command_node_type: 2, has_command: cmd, has_redirect_node: false }, children, extraNodeData: { name } });
const root = (children) => ({ flags: { command_node_type: 0, has_command: false, has_redirect_node: false }, children });

test("une entrée par commande, avec ses usages, sans les commandes d'administration", () => {
  const nodes = [
    root([1, 4, 5]),
    lit("time", [2, 6]), arg("time"), null,
    lit("stop", [], true),
    lit("weather", [7]),
    lit("set", [2]),
    lit("clear", [], true),
  ];
  const list = commands({ commandTree: { nodes, rootIndex: 0 } });
  assert.deepEqual(list.map((c) => c.nom), ["time", "weather"]);
  assert.deepEqual(list[0].usages, ["time <time>", "time set <time>"]);
  assert.deepEqual(list[1].usages, ["weather clear"]);
  assert.deepEqual(commands({ commandTree: null }), []);
});

const { weapon, canWin } = await import("./server.mjs");
const fakeBot = (health, items, others = []) => {
  const me = { position: { distanceTo: () => 0 } };
  const near = { position: { distanceTo: () => 3 } };
  return { health, inventory: { items: () => items.map((name) => ({ name })) }, entity: me,
    entities: Object.fromEntries(others.map((n, i) => [i, { ...near, name: n, type: "hostile" }])) };
};
const zombie = { name: "zombie", position: { distanceTo: () => 3 } };

test("arme : la meilleure épée, sinon une hache", () => {
  assert.equal(weapon(fakeBot(20, ["stone_sword", "iron_sword", "diamond_axe"])).name, "iron_sword");
  assert.equal(weapon(fakeBot(20, ["wooden_axe"])).name, "wooden_axe");
  assert.equal(weapon(fakeBot(20, ["dirt"])), null);
});

test("combattre seulement s'il peut gagner", () => {
  assert.equal(canWin(fakeBot(20, []), zombie), true);
  assert.equal(canWin(fakeBot(10, []), zombie), false, "sans arme il faut 14 de vie");
  assert.equal(canWin(fakeBot(10, ["iron_sword"]), zombie), true);
  assert.equal(canWin(fakeBot(20, ["diamond_sword"]), { ...zombie, name: "creeper" }), false, "jamais un creeper");
  assert.equal(canWin(fakeBot(20, ["diamond_sword"], ["zombie", "skeleton"]), zombie), false, "pas contre un groupe");
});

const { usefulRecipes } = await import("./server.mjs");
test("recettes utiles : planches depuis les bûches, mais pas le charbon depuis un bloc de charbon", async () => {
  const registry = (await import("prismarine-registry")).default("26.2");
  const Recipe = (await import("prismarine-recipe")).default(registry).Recipe;
  const bot = { registry, recipesAll: (id) => Recipe.find(id, null) };
  const ctx = { stack: [] };
  const planks = usefulRecipes(bot, "oak_planks", ctx);
  assert.ok(planks.length > 0);
  assert.ok(planks.some((r) => r.delta.some((d) => registry.items[d.id].name === "oak_log")));
  assert.equal(usefulRecipes(bot, "coal", ctx).length, 0);
  assert.equal(usefulRecipes(bot, "raw_iron", ctx).length, 0);
  assert.ok(usefulRecipes(bot, "wooden_pickaxe", ctx).length > 0);
});
