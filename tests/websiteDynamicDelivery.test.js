import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const root = new URL("../src/modules/", import.meta.url);
const source = (path) => readFile(new URL(path, root), "utf8");
const moduleUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
const business = moduleUrl(`
  const process = { env: { OZON_DELIVERY_CLIENT_ID: "fixture-id", OZON_DELIVERY_CLIENT_SECRET: "fixture-secret" } };
  ${await source("delivery/ozon/ozonDeliveryService.js")}
`);
const delivery = moduleUrl((await source("website/websiteDeliveryService.js"))
  .replace('"../delivery/ozon/ozonDeliveryService.js"', JSON.stringify(business)));
const orders = moduleUrl((await source("website/websiteOrdersService.js"))
  .replace('import { supabase } from "../../lib/supabase.js";',
    'const supabase = { from: (...args) => globalThis.dynamicQuoteDatabase(...args), rpc: (...args) => globalThis.dynamicQuoteRpc(...args) };')
  .replace('"./websiteDeliveryService.js"', JSON.stringify(delivery))
  .replace('"../payment/ozon/ozonPayService.js"', JSON.stringify(moduleUrl("export function createOzonPayOrder() { throw new Error('Unexpected payment'); }"))));
const { estimateWebsiteOzonDelivery, createWebsiteOrderWithDeliverySnapshots } = await import(moduleUrl((await source("website/websiteDynamicDeliveryService.js"))
  .replace('"../delivery/ozon/ozonDeliveryService.js"', JSON.stringify(business))
  .replace('"./websiteDeliveryService.js"', JSON.stringify(delivery))
  .replace('"./websiteOrdersService.js"', JSON.stringify(orders))
  .replace('"./websiteParcelService.js"', JSON.stringify(new URL("website/websiteParcelService.js", root).href))));

const cutoff = "2099-01-01T12:00:00.123456+03:00";
const posting = {
  estimated_delivery_cost: { amount: "94.25", currency_code: "RUB" },
  estimated_insurance_cost: { amount: "10.00", currency_code: "RUB" },
  estimated_delivery_days: 2,
  cutoff_at: cutoff,
};
const item = (variantId, quantity = 1) => ({ variantId, quantity });
const catalog = [3, 10, 20, 30, 50, 50, 7].map((volume_ml, index) => ({
  id: index + 1, volume_ml, perfume: { is_archived: false },
}));

function fixture(t, options = {}) {
  const calls = [];
  const reads = [];
  globalThis.dynamicQuoteDatabase = (table) => {
    reads.push(table);
    const query = {
      select: () => query,
      in(column, values) {
        if (table === "perfume_variants") {
          assert.equal(column, "id");
          return { data: (options.catalog ?? catalog).filter(({ id }) => values.includes(id)) };
        }
        assert.equal(table, "prices");
        assert.equal(column, "volume_ml");
        return { data: values.map((volume_ml) => ({
          volume_ml, website_price: options.price ?? volume_ml * 10, discount_price: volume_ml * 8,
        })) };
      },
      eq(column, value) {
        assert.equal(table, "promo_codes");
        assert.equal(value, column === "code" ? "PROMO" : true);
        return query;
      },
      maybeSingle: () => ({ data: options.invalidPromo ? null : { code: "PROMO", is_active: true } }),
    };
    return query;
  };
  t.after(() => delete globalThis.dynamicQuoteDatabase);
  if (options.rpc) {
    globalThis.dynamicQuoteRpc = (name, args) => ({ abortSignal: () => options.rpc(name, args) });
    t.after(() => delete globalThis.dynamicQuoteRpc);
  }
  t.mock.method(globalThis, "fetch", async (url, request) => {
    if (url === "https://xapi.ozon.ru/oauth/token") {
      return Response.json({ access_token: "fixture-token" });
    }
    const { origin, pathname } = new URL(url);
    assert.equal(origin, "https://api-delivery.ozon.ru");
    calls.push({ path: pathname, body: JSON.parse(request.body) });
    if (pathname === "/v1/delivery/check-client") {
      return Response.json({ can_be_delivered: options.eligible ?? true });
    }
    if (pathname === "/v1/delivery-point/info") {
      return Response.json({ delivery_points: [{ delivery_point_id: 123, is_active: options.active ?? true }] });
    }
    if (pathname === "/v1/delivery-point/check-availability") {
      return Response.json({ results: [options.availability ?? { delivery_point_id: 123 }] });
    }
    assert.equal(pathname, "/v1/order/checkout");
    return Response.json("checkout" in options ? options.checkout : { results: [{ request_id: 1, posting }] });
  });
  return {
    calls, reads,
    quote: (items, extra = {}) => estimateWebsiteOzonDelivery({
      phone: "+79990000000", deliveryPointId: "123", items, ...extra,
    }),
  };
}

const requestKey = "00000000-0000-4000-8000-000000000001";
const orderPayload = (items) => ({
  items,
  customer: { name: "Fixture", phone: "+79990000000", city: "Fixture", address: "Fixture" },
  delivery: { provider: "ozon", deliveryPointId: "123" },
});

for (const [items, dimensions] of [
  [[item(1), item(2)], { length_mm: 100, width_mm: 50, height_mm: 20, weight_g: 70 }],
  [[item(5, 6)], { length_mm: 200, width_mm: 60, height_mm: 80, weight_g: 310 }],
  [[item(1), item(5, 9)], { length_mm: 400, width_mm: 100, height_mm: 120, weight_g: 510 }],
]) {
  test(`stages an atomic snapshot for the ${dimensions.length_mm} mm box and replays without reading the catalog`, async (t) => {
    const ownerId = dimensions.length_mm === 200 ? "ad753261-828c-4111-b07d-a86dce1fc802" : null;
    const rpcCalls = [];
    const original = { success: true, order: { id: 1, total: 0.6, orderNumber: "LDP-FIXTURE" } };
    const { reads, calls } = fixture(t, {
      price: 0.10,
      rpc(name, args) {
        rpcCalls.push({ name, ...args });
        if (rpcCalls.length === 1) return { data: { outcome: "ready" } };
        return { data: { outcome: rpcCalls.length === 2 ? "created" : "completed", response: original } };
      },
    });
    const payload = {
      ...orderPayload(items),
      checkout_parcel_snapshot: { version: 999 },
      quote_snapshot: { declaredValue: "999.00" },
    };
    assert.deepEqual(await createWebsiteOrderWithDeliverySnapshots(payload, requestKey, { ownerId }), original);
    const [reservation, finalization] = rpcCalls;
    assert.equal(reservation.name, ownerId ? "persist_website_order_v3" : "persist_website_order_v2");
    assert.equal(reservation.p_owner_id ?? null, ownerId);
    assert.equal(finalization.p_owner_id ?? null, ownerId);
    assert.equal(finalization.name, reservation.name);
    assert.equal(reservation.p_hash, finalization.p_hash);
    assert.equal(reservation.p_prepared, null);
    assert.equal(reservation.p_snapshots, null);
    const { checkout_parcel_snapshot: parcel, quote_snapshot: quote } = finalization.p_snapshots;
    assert.deepEqual(parcel.dimensions, dimensions);
    assert.equal(parcel.version, 3);
    assert.deepEqual(parcel.items, items.map((entry) => ({ ...entry, volumeMl: catalog[entry.variantId - 1].volume_ml })));
    const declaredValue = (items.reduce((units, entry) => units + entry.quantity, 0) / 10).toFixed(2);
    assert.equal(calls.at(-1).body.postings[0].declared_value.amount, declaredValue);
    assert.equal(finalization.p_prepared.order.subtotal, Number(declaredValue));
    assert.equal(finalization.p_prepared.items.at(-1).line_total, items.at(-1).quantity / 10);
    assert.deepEqual(quote, {
      version: 1, shipmentMethodId: "1020005033142790", pickupPointId: "123", currencyCode: "RUB",
      declaredValue, deliveryCost: "94.25", insuranceCost: "10.00", customerDeliveryPrice: "0.00",
      estimatedDeliveryDays: 2, quotedAt: quote.quotedAt, cutoffAt: cutoff,
    });
    assert.ok(Number.isFinite(Date.parse(quote.quotedAt)));
    const catalogReads = reads.length;
    const providerCalls = calls.length;
    assert.deepEqual(await createWebsiteOrderWithDeliverySnapshots({ ...payload, items: [...items].reverse() }, requestKey, { ownerId }), original);
    assert.deepEqual(rpcCalls[2], reservation);
    assert.equal(reads.length, catalogReads);
    assert.equal(calls.length, providerCalls);
  });
}

test("snapshot staging never falls back to legacy persistence before the migration", async (t) => {
  const { calls, reads } = fixture(t, {
    rpc(name) {
      assert.equal(name, "persist_website_order_v2");
      return { error: { code: "PGRST202" } };
    },
  });
  await assert.rejects(createWebsiteOrderWithDeliverySnapshots(orderPayload([item(1)]), requestKey), {
    code: "ORDER_PERSISTENCE_UNAVAILABLE",
  });
  assert.deepEqual(reads, []);
  assert.deepEqual(calls, []);
});

for (const [name, items, declaredValue, weight_g, [length_mm, width_mm, height_mm]] of [
  ...catalog.slice(0, 5).map(({ id, volume_ml }) =>
    [`${volume_ml} ml`, [{ ...item(id), volumeMl: 50, weight_g: 999, unit_price: 1 }], volume_ml * 10, 60, [100, 50, 20]]),
  ["mixed volumes and duplicate lines", [item(1), item(2), item(2)], 230, 80, [100, 50, 20]],
  ["two units of the same 50 ml variant", [item(5, 2)], 1000, 110, [200, 60, 80]],
  ["mixed basket with nine 50 ml bottles from two variants", [item(1), item(5, 4), item(6, 5)], 4530, 510, [400, 100, 120]],
]) {
  test(`calculates and submits one trusted parcel for ${name}`, async (t) => {
    const { quote, calls } = fixture(t);
    const result = await quote(items, { declaredValue: 1, dimensions: { weight_g: 1 } });
    const dimensions = { length_mm, width_mm, height_mm, weight_g };
    assert.equal(result.parcelCalculationVersion, 3);
    assert.deepEqual(result.parcel.dimensions, dimensions);
    assert.equal(result.declaredValue, declaredValue);
    assert.equal(result.deliveryCost, 94.25);
    assert.equal(result.insuranceCost, 10);
    assert.equal(result.customerDeliveryPrice, 0);
    assert.equal(result.estimatedDeliveryDays, 2);
    assert.equal(result.cutoffAt, cutoff);
    assert.deepEqual(calls.map(({ path }) => path), [
      "/v1/delivery/check-client", "/v1/delivery-point/info",
      "/v1/delivery-point/check-availability", "/v1/order/checkout",
    ]);
    for (const { body } of calls.slice(2)) {
      assert.equal(body.postings.length, 1);
      assert.equal(body.postings[0].request_id, 1);
      assert.deepEqual(body.postings[0].dimensions, dimensions);
      assert.deepEqual(body.postings[0].declared_value, { amount: declaredValue.toFixed(2), currency_code: "RUB" });
      assert.equal(body.shipment_method_id ?? body.postings[0].shipment_method_id, 1020005033142790);
    }
    assert.ok(Date.parse(calls[3].body.postings[0].cutoff_at) > Date.now());
  });
}

test("uses existing promo pricing and accepts explicit zero provider amounts", async (t) => {
  const { quote, calls } = fixture(t, { checkout: { results: [{ posting: {
    ...posting, estimated_delivery_cost: { amount: "0.00" }, estimated_insurance_cost: { amount: 0 },
  } }] } });
  const result = await quote([item(5, 2)], { promoCode: " promo " });
  assert.equal(result.declaredValue, 800);
  assert.equal(calls[3].body.postings[0].declared_value.amount, "800.00");
  assert.equal(result.deliveryCost, 0);
  assert.equal(result.insuranceCost, 0);
});

test("rejects malformed baskets before using Supabase or Ozon", async (t) => {
  const { quote, calls, reads } = fixture(t);
  for (const basket of [[], [null], [item("1")], [item(0)], [item(1, 0)], [item(1, 1.5)],
    [item(1, "2")], [item(1, 999), item(2, 2)], Array(1001).fill(item(1))]) {
    await assert.rejects(quote(basket), { statusCode: 400 });
  }
  assert.deepEqual(reads, []);
  assert.deepEqual(calls, []);
});

for (const [name, options, items, error, extra] of [
  ["missing variant", {}, [item(99)], /do not exist/],
  ["unsupported volume", {}, [item(7)], /Unsupported bottle volume/],
  ["archived variant", { catalog: [{ ...catalog[0], perfume: { is_archived: true } }] }, [item(1)], /no longer available/],
  ["missing parent", { catalog: [{ ...catalog[0], perfume: null }] }, [item(1)], /unavailable/],
  ["invalid promo", { invalidPromo: true }, [item(1)], /Invalid promo code/, { promoCode: "promo" }],
]) {
  test(`rejects ${name} without quoting`, async (t) => {
    const { quote, calls } = fixture(t, options);
    await assert.rejects(quote(items, extra), error);
    assert.deepEqual(calls, []);
  });
}

for (const [name, options, lastPath, statusCode] of [
  ["ineligible recipient", { eligible: false }, "/v1/delivery/check-client", 400],
  ["inactive point", { active: false }, "/v1/delivery-point/info", 400],
  ["unavailable point", { availability: { error: { message: "Unavailable" } } }, "/v1/delivery-point/check-availability", 400],
  ["mismatched availability point", { availability: { delivery_point_id: 124 } }, "/v1/delivery-point/check-availability", 502],
]) {
  test(`stops before checkout for ${name}`, async (t) => {
    const { quote, calls } = fixture(t, options);
    await assert.rejects(quote([item(1)]), { statusCode });
    assert.equal(calls.at(-1).path, lastPath);
  });
}

for (const [name, checkout] of [
  ["null response", null],
  ["missing result", { results: [] }],
  ["duplicate results", { results: [{ posting }, { posting }] }],
  ["mismatched request", { results: [{ request_id: 2, posting }] }],
  ["missing posting", { results: [{}] }],
  ...[
    ["missing delivery cost", { estimated_delivery_cost: undefined }],
    ["blank insurance cost", { estimated_insurance_cost: { amount: " " } }],
    ["negative delivery cost", { estimated_delivery_cost: { amount: -1 } }],
    ["excess insurance precision", { estimated_insurance_cost: { amount: "1.001" } }],
    ["unsafe delivery cost", { estimated_delivery_cost: { amount: "9007199254740991.00" } }],
    ["wrong insurance currency", { estimated_insurance_cost: { amount: "2.00", currency_code: "USD" } }],
    ["invalid delivery time", { estimated_delivery_days: -1 }],
    ["invalid cutoff", { cutoff_at: "2099" }],
    ["expired cutoff", { cutoff_at: "2000-01-01T00:00:00Z" }],
  ].map(([label, fields]) => [label, { results: [{ posting: { ...posting, ...fields } }] }]),
]) {
  test(`rejects ${name} in the Ozon checkout response`, async (t) => {
    const { quote } = fixture(t, { checkout });
    await assert.rejects(quote([item(1)]), { statusCode: 502 });
  });
}
