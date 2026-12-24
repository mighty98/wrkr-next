import Router from "@koa/router";

export const users = new Router();
users.get("/", async ctx => { ctx.body = []; });
users.get("/:id", show);
users.post("/", async ctx => { ctx.status = 201; });

async function show(ctx: any) {
  ctx.body = { id: ctx.params.id };
}
