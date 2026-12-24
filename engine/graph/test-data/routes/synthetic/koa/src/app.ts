import Koa from "koa";
import Router from "@koa/router";
import { users } from "./users";

const app = new Koa();
const api = new Router({ prefix: "/api" });
api.get("/health", ctx => { ctx.body = { ok: true }; });
api.use("/users", users.routes(), users.allowedMethods());
app.use(api.routes());
