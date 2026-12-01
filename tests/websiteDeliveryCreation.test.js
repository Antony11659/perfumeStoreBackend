import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import Fastify from "fastify";
import swagger from "@fastify/swagger";

const modules = new URL("../src/modules/", import.meta.url);
const source = (path) => readFile(new URL(path, modules), "utf8");
const moduleUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
const business = moduleUrl(`
  const process = { env: { OZON_DELIVERY_CLIENT_ID: "fixture-id", OZON_DELIVERY_CLIENT_SECRET: "fixture-secret" } };
  ${await source("delivery/ozon/ozonDeliveryService.js")}
`);
const serviceSource = (await source("website/websiteDeliveryCreationService.js"))
  .replace('import { supabase } from "../../lib/supabase.js";',
    'const supabase = new Proxy({}, { get: (_, key) => globalThis.shipmentFixture[key] });')
  .replace('"../delivery/ozon/ozonDeliveryService.js"', JSON.stringify(business));
const routeSource = await source("website/websiteDeliveryCreationRoutes.js");
function route(enabled, approvedVariants) {
  const service = moduleUrl(`
    const process = { env: { OZON_WEBSITE_STANDARD_PARCEL_VARIANT_IDS: ${JSON.stringify(approvedVariants)} } };
    ${serviceSource}
  `);
  return import(moduleUrl(`
    const process = { env: { WEBSITE_OZON_DELIVERY_CREATION_ENABLED: ${JSON.stringify(enabled)},
      WEBSITE_OZON_DELIVERY_ADMIN_KEY: "fixture-operator-key" } };
    ${routeSource.replace('"./websiteDeliveryCreationService.js"', JSON.stringify(service))}
  `));
}

const expectedDimensions = { weight_g: 60, length_mm: 100, width_mm: 50, height_mm: 20 };
const snapshotCheckoutAmounts = {
  estimated_delivery_cost: { amount: "94.25", currency_code: "RUB" },
  estimated_insurance_cost: { amount: "10.00", currency_code: "RUB" },
};

await test("website delivery calculation uses the standard parcel for availability and checkout", async (t) => {
  const checkout = moduleUrl((await source("website/websiteDeliveryService.js"))
    .replace('"../delivery/ozon/ozonDeliveryService.js"', JSON.stringify(business)));
  const { calculateWebsiteOzonDelivery } = await import(checkout);
  const { OZON_DEFAULT_PARCEL_DIMENSIONS, OZON_STANDARD_PARCEL_DESCRIPTION } = await import(business);
  assert.deepEqual(OZON_DEFAULT_PARCEL_DIMENSIONS, expectedDimensions);
  assert.equal(OZON_STANDARD_PARCEL_DESCRIPTION, "Perfume");
  const paths = [];
  const cutoff = "2099-01-01T00:00:00Z";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "https://xapi.ozon.ru/oauth/token") return Response.json({ access_token: "fixture-bearer" });
    assert.equal(new URL(url).origin, "https://api-delivery.ozon.ru");
    const path = new URL(url).pathname;
    paths.push(path);
    if (path === "/v1/delivery/check-client") return Response.json({ can_be_delivered: true });
    if (path === "/v1/delivery-point/info") {
      return Response.json({ delivery_points: [{ is_active: true, name: "Fixture pickup point" }] });
    }
    assert.deepEqual(JSON.parse(options.body).postings[0].dimensions, expectedDimensions);
    if (path === "/v1/delivery-point/check-availability") return Response.json({ results: [{}] });
    assert.equal(path, "/v1/order/checkout");
    return Response.json({ results: [{ posting: {
      estimated_delivery_cost: { amount: "123.45" },
      estimated_insurance_cost: { amount: "2.00" },
      estimated_delivery_days: 2,
      cutoff_at: cutoff,
    } }] });
  });
  const quote = await calculateWebsiteOzonDelivery({
    phone: "+79990000000", deliveryPointId: "12345", declaredValue: 150.20,
  });
  assert.deepEqual(paths, [
    "/v1/delivery/check-client", "/v1/delivery-point/info",
    "/v1/delivery-point/check-availability", "/v1/order/checkout",
  ]);
  assert.equal(quote.deliveryPointId, "12345");
  assert.equal(quote.deliveryCost, 123.45);
  assert.equal(quote.insuranceCost, 2);
  assert.equal(quote.customerDeliveryPrice, 0);
  assert.equal(quote.cutoffAt, cutoff);
});

function success(payload) {
  return Response.json({
    order_number: "ozon-order",
    order_external_id: payload.order_external_id,
    postings: [{
      request_id: 1, posting_number: "ozon-posting",
      posting_external_id: payload.postings[0].posting_external_id,
      estimated_delivery_days: 2, cutoff_at: payload.postings[0].cutoff_at,
    }],
  });
}

async function setup(t, {
  enabled = "true", orderFields = {}, deliveryFields = {}, onOAuth, onCheckout, onCreate, rejectSave, rejectClaim,
  approvedVariants = "42", items = [{ variant_id: "42", quantity: 1, unit_price: "150.20", line_total: "150.20" }],
  automatic = false, snapshot = false, snapshotPolling = false,
} = {}) {
  const order = {
    id: automatic ? "11" : 11, order_number: "LDP-SYNTHETIC", status: "paid", payment_state: "confirmed",
    customer_name: "Synthetic recipient", phone: "+7 (999) 000-00-00", subtotal: "150.20",
    ...orderFields,
  };
  const saved = {
    provider: "ozon", delivery_type: "pvz", delivery_point_id: "12345",
    cutoff_at: new Date(Date.now() + 3600000).toISOString(), status: "calculated",
    parcel: null,
    external_order_number: null, external_posting_number: null, creation_state: null,
    ...deliveryFields,
  };
  const calls = [];
  const claimKeys = [];
  const creates = [];
  const checked = [];
  const reads = [];
  const finished = [];
  let leaseToken;
  globalThis.shipmentFixture = {
    from(table) {
      return {
        select() {
          reads.push(table);
          return { eq(column, id) {
            assert.equal(id, order.id);
            assert.equal(column, table === "website_orders" ? "id" : "order_id");
            return { abortSignal() {
              if (table === "website_order_items") {
                return Promise.resolve({ data: items, error: null });
              }
              assert.ok(["website_orders", "website_order_deliveries"].includes(table));
              return { async maybeSingle() { return { data: { ...(table === "website_orders" ? order : saved) }, error: null }; } };
            } };
          } };
        },
        update(fields) {
          assert.equal(table, "website_order_deliveries");
          const filters = {};
          const query = {
            eq(name, value) { filters[name] = value; return query; },
            select() { return query; },
            abortSignal() { return query; },
            async maybeSingle() {
              assert.deepEqual(filters, { order_id: order.id, creation_key: saved.creation_key, creation_state: "creating",
                ...(automatic && { creation_updated_at: saved.creation_updated_at }) });
              if (rejectSave) return { data: null, error: { code: "fixture-write-failed" } };
              Object.assign(saved, fields);
              return { data: { creation_key: saved.creation_key }, error: null };
            },
          };
          return query;
        },
      };
    },
    rpc(name, args) {
      if (name === "claim_website_delivery_job_v1" || name === "claim_website_delivery_job_v2") {
        assert.ok(automatic);
        assert.equal(name, snapshot || snapshotPolling ? "claim_website_delivery_job_v2" : "claim_website_delivery_job_v1");
        assert.equal(leaseToken, undefined);
        leaseToken = args.p_lease_token;
        return { async abortSignal() {
          return { data: [{ order_id: order.id, shipment_mode: snapshot ? "snapshot" : "pilot" }], error: null };
        } };
      }
      assert.equal(args.p_order_id, order.id);
      if (automatic) assert.equal(args.p_lease_token, leaseToken);
      if (name === "finish_website_delivery_job_v1") {
        finished.push(args.p_reason);
        const data = saved.creation_state === "created" ? "completed" :
          ["CREATE_OUTCOME_UNKNOWN", "SHIPMENT_CONFLICT", "CUTOFF_EXPIRED", "MERCHANT_QUOTE_CHANGED"].includes(args.p_reason)
            ? "blocked" : "failed";
        return { async abortSignal() { return { data, error: null }; } };
      }
      assert.equal(name, snapshot ? (automatic ? "claim_website_delivery_for_job_v2" : "claim_website_delivery_creation_v2") :
        automatic ? "claim_website_delivery_for_job_v1" : "claim_website_delivery_creation_v1");
      if (snapshot && automatic) assert.deepEqual(args.p_approved_profiles, workerProfiles);
      return { async abortSignal() {
        calls.push("claim");
        if (rejectClaim) return { data: null, error: { code: "fixture-claim-missing" } };
        const previous = saved.creation_state;
        if (args.p_retry ? !["unknown", "retryable"].includes(previous) : previous !== null) {
          return { data: [], error: null };
        }
        if (args.p_retry) {
          assert.equal(args.p_key, saved.creation_key);
          assert.equal(args.p_body, saved.creation_body);
        } else {
          const { dimensions, description } = JSON.parse(args.p_body).postings[0];
          saved.parcel = { ...dimensions, description };
        }
        claimKeys.push(args.p_key);
        Object.assign(saved, { creation_state: "creating", creation_key: args.p_key, creation_body: args.p_body });
        const claimedAt = automatic ? new Date().toISOString() : undefined;
        if (automatic) saved.creation_updated_at = claimedAt;
        return { data: [{ creation_key: saved.creation_key, creation_body: saved.creation_body,
          previous_state: previous, claimed_at: claimedAt }], error: null };
      } };
    },
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const path = new URL(url).pathname;
    assert.ok(options.signal instanceof AbortSignal);
    const payload = JSON.parse(options.body);
    if (url === "https://xapi.ozon.ru/oauth/token") {
      return onOAuth?.() ?? Response.json({ access_token: "fixture-bearer" });
    }
    assert.equal(new URL(url).origin, "https://api-delivery.ozon.ru");
    assert.equal(options.headers.Authorization, "Bearer fixture-bearer");
    if (path === "/v1/order/checkout") {
      assert.equal(saved.creation_state, "creating");
      assert.deepEqual(saved.parcel, {
        ...(snapshot ? saved.checkout_parcel_snapshot.dimensions : expectedDimensions), description: "Perfume",
      });
      calls.push("checkout");
      checked.push(payload);
      return onCheckout?.() ?? Response.json({ results: [{ request_id: 1, posting: snapshot ? snapshotCheckoutAmounts : {} }] });
    }
    assert.equal(path, "/v1/order/create");
    calls.push("create");
    creates.push({ url, method: options.method, body: options.body, headers: options.headers });
    return onCreate ? onCreate(payload, creates.length) : success(payload);
  });
  const app = Fastify();
  t.after(async () => { await app.close(); delete globalThis.shipmentFixture; });
  await app.register(swagger, { openapi: { info: { title: "Fixture", version: "1" } } });
  await app.register((await route(enabled, approvedVariants)).default);
  await app.ready();
  const request = (body = {}, key = "fixture-operator-key", orderId = "11") => app.inject({
    method: "POST", url: `/website/orders/${orderId}/delivery/create`,
    headers: { "x-website-delivery-admin-key": key }, payload: body,
  });
  const { createWebsiteDeliveryOrderFromSnapshots } = await import(moduleUrl(`
    const process = { env: {} };
    ${serviceSource}
  `));
  const createFromSnapshots = (retry) => createWebsiteDeliveryOrderFromSnapshots(order.id, retry);
  return { app, request, saved, creates, checked, calls, claimKeys, order, finished, createFromSnapshots, reads };
}

const preciseCutoff = "2099-01-01T12:00:00.123456+03:00";

function snapshotOptions(dimensions = expectedDimensions, allocation = [{ variantId: 1598, quantity: 1, volumeMl: 3 }]) {
  const items = allocation.flatMap(({ variantId, quantity }) => Array.from({ length: quantity }, () => ({
    variant_id: String(variantId), quantity: 1, unit_price: "150.20", line_total: "150.20",
  })));
  const subtotal = (items.length * 150.20).toFixed(2);
  return {
    snapshot: true, items,
    orderFields: { subtotal, total: subtotal, delivery_price: "0.00" },
    deliveryFields: {
      cutoff_at: "2099-01-01T09:00:00.123456+00:00",
      checkout_parcel_snapshot: { version: 2, items: allocation, dimensions },
      quote_snapshot: {
        version: 1, shipmentMethodId: "1020005033142790", pickupPointId: "12345", currencyCode: "RUB",
        declaredValue: subtotal, deliveryCost: "94.25", insuranceCost: "10.00", customerDeliveryPrice: "0.00",
        estimatedDeliveryDays: 2, quotedAt: "2098-12-31T12:00:00Z", cutoffAt: preciseCutoff,
      },
    },
  };
}

for (const [dimensions, items] of [
  [expectedDimensions, [{ variantId: 1598, quantity: 1, volumeMl: 3 }]],
  [{ length_mm: 200, width_mm: 60, height_mm: 80, weight_g: 160 }, [
    { variantId: 1598, quantity: 1, volumeMl: 3 }, { variantId: 1599, quantity: 2, volumeMl: 50 },
  ]],
  [{ length_mm: 400, width_mm: 100, height_mm: 120, weight_g: 260 }, [
    { variantId: 1599, quantity: 5, volumeMl: 50 },
  ]],
]) {
  await test(`staged creation uses the saved ${dimensions.length_mm} mm box without reading current catalog data`, async (t) => {
    const f = await setup(t, snapshotOptions(dimensions, items));
    assert.deepEqual(await f.createFromSnapshots(), { orderNumber: "ozon-order", postingNumber: "ozon-posting" });
    assert.deepEqual(f.reads, ["website_orders", "website_order_deliveries", "website_order_items"]);
    assert.deepEqual(f.calls, ["claim", "checkout", "create"]);
    const create = JSON.parse(f.creates[0].body);
    assert.equal(create.postings.length, 1);
    const [{ description, posting_external_id, ...preflight }] = create.postings;
    assert.equal(posting_external_id, "LDP-SYNTHETIC-1");
    assert.deepEqual(f.checked[0].postings, [preflight]);
    assert.deepEqual(preflight.dimensions, dimensions);
    assert.equal(preflight.cutoff_at, preciseCutoff);
    assert.equal(preflight.declared_value.amount, f.order.subtotal);
    assert.equal(preflight.shipment_method_id, 1020005033142790);
    assert.equal(f.saved.creation_state, "created");
  });
}

for (const [name, mutate] of [
  ["missing parcel", (o) => delete o.deliveryFields.checkout_parcel_snapshot],
  ["missing quote", (o) => delete o.deliveryFields.quote_snapshot],
  ["unsupported parcel version", (o) => { o.deliveryFields.checkout_parcel_snapshot.version = 1; }],
  ["unsupported quote version", (o) => { o.deliveryFields.quote_snapshot.version = 2; }],
  ["malformed dimensions", (o) => { o.deliveryFields.checkout_parcel_snapshot.dimensions = { weight_g: 60 }; }],
  ["mismatched allocation", (o) => { o.deliveryFields.checkout_parcel_snapshot.items[0].quantity = 2; }],
  ["wrong declared value", (o) => { o.deliveryFields.quote_snapshot.declaredValue = "151.20"; }],
  ["wrong merchant method", (o) => { o.deliveryFields.quote_snapshot.shipmentMethodId = "1"; }],
  ["wrong pickup point", (o) => { o.deliveryFields.quote_snapshot.pickupPointId = "123"; }],
  ["wrong delivery type", (o) => { o.deliveryFields.delivery_type = "courier"; }],
  ["wrong provider", (o) => { o.deliveryFields.provider = "other"; }],
  ["expired cutoff", (o) => { o.deliveryFields.quote_snapshot.cutoffAt = "2001-01-01T00:00:00Z"; }],
  ["unpaid order", (o) => { o.orderFields.status = "new"; }],
]) {
  await test(`staged creation rejects ${name} before claim or Ozon`, async (t) => {
    const options = snapshotOptions();
    mutate(options);
    const f = await setup(t, options);
    await assert.rejects(f.createFromSnapshots(), { statusCode: 422 });
    assert.deepEqual(f.calls, []);
  });
}

for (const [label, fields, code] of [
  ["increased delivery", { estimated_delivery_cost: { amount: "95.25" } }, "MERCHANT_QUOTE_CHANGED"],
  ["offsetting costs", {
    estimated_delivery_cost: { amount: "95.25" }, estimated_insurance_cost: { amount: "9.00" },
  }, "MERCHANT_QUOTE_CHANGED"],
  ["missing cost", { estimated_delivery_cost: undefined }, "CHECKOUT_FAILED"],
  ["malformed insurance", { estimated_insurance_cost: { amount: "-5.00" } }, "CHECKOUT_FAILED"],
  ["expired preflight cutoff", { cutoff_at: "2001-01-01T00:00:00Z" }, "FULFILLMENT_BLOCKED"],
]) {
  await test(`snapshot preflight blocks dispatch for ${label}`, async (t) => {
    const f = await setup(t, {
      ...snapshotOptions(),
      onCheckout: () => Response.json({ results: [{ posting: { ...snapshotCheckoutAmounts, ...fields } }] }),
    });
    await assert.rejects(f.createFromSnapshots(), { code });
    assert.deepEqual(f.calls, ["claim", "checkout"]);
    assert.equal(f.saved.creation_state, "retryable");
    assert.equal(f.saved.creation_error, code === "MERCHANT_QUOTE_CHANGED" ? code : "CHECKOUT_FAILED");
    assert.equal(f.order.delivery_price, "0.00");
  });
}

await test("snapshot claims have one winner and recover only by exact replay of an unknown attempt", async (t) => {
  const f = await setup(t, {
    ...snapshotOptions(),
    onCreate(payload, attempts) {
      if (attempts === 1) throw new Error("fixture timeout");
      return success(payload);
    },
  });
  const outcomes = await Promise.allSettled([f.createFromSnapshots(), f.createFromSnapshots()]);
  assert.deepEqual(outcomes.map(({ reason }) => reason.code).sort(), ["CREATE_OUTCOME_UNKNOWN", "SHIPMENT_CONFLICT"]);
  assert.equal(f.saved.creation_state, "unknown");
  assert.equal(f.creates.length, 1);
  await f.createFromSnapshots(true);
  assert.equal(f.creates[0].body, f.creates[1].body);
  assert.equal(f.creates[0].headers["Idempotency-Key"], f.creates[1].headers["Idempotency-Key"]);
  assert.equal(f.saved.creation_state, "created");
});

await test("a failed retry preflight preserves the unknown snapshot outcome", async (t) => {
  let preflights = 0;
  const f = await setup(t, {
    ...snapshotOptions(),
    onCheckout: () => Response.json({ results: [{ posting: ++preflights === 1 ? snapshotCheckoutAmounts : {} }] }),
    onCreate() { throw new Error("fixture timeout"); },
  });
  await assert.rejects(f.createFromSnapshots(), { code: "CREATE_OUTCOME_UNKNOWN" });
  await assert.rejects(f.createFromSnapshots(true), { code: "CHECKOUT_FAILED" });
  assert.equal(f.saved.creation_state, "unknown");
  assert.equal(f.creates.length, 1);
});

await test("snapshot dispatch checks cutoff after OAuth, before sending create", async (t) => {
  let tokenRequests = 0;
  const f = await setup(t, {
    ...snapshotOptions(),
    onOAuth() {
      if (++tokenRequests === 2) t.mock.method(Date, "now", () => Date.parse(preciseCutoff) + 1);
    },
  });
  await assert.rejects(f.createFromSnapshots(), { code: "FULFILLMENT_BLOCKED" });
  assert.deepEqual(f.calls, ["claim", "checkout"]);
  assert.equal(f.saved.creation_state, "retryable");
  assert.equal(f.saved.creation_error, "CREATE_NOT_SENT");
});

await test("manual creation claims, checks matching checkout inputs, and saves linked Ozon references", async (t) => {
  const f = await setup(t);
  assert.equal(f.saved.parcel, null);
  const response = await f.request();
  assert.equal(response.statusCode, 201, response.body);
  assert.deepEqual(response.json(), { success: true, orderNumber: "ozon-order", postingNumber: "ozon-posting" });
  assert.deepEqual(f.calls, ["claim", "checkout", "create"]);
  const { body, headers } = f.creates[0];
  assert.match(headers["Idempotency-Key"], /^[0-9a-f-]{36}$/);
  assert.equal(headers["Idempotency-Key"], f.saved.creation_key);
  assert.equal(body, f.saved.creation_body);
  const payload = JSON.parse(body);
  const { posting_external_id, description, ...posting } = payload.postings[0];
  assert.equal(posting_external_id, "LDP-SYNTHETIC-1");
  assert.equal(description, "Perfume");
  assert.deepEqual(posting.dimensions, expectedDimensions);
  assert.deepEqual(f.saved.parcel, { ...expectedDimensions, description });
  assert.equal(payload.recipient.full_name, f.order.customer_name);
  assert.deepEqual(payload.delivery, { delivery_point: { delivery_point_id: 12345 } });
  assert.deepEqual(posting.declared_value, { amount: "150.20", currency_code: "RUB" });
  assert.equal(posting.shipment_method_id, (await import(business)).OZON_WEBSITE_SHIPMENT_METHOD_ID);
  assert.deepEqual(f.checked, [{
    recipient: { phone_number: "+79990000000" }, delivery: payload.delivery, postings: [posting],
  }]);
  assert.equal(f.saved.creation_state, "created");
  assert.equal(f.saved.external_order_number, "ozon-order");
  assert.equal(f.saved.external_posting_number, "ozon-posting");
  assert.equal((await f.request()).statusCode, 409);
  assert.equal(f.creates.length, 1);
  const docs = f.app.swagger().paths["/website/orders/{orderId}/delivery/create"].post;
  assert.ok(docs.parameters.some(({ name, required }) => name === "x-website-delivery-admin-key" && required));
  assert.ok(docs.requestBody && docs.responses[201] && docs.responses[409] && docs.responses[502]);
  assert.match(docs.responses[422].description, /standard parcel fit/);
});

for (const cutoff of [
  "2099-01-01T12:00:00.123Z",
  "2099-01-01T12:00:00.123456Z",
  "2099-01-01T12:00:00Z",
  "2099-01-01T15:00:00.123456+03:00",
]) {
  await test(`preserves cutoff ${cutoff} through claim, checkout, and create`, async (t) => {
    const f = await setup(t, { deliveryFields: { cutoff_at: cutoff } });
    const response = await f.request();
    assert.equal(response.statusCode, 201, response.body);
    assert.equal(JSON.parse(f.saved.creation_body).postings[0].cutoff_at, cutoff);
    assert.equal(f.checked[0].postings[0].cutoff_at, cutoff);
    assert.equal(JSON.parse(f.creates[0].body).postings[0].cutoff_at, cutoff);
  });
}

for (const [label, options] of [
  ["unpaid order", { orderFields: { status: "new" } }],
  ["unconfirmed payment", { orderFields: { payment_state: "ready" } }],
  ["missing pickup point", { deliveryFields: { delivery_point_id: null } }],
  ["missing variant approval configuration", { approvedVariants: "" }],
  ["unknown parcel fit", { approvedVariants: "43" }],
  ["multiple units", { items: [{ variant_id: "42", quantity: 2, unit_price: "75.10", line_total: "150.20" }] }],
  ["missing order items", { items: [] }],
  ["expired cutoff", { deliveryFields: { cutoff_at: "2020-01-01T00:00:00Z" } }],
  ["invalid subtotal", { orderFields: { subtotal: "150.21" } }],
]) {
  await test(`blocks ${label} before claim and Ozon`, async (t) => {
    const f = await setup(t, options);
    assert.equal((await f.request()).statusCode, 422);
    assert.deepEqual(f.calls, []);
    assert.equal(f.saved.parcel, null);
  });
}

await test("activation and operator authentication fail closed", async (t) => {
  const f = await setup(t, { enabled: "TRUE" });
  assert.equal((await f.request()).statusCode, 503);
  assert.deepEqual(f.calls, []);
});

await test("rejects invalid operator authorization and invalid IDs before claim", async (t) => {
  const f = await setup(t);
  assert.equal((await f.request({}, "wrong")).statusCode, 401);
  assert.equal((await f.request({}, "fixture-operator-key", "9007199254740993")).statusCode, 400);
  assert.deepEqual(f.calls, []);
});

await test("concurrent creation allows only one provider mutation", async (t) => {
  const f = await setup(t);
  const results = await Promise.all([f.request(), f.request()]);
  assert.deepEqual(results.map((response) => response.statusCode).sort(), [201, 409]);
  assert.equal(f.creates.length, 1);
  assert.equal(f.claimKeys.length, 1);
});

await test("timeout preserves an unknown outcome and an explicit retry uses byte-identical body and UUID", async (t) => {
  const cutoff = "2099-01-01T15:00:00.123456+03:00";
  const f = await setup(t, { deliveryFields: { cutoff_at: cutoff }, onCreate(payload, count) {
    if (count === 1) throw new DOMException("Mock deadline", "TimeoutError");
    return success(payload);
  } });
  const first = await f.request();
  assert.equal(first.statusCode, 502);
  assert.equal(first.json().code, "CREATE_OUTCOME_UNKNOWN");
  assert.equal(f.saved.creation_state, "unknown");
  const originalParcel = f.saved.parcel;
  assert.equal((await f.request()).statusCode, 409);
  assert.equal(f.creates.length, 1);
  assert.equal((await f.request({ retry: true })).statusCode, 201);
  assert.deepEqual(f.creates[1], f.creates[0]);
  assert.equal(JSON.parse(f.creates[1].body).postings[0].cutoff_at, cutoff);
  assert.equal(f.saved.parcel, originalParcel);
  assert.deepEqual(f.claimKeys, [f.saved.creation_key, f.saved.creation_key]);
});

await test("an unexpected create response leaves durable unknown state", async (t) => {
  const f = await setup(t, { onCreate: () => Response.json({ order_number: "unlinked" }) });
  assert.equal((await f.request()).statusCode, 502);
  assert.equal(f.saved.creation_state, "unknown");
  assert.equal(f.saved.external_order_number, null);
});

await test("checkout rejection persists a retryable attempt without creating an Ozon order", async (t) => {
  const f = await setup(t, { onCheckout: () => Response.json({ results: [{ error: { code: "fixture" } }] }) });
  assert.equal((await f.request()).statusCode, 422);
  assert.equal(f.saved.creation_state, "retryable");
  assert.equal(f.creates.length, 0);
});

await test("failed outcome persistence leaves the claim in place and withholds provider references", async (t) => {
  const f = await setup(t, { rejectSave: true });
  const response = await f.request();
  assert.equal(response.statusCode, 503);
  assert.equal(response.json().code, "SHIPMENT_OUTCOME_UNCONFIRMED");
  assert.equal(f.saved.creation_state, "creating");
  assert.equal((await f.request({ retry: true })).statusCode, 409);
  assert.equal(f.creates.length, 1);
});

await test("unavailable claim RPC blocks every provider request", async (t) => {
  const f = await setup(t, { rejectClaim: true });
  assert.equal((await f.request()).statusCode, 503);
  assert.deepEqual(f.calls, ["claim"]);
  assert.equal(f.saved.creation_state, null);
  assert.equal(f.saved.parcel, null);
});

for (const challengeCookie of [undefined, "challenge=fixture", "testcookie=fixture"]) {
  await test(`same-origin 307 with ${challengeCookie ?? "no cookie"} preserves the POST, body, and UUID`, async (t) => {
    const f = await setup(t, { onCreate(payload, count) {
      if (count === 1) {
        const headers = { location: "/v1/order/create?challenge=1" };
        if (challengeCookie) headers["set-cookie"] = `${challengeCookie}; Secure`;
        return new Response(null, { status: 307, headers });
      }
      return success(payload);
    } });
    assert.equal((await f.request()).statusCode, 201);
    assert.equal(f.creates.length, 2);
    const [initial, replay] = f.creates;
    assert.equal(initial.method, "POST");
    assert.equal(replay.method, "POST");
    assert.equal(replay.url, "https://api-delivery.ozon.ru/v1/order/create?challenge=1");
    assert.equal(replay.body, initial.body);
    assert.equal(replay.body, f.saved.creation_body);
    assert.match(f.saved.creation_key, /^[0-9a-f-]{36}$/);
    assert.equal(initial.headers["Idempotency-Key"], f.saved.creation_key);
    assert.equal(replay.headers["Idempotency-Key"], f.saved.creation_key);
    assert.equal(replay.headers.Authorization, initial.headers.Authorization);
    assert.equal(replay.headers.Cookie, challengeCookie);
  });
}

for (const [label, status, location, reason] of [
  ["cross-origin redirect", 307, "https://untrusted.example/v1/order/create", "cross_origin"],
  ["HTTPS downgrade", 307, "http://api-delivery.ozon.ru/v1/order/create", "cross_origin"],
  ["changed path", 307, "/v1/order/checkout", "path_changed"],
  ["302 without testcookie", 302, "/v1/order/create", "missing_testcookie"],
]) {
  await test(`blocks ${label} without replaying the mutation`, async (t) => {
    const logger = t.mock.method(console, "error", () => {});
    const headers = { location };
    if (status === 307) headers["set-cookie"] = "challenge=fixture";
    const f = await setup(t, { onCreate: () => new Response(null, { status, headers }) });
    const response = await f.request();
    assert.equal(response.statusCode, 502);
    assert.equal(response.json().code, "CREATE_OUTCOME_UNKNOWN");
    assert.equal(f.saved.creation_state, "unknown");
    assert.equal(f.creates.length, 1);
    assert.equal(logger.mock.calls[0].arguments[0].redirectReason, reason);
  });
}

await test("stops a same-origin 307 loop at the existing attempt limit", async (t) => {
  const logger = t.mock.method(console, "error", () => {});
  const f = await setup(t, { onCreate: () => new Response(null, {
    status: 307, headers: { location: "/v1/order/create?challenge=loop" },
  }) });
  const response = await f.request();
  assert.equal(response.statusCode, 502);
  assert.equal(response.json().code, "CREATE_OUTCOME_UNKNOWN");
  assert.equal(f.saved.creation_state, "unknown");
  assert.equal(f.creates.length, 5);
  const [diagnostic] = logger.mock.calls[0].arguments;
  assert.equal(diagnostic.category, "redirect_rejection");
  assert.equal(diagnostic.redirectReason, "limit_exceeded");
  assert.equal(diagnostic.upstreamStatus, 307);
});

const traceId = "a0b1c2d3e4f567890123456789abcdef";

for (const [label, options, expected] of [
  ["checkout HTTP error", {
    onCheckout: () => Response.json({ code: 9, message: "Synthetic recipient" }, {
      status: 403, headers: { "x-o3-trace-id": traceId },
    }),
  }, { operation: "checkout", category: "ozon_http_error", upstreamStatus: 403, ozonErrorCode: 9, ozonTraceId: traceId }],
  ["checkout provider rejection", {
    onCheckout: () => Response.json({ results: [{ error: { code: 3 } }] }),
  }, { operation: "checkout", category: "provider_rejection", upstreamStatus: 200, ozonErrorCode: 3 }],
  ["OAuth failure", {
    onOAuth: () => Response.json({ error: "invalid_client", error_description: "fixture-secret" }, { status: 401 }),
  }, { operation: "checkout", category: "oauth_failure", upstreamStatus: 401, phase: "oauth", ozonErrorCode: "invalid_client" }],
  ["create redirect rejection", {
    onCreate: () => new Response(null, {
      status: 307, headers: { location: "https://untrusted.example/?token=fixture-bearer", "set-cookie": "testcookie=fixture" },
    }),
  }, { operation: "create", category: "redirect_rejection", upstreamStatus: 307, redirectReason: "cross_origin" }],
  ["create timeout", {
    onCreate: () => { throw new DOMException("fixture-secret", "TimeoutError"); },
  }, { operation: "create", category: "network_timeout" }],
  ["connection reset", {
    onCreate: () => { throw new TypeError("fixture-bearer", { cause: { code: "ECONNRESET" } }); },
  }, { operation: "create", category: "connection_reset" }],
  ["other network error", {
    onCreate: () => { throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); },
  }, { operation: "create", category: "network_error" }],
  ["malformed provider JSON", {
    onCreate: () => new Response("fixture-secret"),
  }, { operation: "create", category: "invalid_provider_response", upstreamStatus: 200 }],
  ["invalid provider shape", {
    onCheckout: () => Response.json(null),
  }, { operation: "checkout", category: "invalid_provider_response", upstreamStatus: 200 }],
  ["unexpected internal error", {
    onCreate: () => { throw new Error("fixture-operator-key"); },
  }, { operation: "create", category: "unexpected_internal_error" }],
]) {
  await test(`logs a structured diagnostic for ${label}`, async (t) => {
    const logger = t.mock.method(console, "error", () => {});
    const f = await setup(t, options);
    const response = await f.request();
    const rejected = expected.category === "provider_rejection";
    assert.equal(response.statusCode, rejected ? 422 : 502);
    const creating = expected.operation === "create";
    assert.equal(response.json().code, creating ? "CREATE_OUTCOME_UNKNOWN" : rejected ? "FULFILLMENT_BLOCKED" : "CHECKOUT_FAILED");
    assert.equal(f.saved.creation_state, creating ? "unknown" : "retryable");
    assert.equal(f.creates.length, creating ? 1 : 0);
    assert.deepEqual(logger.mock.calls.map(({ arguments: args }) => args), [[{
      event: "ozon_delivery_request_failed",
      upstreamPath: expected.phase === "oauth" ? "/oauth/token" : `/v1/order/${expected.operation}`,
      ...expected,
    }]]);
  });
}

await test("omits echoed credentials, recipient data, redirect query, and the creation key", async (t) => {
  const logger = t.mock.method(console, "error", () => {});
  const f = await setup(t, { onCreate(payload, count) {
    if (count === 1) return new Response(null, {
      status: 307,
      headers: { location: `/v1/order/create?key=${f.saved.creation_key}`, "set-cookie": `testcookie=${traceId}` },
    });
    return Response.json({
      code: f.saved.creation_key,
      message: { payload, authorization: "Bearer fixture-bearer", secret: "fixture-secret", operator: "fixture-operator-key" },
    }, { status: 500, headers: { "x-o3-trace-id": traceId } });
  } });
  assert.equal((await f.request()).json().code, "CREATE_OUTCOME_UNKNOWN");
  assert.equal(f.creates.length, 2);
  assert.deepEqual(logger.mock.calls.map(({ arguments: args }) => args), [[{
    event: "ozon_delivery_request_failed",
    operation: "create",
    category: "ozon_http_error",
    upstreamPath: "/v1/order/create",
    upstreamStatus: 500,
  }]]);
});

await test("a logging failure still persists the uncertain creation outcome", async (t) => {
  const logger = t.mock.method(console, "error", () => { throw new Error("fixture logger unavailable"); });
  const f = await setup(t, { onCreate: () => Response.json({}, { status: 502 }) });
  assert.equal((await f.request()).json().code, "CREATE_OUTCOME_UNKNOWN");
  assert.equal(f.saved.creation_state, "unknown");
  assert.equal(f.creates.length, 1);
  assert.equal(logger.mock.callCount(), 1);
});
const workerProfiles = [{ counts: [1, 0, 0, 0, 0], dimensions: expectedDimensions }];
async function runWorker(enabled = true, snapshotEnabled = false) {
  const timers = [];
  const hooks = {};
  const logs = [];
  globalThis.deliveryWorkerTimer = (callback) => {
    timers.push(callback);
    return { unref() {} };
  };
  try {
    const { default: worker } = await import(moduleUrl(`
      const setTimeout = (...args) => globalThis.deliveryWorkerTimer(...args);
      const clearTimeout = () => {};
      ${(await source("website/websiteDeliveryWorker.js"))
        .replace('"../../lib/supabase.js"', JSON.stringify(moduleUrl(
          "export const supabase = new Proxy({}, { get: (_, key) => globalThis.shipmentFixture[key] });"
        )))
        .replace('"./websiteOrdersService.js"', JSON.stringify(moduleUrl(
          `export const getWebsiteDeliveryAutoStartAt = () => ${JSON.stringify(enabled ? "2026-11-23T15:00:00Z" : null)};
           export const getWebsiteSnapshotDeliveryAutoConfig = () => (${JSON.stringify(snapshotEnabled
             ? { startAt: "2026-12-01T00:00:00Z", profiles: workerProfiles } : null)});`
        )))
        .replace('"./websiteDeliveryCreationService.js"', JSON.stringify(moduleUrl(`
          const process = { env: { OZON_WEBSITE_STANDARD_PARCEL_VARIANT_IDS: "422" } };
          ${serviceSource}
        `)))}
    `));
    await worker({
      addHook(name, callback) { hooks[name] = callback; },
      log: { info(entry) { logs.push(entry); }, warn(entry) { logs.push(entry); } },
    });
    if (enabled || snapshotEnabled) {
      await hooks.onListen();
      assert.equal(timers.length, 1);
      timers[0]();
      await hooks.preClose();
      await hooks.onClose();
      assert.equal(timers.length, 1);
    } else {
      assert.deepEqual(hooks, {});
      assert.equal(timers.length, 0);
    }
    return logs;
  } finally {
    delete globalThis.deliveryWorkerTimer;
  }
}

const standardItem = [{ variant_id: "422", quantity: 1, unit_price: "150.20", line_total: "150.20" }];
for (const [name, options, state, reason, expectedCreates] of [
  ["success", {}, "created", null, 1],
  ["already created", { deliveryFields: { creation_state: "created", external_order_number: "existing" } },
    "created", "SHIPMENT_CONFLICT", 0],
  ["unknown", { deliveryFields: { creation_state: "unknown", creation_key: "original-key", creation_body: "original-body" } },
    "unknown", "SHIPMENT_CONFLICT", 0],
  ["expired cutoff", { deliveryFields: { cutoff_at: "2000-01-01T00:00:00Z" } },
    null, "CUTOFF_EXPIRED", 0],
  ["ineligible parcel", { items: [{ ...standardItem[0], quantity: 2 }] }, null, "FULFILLMENT_BLOCKED", 0],
  ["OAuth failed before create", { onOAuth: (() => {
    let calls = 0;
    return () => ++calls === 2 ? new Response(null, { status: 503 }) : undefined;
  })() }, "retryable", "CREATE_NOT_SENT", 0],
  ["connection lost after dispatch", { onCreate() { throw new Error("fixture transport error"); } },
    "unknown", "CREATE_OUTCOME_UNKNOWN", 1],
]) {
  await test(`automatic worker: ${name}`, async (t) => {
    const f = await setup(t, { automatic: true, items: standardItem, ...options });
    const logs = await runWorker();
    assert.equal(logs[0].event, "website_delivery_job_finished");
    assert.deepEqual(f.finished, [reason]);
    assert.equal(f.creates.length, expectedCreates);
    assert.equal(f.saved.creation_state, state);
    if (expectedCreates) {
      assert.equal(f.creates[0].headers["Idempotency-Key"], f.saved.creation_key);
      assert.equal(f.creates[0].body, f.saved.creation_body);
    }
    if (name === "unknown") {
      assert.equal(f.saved.creation_key, "original-key");
      assert.equal(f.saved.creation_body, "original-body");
    }
    if (["already created", "unknown", "expired cutoff", "ineligible parcel"].includes(name)) {
      assert.equal(f.claimKeys.length, 0);
    }
  });
}

await test("disabled automatic worker starts no poll and sends no request", async (t) => {
  const f = await setup(t, { automatic: true, items: standardItem });
  await runWorker(false);
  assert.deepEqual(f.calls, []);
});

await test("snapshot rollout routes a snapshot job without a pilot gate", async (t) => {
  const f = await setup(t, { ...snapshotOptions(), automatic: true });
  const [log] = await runWorker(false, true);
  assert.equal(log.state, "completed");
  assert.deepEqual(f.calls, ["claim", "checkout", "create"]);
  assert.equal(f.saved.creation_state, "created");
});

await test("dual rollout keeps legacy jobs on the pilot claim", async (t) => {
  const f = await setup(t, { automatic: true, snapshotPolling: true, items: standardItem });
  const [log] = await runWorker(true, true);
  assert.equal(log.state, "completed");
  assert.deepEqual(f.calls, ["claim", "checkout", "create"]);
});

for (const [label, change, reason, calls] of [
  ["invalid snapshot", { deliveryFields: {} }, "FULFILLMENT_BLOCKED", []],
  ["merchant price change", { onCheckout: () => Response.json({
    results: [{ posting: { ...snapshotCheckoutAmounts, estimated_delivery_cost: { amount: "95.25" } } }],
  }) }, "MERCHANT_QUOTE_CHANGED", ["claim", "checkout"]],
  ["unknown outcome", { onCreate() { throw new Error("fixture connection lost"); } },
    "CREATE_OUTCOME_UNKNOWN", ["claim", "checkout", "create"]],
]) {
  await test(`snapshot worker handles ${label} without automatic retry or fixed parcel fallback`, async (t) => {
    const f = await setup(t, { ...snapshotOptions(), ...change, automatic: true });
    const [log] = await runWorker(false, true);
    assert.equal(log.reason, reason);
    assert.deepEqual(f.calls, calls);
    assert.deepEqual(f.finished, [reason]);
  });
}
