import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import Fastify from "fastify";

const source = (file) => readFile(new URL(`../src/modules/ozon/${file}.js`, import.meta.url), "utf8");
const moduleUrl = (code) => JSON.stringify(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
const fixture = "ozonSessionPersistenceFixture";
const db = moduleUrl(`export const supabase = new Proxy({}, {
  get: (_, property) => globalThis.${fixture}.db[property],
});`);
const provider = moduleUrl(`export const createOzonClient = (...args) => globalThis.${fixture}.client(...args);`);
const service = moduleUrl((await source("ozonService"))
  .replace('"../../lib/supabase.js"', db)
  .replace('"./ozonClient.js"', provider));
const sessions = moduleUrl((await source("ozonSessions"))
  .replace('"../../lib/supabase.js"', db)
  .replace("formatToParts(new Date())", 'formatToParts(new Date("2026-12-10T21:30:00Z"))'));
const routesUrl = JSON.parse(moduleUrl((await source("ozonRoutes"))
  .replace('"./ozonService.js"', service)
  .replace('"./ozonSessions.js"', sessions)
  .replace('"./ozonSchemas.js"', moduleUrl(await source("ozonSchemas")))));
const { default: routes } = await import(routesUrl);

const priorWriteId = "00000000-0000-4000-8000-000000000001";
const posting = {
  scanit: "ABC1234", status: "awaiting_deliver", order_id: 23, order_number: "23", posting_number: "23-1",
  products: [{ sku: 170, quantity: 1 }, { sku: 171, offer_id: "unmapped", quantity: 2 }],
};
const singleton = {
  id: 1, updated_at: "2026-12-10T21:30:30Z", shops: [{ shop: "fixture-shop", orders: [posting] }],
};
const success = (status) => ({ data: { status, session: singleton }, error: null });

async function setup(t, responses, { firstDailyWrite = false } = {}) {
  const events = [];
  const calls = [];
  const rows = {
    production_sessions: firstDailyWrite ? null : { last_write_id: priorWriteId },
    shops: [{ code: "fixture-shop" }],
    shop_products: [{ sku: 170, perfume_id: 8, volume_ml: 50 }],
    perfumes: [{ id: 8, name: "Fixture perfume" }],
    ozon_session: singleton,
  };

  globalThis[fixture] = {
    db: {
      from(table) {
        assert.ok(Object.hasOwn(rows, table));
        events.push(table);
        const result = { data: rows[table], error: null };
        return {
          select() { return this; },
          eq(column, value) {
            if (table === "production_sessions") {
              assert.equal(value, { source: "ozon_fbs", session_date: "2026-12-11" }[column]);
            }
            if (table === "ozon_session") assert.deepEqual([column, value], ["id", 1]);
            return this;
          },
          in(column, values) {
            if (table === "shop_products") assert.deepEqual([column, values], ["sku", ["170", "171"]]);
            if (table === "perfumes") assert.deepEqual([column, values], ["id", [8]]);
            return Promise.resolve(result);
          },
          maybeSingle() { return this; },
          single() { return Promise.resolve(result); },
          abortSignal() { return Promise.resolve(result); },
          then(resolve, reject) { return Promise.resolve(result).then(resolve, reject); },
        };
      },
      rpc(name, args) {
        assert.equal(name, "save_ozon_production_session_v1");
        calls.push(structuredClone(args));
        events.push("rpc");
        assert.ok(responses.length, "Unexpected extra RPC call");
        return { abortSignal: async () => responses.shift() };
      },
    },
    client(shop) {
      assert.equal(shop, "fixture-shop");
      return {
        async post() {
          events.push("ozon");
          return { postings: [posting], has_next: false };
        },
      };
    },
  };
  const app = Fastify();
  app.register(routes, { prefix: "/ozon" });
  t.after(async () => {
    await app.close();
    delete globalThis[fixture];
  });
  return { app, calls, events };
}

test("session creation uses the Moscow date and returns the legacy 201 payload", async (t) => {
  const { app, calls, events } = await setup(t, [success("saved")]);
  const response = await app.inject({ method: "POST", url: "/ozon/session" });

  assert.equal(response.statusCode, 201);
  assert.deepEqual(response.json(), singleton);
  assert.deepEqual(events, ["production_sessions", "shops", "ozon", "shop_products", "perfumes", "rpc"]);
  const { p_write_id: writeId, ...args } = calls[0];
  assert.match(writeId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(args, {
    p_session_date: "2026-12-11",
    p_expected_write_id: priorWriteId,
    p_raw_shops: singleton.shops,
    p_perfume_by_sku: { 170: { perfumeId: 8, name: "Fixture perfume", volumeMl: 50 } },
  });
});

test("a lost response retries the same RPC arguments and returns a replay as 201", async (t) => {
  const { app, calls, events } = await setup(t, [
    { error: { message: "response lost" }, status: 0 },
    success("replayed"),
  ], { firstDailyWrite: true });
  const response = await app.inject({ method: "POST", url: "/ozon/session" });

  assert.equal(response.statusCode, 201);
  assert.deepEqual(response.json(), singleton);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].p_expected_write_id, null);
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(events, ["production_sessions", "shops", "ozon", "shop_products", "perfumes", "rpc", "rpc"]);
});

test("a stale write returns the existing error format and never rebases", async (t) => {
  const { app, calls } = await setup(t, [{ data: { status: "stale" }, error: null }]);
  const response = await app.inject({ method: "POST", url: "/ozon/session" });

  assert.equal(response.statusCode, 409);
  assert.deepEqual(response.json(), { error: "Ozon session changed or the production date rolled over" });
  assert.equal(calls.length, 1);
});

test("a permanent database error fails without retrying", async (t) => {
  const { app, calls } = await setup(t, [{ status: 400, error: { code: "22023" } }]);
  const response = await app.inject({ method: "POST", url: "/ozon/session" });

  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.json(), { error: "Failed to save Ozon session" });
  assert.equal(calls.length, 1);
});

test("existing session reads still return the singleton", async (t) => {
  const { app, events } = await setup(t, []);
  const response = await app.inject({ method: "GET", url: "/ozon/session" });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), singleton);
  assert.deepEqual(events, ["ozon_session"]);
});

test("the shared SKU lookup preserves mapped and unmapped packaging output", async (t) => {
  const { app, events } = await setup(t, []);
  const response = await app.inject({ method: "GET", url: "/ozon/packaging" });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().orders[0].products, [
    { sku: "170", name: "Fixture perfume", volume: 50, quantity: 1, unknown: false },
    { sku: "171", name: "unmapped", volume: null, quantity: 2, unknown: true },
  ]);
  assert.deepEqual(events, ["ozon_session", "shop_products", "perfumes"]);
});
