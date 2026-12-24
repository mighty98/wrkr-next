import Fastify from "fastify";
import itemRoutes from "./items";

const server = Fastify();
server.get("/ping", async () => "pong");
server.register(itemRoutes, { prefix: "/v1/items" });
server.register(async (instance) => {
  instance.route({ method: ["GET", "HEAD"], url: "/status", handler: async () => ({ up: true }) });
}, { prefix: "/admin" });
