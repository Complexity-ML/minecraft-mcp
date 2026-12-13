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
