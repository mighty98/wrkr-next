import { Hono } from "hono";

const books = new Hono();
books.get("/", (c) => c.json([]));
books.post("/:id/borrow", (c) => c.json({ ok: true }));

const app = new Hono().basePath("/api");
app.route("/books", books);
app.on(["PUT", "PATCH"], "/settings", (c) => c.text("saved"));
export default app;
