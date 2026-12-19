/**
 * 小豬銀行雲端帳本的對外入口（Cloudflare Worker + Durable Object）。
 *
 * 全家只有一本帳，放在同一個 Durable Object 裡：請求一筆一筆排隊處理，
 * 資料存在它內建的 SQLite。規則在 core.mjs，驗算與寫入在 store.mjs。
 */
import { DurableObject } from "cloudflare:workers";
import { LedgerStore } from "./store.mjs";

const MAX_BODY = 2000000;

function corsOrigin(request, env) {
  const origin = request.headers.get("Origin") || "";
  if (!origin) return "";
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.indexOf(origin) >= 0) return origin;
  if (env.DEV_ORIGINS === "1" && /^http:\/\/(localhost|127\.0\.0\.1)(:[0-9]+)?$/.test(origin)) return origin;
  return "";
}

function reply(status, body, origin) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  return new Response(JSON.stringify(body), { status: status, headers: headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = corsOrigin(request, env);
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: origin ? {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Op-Id",
          "Access-Control-Max-Age": "86400",
          "Vary": "Origin",
        } : {},
      });
    }
    if (!url.pathname.startsWith("/api/")) return reply(404, { error: "not_found", message: "找不到這個 API" }, origin);
    if (["GET", "POST", "PUT"].indexOf(request.method) < 0) {
      return reply(405, { error: "method_not_allowed", message: "不支援的方法" }, origin);
    }
    let body = {};
    if (request.method !== "GET") {
      const text = await request.text();
      if (text.length > MAX_BODY) return reply(413, { error: "too_large", message: "資料太大" }, origin);
      if (text) {
        try { body = JSON.parse(text); } catch (err) { return reply(400, { error: "invalid_json", message: "JSON 格式不正確" }, origin); }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return reply(400, { error: "invalid_json", message: "JSON 格式不正確" }, origin);
        }
      }
    }
    const auth = request.headers.get("Authorization") || "";
    const key = /^Bearer [A-Za-z0-9_-]{8,128}$/.test(auth) ? auth.slice(7) : "";
    const stub = env.LEDGER.get(env.LEDGER.idFromName("family"));
    const res = await stub.handle({
      method: request.method,
      path: url.pathname + url.search,
      key: key,
      body: body,
      opId: request.headers.get("X-Op-Id") || "",
    });
    return reply(res.status, res.body, origin);
  },
};

export class PiggyLedger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    this.store = new LedgerStore({
      all: (query, ...params) => sql.exec(query, ...params).toArray(),
      run: (query, ...params) => { sql.exec(query, ...params); },
      tx: (fn) => ctx.storage.transactionSync(fn),
    }, {
      pages: String(env.PAGES_BASE || "").replace(/\/$/, ""),
      exchangePageVersion: String(env.EXCHANGE_PAGE_VERSION || "1"),
      inviteTokenHash: String(env.INVITE_TOKEN_HASH || ""),
      migrationOpen: env.MIGRATION_OPEN !== "0",
      maxChildren: Number(env.MAX_CHILDREN || 40),
      log: (...args) => console.log(...args),
    });
  }

  handle(req) {
    return this.store.request(req);
  }
}
