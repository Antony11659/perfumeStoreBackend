import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import Fastify from "fastify";
import swagger from "@fastify/swagger";
import { createClient } from "@supabase/supabase-js";
import websiteAuthRoutes from "../src/modules/website/websiteAuthRoutes.js";
import { websiteCustomerBearer } from "../src/modules/website/websiteAuthSchemas.js";

const endpoint = "/website/customer/orders";
const owner = "10000000-0000-4000-8000-000000000001";
const other = "10000000-0000-4000-8000-000000000002";
const token = () => randomBytes(32).toString("base64url");
const digest = (value) => "\\x" + createHash("sha256").update(Buffer.from(value, "base64url")).digest("hex");

async function fixture(t) {
  const active = token();
  const otherActive = token();
  const expired = token();
  const revoked = token();
  const later = "2099-12-03T10:00:00Z";
  const sessions = [
    { token_hash: digest(active), customer_id: owner, revoked_at: null, expires_at: later },
    { token_hash: digest(otherActive), customer_id: other, revoked_at: null, expires_at: later },
    { token_hash: digest(expired), customer_id: owner, revoked_at: null, expires_at: "2020-01-01T00:00:00Z" },
    { token_hash: digest(revoked), customer_id: owner, revoked_at: later, expires_at: later },
  ];
  const createOrder = (id, ownerId, createdAt) => ({
    id, owner_customer_id: ownerId, customer_id: owner, phone: "PRIVATE_RECEIPT_PHONE",
    order_number: "WEB-" + id, created_at: createdAt, status: "paid", payment_state: "confirmed",
    subtotal: 100, delivery_price: 50, total: 150, ozon_payment_id: "PRIVATE_PAYMENT",
    items: [{
      variant_id: 91, volume_ml: null, quantity: 2, unit_price: 50, line_total: 100,
      variant: { volume_ml: 5, perfume: { name: "Fixture", brand: { name: "Fixture Brand" },
        images: [{ image_url: "https://images.fixture.invalid/product.webp", storage_key: "PRIVATE_IMAGE_KEY" }] } },
    }],
    deliveries: [{
      provider: "ozon", delivery_type: "pickup", status: "created",
      creation_state: id === 10 ? "created" : "unknown",
      delivery_point_name: "Pickup", delivery_point_address: "Pickup address",
      estimated_delivery_days: 3, delivery_cost: 21, insurance_cost: 4, creation_body: "PRIVATE_DELIVERY_BODY",
    }],
  });
  const orders = [
    createOrder(10, owner, "2026-12-03T10:00:00Z"),
    { ...createOrder(9, owner, "2026-12-03T10:00:00Z"), deliveries: [], items: [
      { variant_id: 92, quantity: 1, unit_price: 100, line_total: 100, variant: null },
    ] },
    createOrder(11, owner, "2026-12-02T10:00:00Z"),
    createOrder(12, other, "2026-12-03T10:00:00Z"),
    createOrder(13, null, "2026-12-03T10:00:00Z"),
  ];
  // The owner placed this order for a recipient associated with a different customer.
  orders[0].customer_id = other;
  const calls = [];
  const fail = new Set();
  const db = createClient("https://orders.fixture.invalid", "fixture-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      async fetch(input, options) {
        const url = new URL(input);
        const params = url.searchParams;
        const table = url.pathname.split("/").at(-1);
        calls.push({ table, params });
        assert.equal(options.method, "GET");
        if (fail.has(table)) return Response.json({ message: "PRIVATE_DB_REASON" }, { status: 500 });
        if (table === "customer_sessions") {
          assert.equal(params.get("revoked_at"), "is.null");
          assert.equal(params.get("expires_at"), "gt.now");
          return Response.json(sessions.filter((row) =>
            params.get("token_hash") === "eq." + row.token_hash &&
            row.revoked_at === null && Date.parse(row.expires_at) > Date.parse("2026-12-03T00:00:00Z")));
        }
        assert.equal(table, "website_orders");
        assert.match(params.get("owner_customer_id"), /^eq\./);
        assert.equal(params.has("customer_id"), false);
        assert.equal(params.has("phone"), false);
        assert.doesNotMatch(params.get("select"), /\*|phone|customer_id|ozon_payment_id|delivery_cost|insurance_cost|creation_body|storage_key/);
        assert.equal(params.get("items.variant.perfume.images.limit"), "1");
        const visible = orders.filter((row) => params.get("owner_customer_id") === "eq." + row.owner_customer_id);
        if (params.has("id")) return Response.json(visible.filter((row) => params.get("id") === "eq." + row.id));
        assert.equal(params.get("order"), "created_at.desc.nullslast,id.desc");
        visible.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
        const offset = Number(params.get("offset"));
        if (offset >= visible.length) return Response.json({ code: "PGRST103" }, { status: 416 });
        return Response.json(visible.slice(offset, offset + Number(params.get("limit"))));
      },
    },
  });
  const app = Fastify();
  t.after(() => app.close());
  await app.register(swagger, { openapi: { info: { title: "Test", version: "1" },
    components: { securitySchemes: { websiteCustomerBearer } } } });
  await app.register(websiteAuthRoutes, { prefix: "/website", db, config: {} });
  await app.ready();
  const get = (suffix = "", bearer = active) => app.inject({
    url: endpoint + suffix,
    headers: bearer === null ? {} : { authorization: "Bearer " + bearer },
  });
  return { app, get, calls, fail, active, otherActive, expired, revoked };
}

test("lists only owned orders, newest first, with bounded pagination and historical prices", async (t) => {
  const { get, calls } = await fixture(t);
  const response = await get("?pageSize=2");
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.doesNotMatch(response.body, /PRIVATE/);
  const { orders, page, pageSize, hasMore } = response.json();
  assert.deepEqual({ page, pageSize, hasMore }, { page: 1, pageSize: 2, hasMore: true });
  assert.deepEqual(orders.map((order) => order.id), [10, 9]);
  assert.equal(orders[0].paymentState, "confirmed");
  assert.equal(orders[0].total, 150);
  assert.deepEqual(orders[0].items, [{
    variantId: 91, name: "Fixture", brand: "Fixture Brand",
    imageUrl: "https://images.fixture.invalid/product.webp", volumeMl: 5, quantity: 2, unitPrice: 50, lineTotal: 100,
  }]);
  assert.deepEqual(orders[0].deliveries, [{
    provider: "ozon", type: "pickup", status: "created",
    shipmentRegistered: true,
    pickupPointName: "Pickup", pickupPointAddress: "Pickup address", estimatedDeliveryDays: 3,
  }]);
  assert.equal(orders[1].items[0].name, null);
  assert.deepEqual(orders[1].deliveries, []);
  const next = (await get("?page=2&pageSize=2")).json();
  assert.deepEqual(next.orders.map((order) => order.id), [11]);
  assert.equal(next.orders[0].deliveries[0].shipmentRegistered, false);
  assert.equal(next.hasMore, false);
  assert.deepEqual((await get("?page=3&pageSize=2")).json(), { orders: [], page: 3, pageSize: 2, hasMore: false });
  assert.equal((await get()).json().pageSize, 20);
  for (const suffix of ["?page=0", "?page=1001", "?pageSize=51", "?pageSize=1.5"]) {
    assert.equal((await get(suffix)).statusCode, 400);
  }
  assert.deepEqual(calls.filter(({ table }) => table === "website_orders").map(({ params }) => params.get("limit")), ["3", "3", "3", "21"]);
});

test("looks up details by validated session owner and makes guest, foreign and missing orders indistinguishable", async (t) => {
  const { get, otherActive, calls } = await fixture(t);
  const own = await get("/10");
  assert.equal(own.statusCode, 200, own.body);
  assert.equal(own.json().order.id, 10);
  assert.equal(own.json().order.deliveries[0].shipmentRegistered, true);
  for (const id of [12, 13, 999]) {
    const inaccessible = await get("/" + id);
    assert.equal(inaccessible.statusCode, 404);
    assert.deepEqual(inaccessible.json(), { code: "ORDER_NOT_FOUND", message: "Order not found." });
  }
  assert.equal((await get("/12", otherActive)).json().order.id, 12);
  assert.equal((await get("/10", otherActive)).statusCode, 404);
  assert.equal((await get("/9007199254740992")).statusCode, 400);
  assert.deepEqual(calls.filter(({ table }) => table === "website_orders").map(({ params }) => params.get("owner_customer_id")),
    [owner, owner, owner, owner, other, other].map((id) => "eq." + id));
});

test("rejects unauthorized sessions, fails closed on database errors, and documents both routes", async (t) => {
  const { app, get, calls, fail, expired, revoked } = await fixture(t);
  for (const bearer of [null, "malformed", token(), expired, revoked]) {
    for (const suffix of ["", "/10"]) {
      const response = await get(suffix, bearer);
      assert.equal(response.statusCode, 401);
      assert.equal(response.headers["www-authenticate"], "Bearer");
      assert.equal(response.headers["cache-control"], "no-store");
    }
  }
  assert.ok(calls.every(({ table }) => table === "customer_sessions"));
  fail.add("customer_sessions");
  assert.equal((await get()).statusCode, 503);
  assert.ok(calls.every(({ table }) => table === "customer_sessions"));
  fail.delete("customer_sessions");
  fail.add("website_orders");
  const unavailable = await get("/10");
  assert.equal(unavailable.statusCode, 503);
  assert.doesNotMatch(unavailable.body, /PRIVATE_DB_REASON/);
  const paths = app.swagger().paths;
  for (const pathname of [endpoint, endpoint + "/{orderId}"]) {
    const operation = paths[pathname].get;
    assert.deepEqual(operation.security, [{ websiteCustomerBearer: [] }]);
    for (const code of [200, 400, 401, 503]) assert.ok(operation.responses[code]);
  }
  assert.ok(paths[endpoint + "/{orderId}"].get.responses[404]);
  assert.deepEqual(paths[endpoint].get.parameters.map(({ name }) => name), ["page", "pageSize"]);
});
