import type { FastifyInstance } from "fastify";

export default async function itemRoutes(fastify: FastifyInstance) {
  fastify.get("/", async () => []);
  fastify.delete("/:id", async () => ({ deleted: true }));
}
