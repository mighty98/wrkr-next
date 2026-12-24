// Who calls a method: the graph must link the exact member, never drop it because its class matches too.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildNerveGraph } from "../dist/runtime/nerve-graph.js";

test("a method's callers: through an injected service, and through this", async () => {
  const root = await mkdtemp(join(tmpdir(), "nerve-callers-"));
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "shop", version: "1.0.0", type: "module" }));
    await writeFile(join(root, "src/orders.service.ts"), `export class OrdersService {
  find(id: string) { return this.load(id); }
  remove(id: string) { return this.load(id); }
  private load(id: string) { return { id }; }
}
`);
    await writeFile(join(root, "src/orders.controller.ts"), `import { OrdersService } from "./orders.service";
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}
  show(id: string) { return this.orders.find(id); }
}
`);
    const graph = await buildNerveGraph(root, ["src/orders.service.ts"], []);
    const name = new Map(graph.nodes.map((node) => [node.id, node.name]));
    const callers = (symbol) => graph.edges.filter((edge) => edge.kind === "references" && name.get(edge.from) === symbol).map((edge) => name.get(edge.to)).sort();
    assert.deepEqual(callers("src/orders.service.ts#OrdersService.find"), ["src/orders.controller.ts#OrdersController.show"]);
    assert.deepEqual(callers("src/orders.service.ts#OrdersService.load"), ["src/orders.service.ts#OrdersService.find", "src/orders.service.ts#OrdersService.remove"]);
    assert.deepEqual(callers("src/orders.service.ts#OrdersService.remove"), [], "nobody calls remove");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
