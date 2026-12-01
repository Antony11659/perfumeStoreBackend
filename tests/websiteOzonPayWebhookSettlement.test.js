import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import Fastify from "fastify";

const modules = new URL("../src/modules/", import.meta.url);
const source = (path) => readFile(new URL(path, modules), "utf8");
const moduleUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
const featureUrl = moduleUrl(`
  const process = { env: {} };
  ${await source("website/websitePaymentFeature.js")}
`);
const db = moduleUrl("export const supabase = globalThis.webhookFixture.database;");
const delivery = moduleUrl("export function calculateWebsiteOzonDelivery() { throw Error('Unexpected delivery call'); }");
const token = moduleUrl("export function verifyWebsitePaymentAccessToken() { throw Error('Unexpected token call'); }");
const provider = moduleUrl(`
  const process = { env: {
    OZON_PAY_ACCESS_KEY: "fixture-access",
    OZON_PAY_SECRET_KEY: "fixture-secret",
    OZON_PAY_NOTIFICATION_SECRET_KEY: "fixture-notification",
  } };
  const fetch = (...args) => globalThis.webhookFixture.fetch(...args);
  ${await source("payment/ozon/ozonPayService.js")}
`);
const settlementSource = (await source("website/websiteOrdersService.js"))
  .replace('"../../lib/supabase.js"', JSON.stringify(db))
  .replace('"./websiteDeliveryService.js"', JSON.stringify(delivery))
  .replace('"../payment/ozon/ozonPayService.js"', JSON.stringify(provider));
const service = moduleUrl(settlementSource);
const rolloutStart = "2026-11-23T15:00:00Z";
const profiles = [{ counts: [1, 0, 0, 0, 0], dimensions: { length_mm: 100, width_mm: 50, height_mm: 20, weight_g: 60 } }];
const { createOzonPayNotificationSign, createOzonPayGetOrderStatusSign } = await import(provider);

const ready = {
  id: 123, order_number: "LDP-123", total: "1250.4500",
  status: "new", payment_state: "ready", ozon_payment_id: "ozon-123",
};
const confirmed = { ...ready, status: "paid", payment_state: "confirmed" };
const paid = {
  id: ready.ozon_payment_id, extId: ready.order_number, status: "STATUS_PAID",
  isTestMode: false, originalAmount: { currencyCode: "643", value: "125045" },
};

globalThis.webhookFixture = {
  database: {
    from: (...args) => globalThis.webhookFixture.from(...args),
    rpc: (...args) => globalThis.webhookFixture.rpc(...args),
  },
};
const routeSource = (await source("website/websitePaymentRoutes.js"))
  .replace('"./websitePaymentFeature.js"', JSON.stringify(featureUrl))
  .replace('"./websitePaymentAccessToken.js"', JSON.stringify(token))
  .replace('"../payment/ozon/ozonPayService.js"', JSON.stringify(provider));

async function setup(t, {
  row = ready, providerResponse = paid, commit, http, auto = false, startAt = rolloutStart, snapshotEnv, snapshot = false, snapshotProfiles = profiles,
} = {}) {
  const app = Fastify();
  const routeService = auto || snapshotEnv ? moduleUrl(`
    const process = { env: ${JSON.stringify({
      WEBSITE_OZON_DELIVERY_AUTO_CREATE_ENABLED: auto ? "true" : "false",
      WEBSITE_OZON_DELIVERY_AUTO_CREATE_START_AT: startAt,
      OZON_WEBSITE_STANDARD_PARCEL_VARIANT_IDS: auto ? "422" : "",
      ...snapshotEnv,
    })} };
    ${settlementSource}
  `) : service;
  const { default: routes } = await import(moduleUrl(
    routeSource.replace('"./websiteOrdersService.js"', JSON.stringify(routeService))
  ));
  await app.register(routes);
  t.after(() => app.close());
  const calls = [];
  const unexpected = [];
  t.after(() => assert.deepEqual(unexpected, []));
  const check = (fn) => {
    try {
      fn();
    } catch (error) {
      unexpected.push(error.message);
      throw error;
    }
  };
  let stored = row;
  let transitions = 0;
  const setConfirmed = () => {
    stored = confirmed;
    transitions++;
  };
  const result = (...data) => ({ data, error: null });
  const fixture = globalThis.webhookFixture;
  fixture.from = (table) => {
    check(() => assert.equal(table, "website_orders"));
    return {
      select: (columns) => ({
        eq: (column, value) => ({
          abortSignal: (signal) => ({
            async maybeSingle() {
              check(() => {
                assert.match(columns, /total::text/);
                assert.ok(signal instanceof AbortSignal);
                assert.ok(["id", "order_number"].includes(column));
              });
              calls.push(column === "id" ? "readback" : "lookup");
              return { data: stored?.[column] === value ? stored : null, error: null };
            },
          }),
        }),
      }),
    };
  };
  fixture.rpc = (name, args) => ({
    async abortSignal(signal) {
      calls.push("rpc");
      check(() => {
        assert.ok(signal instanceof AbortSignal);
        const queue = auto && startAt === rolloutStart;
        assert.equal(name, snapshot ? "confirm_website_order_payment_and_queue_delivery_v2" : queue
          ? "confirm_website_order_payment_and_queue_delivery_v1" : "confirm_website_order_payment_v1");
        assert.deepEqual(args, {
          p_order_id: ready.id, p_ozon_payment_id: ready.ozon_payment_id,
          p_order_number: ready.order_number, p_amount_kopecks: 125045,
          ...(snapshot ? {
            p_pilot_start_at: queue ? rolloutStart : null,
            p_snapshot_start_at: rolloutStart,
            p_approved_profiles: snapshotProfiles,
          } : queue && { p_start_at: rolloutStart }),
        });
      });
      if (commit) return commit({ stored, setConfirmed, result });
      if (stored.payment_state !== "ready") return result();
      setConfirmed();
      return result(confirmed);
    },
  });
  fixture.fetch = async (url, options) => {
    calls.push("provider");
    check(() => {
      assert.equal(url, "https://payapi.ozon.ru/v1/getOrderStatus");
      assert.equal(options.method, "POST");
      assert.ok(options.signal instanceof AbortSignal);
      assert.deepEqual(JSON.parse(options.body), {
        id: ready.ozon_payment_id, accessKey: "fixture-access",
        requestSign: createOzonPayGetOrderStatusSign({ id: ready.ozon_payment_id }),
      });
    });
    return http ? http(options.signal) : Response.json(providerResponse);
  };

  async function send(changes = {}, afterSigning = {}) {
    const payload = {
      orderID: paid.id, extOrderID: paid.extId, amount: 125045,
      currencyCode: "643", transactionUid: "fixture-uid", status: "Completed",
      operationType: "Payment", testMode: 0, ...changes,
    };
    payload.requestSign = createOzonPayNotificationSign(payload);
    return app.inject({
      method: "POST", url: "/website/payments/ozon/notification",
      payload: { ...payload, ...afterSigning },
    });
  }
  const { getWebsiteOrderPaymentStatus } = await import(routeService);
  return { send, calls, stored: () => stored, transitions: () => transitions,
    status: () => getWebsiteOrderPaymentStatus(ready.id) };
}

function assertResponse(response, status) {
  assert.equal(response.statusCode, status);
  assert.deepEqual(response.json(), { success: status === 200 });
}

test("valid notification settles once and a duplicate verifies status again", async (t) => {
  const fixture = await setup(t);
  assertResponse(await fixture.send(), 200);
  assertResponse(await fixture.send(), 200);
  assert.deepEqual(fixture.calls, ["lookup", "provider", "rpc", "lookup", "provider"]);
  assert.equal(fixture.transitions(), 1);
  assert.deepEqual(fixture.stored(), confirmed);
});

test("verified paid webhook calls the atomic settlement and enqueue RPC once across duplicate webhooks", async (t) => {
  const fixture = await setup(t, { auto: true });
  assertResponse(await fixture.send(), 200);
  assertResponse(await fixture.send(), 200);
  assert.deepEqual(fixture.calls, ["lookup", "provider", "rpc", "lookup", "provider"]);
  assert.equal(fixture.transitions(), 1);
});

test("enabled automation does not enqueue for an unpaid provider response", async (t) => {
  const fixture = await setup(t, { auto: true, providerResponse: { ...paid, status: "STATUS_AUTHORIZED" } });
  assertResponse(await fixture.send(), 503);
  assert.deepEqual(fixture.calls, ["lookup", "provider"]);
});

test("invalid rollout boundary leaves verified settlement on the existing RPC", async (t) => {
  const fixture = await setup(t, { auto: true, startAt: "2026-02-30T00:00:00Z" });
  assertResponse(await fixture.send(), 200);
  assert.equal(fixture.transitions(), 1);
});

const enabledSnapshotEnv = {
  WEBSITE_OZON_DELIVERY_SNAPSHOT_AUTO_CREATE_ENABLED: "true",
  WEBSITE_OZON_DELIVERY_SNAPSHOT_AUTO_CREATE_START_AT: rolloutStart,
  WEBSITE_OZON_DELIVERY_SNAPSHOT_APPROVED_PROFILES: JSON.stringify(profiles),
};

test("snapshot-gated webhook and payment checks settle only once without the pilot allowlist", async (t) => {
  const fixture = await setup(t, { snapshotEnv: enabledSnapshotEnv, snapshot: true });
  assert.equal(await fixture.status(), "paid");
  assertResponse(await fixture.send(), 200);
  assert.equal(await fixture.status(), "paid");
  assert.equal(fixture.transitions(), 1);
  assert.equal(fixture.calls.filter((call) => call === "rpc").length, 1);
});

test("valid dual rollout preserves the pilot boundary and fails closed on a queue RPC outage", async (t) => {
  const fixture = await setup(t, {
    auto: true, snapshotEnv: enabledSnapshotEnv, snapshot: true,
    commit() { throw new Error("fixture queue unavailable"); },
  });
  assertResponse(await fixture.send(), 503);
  assert.equal(fixture.transitions(), 0);
  assert.deepEqual(fixture.calls, ["lookup", "provider", "rpc", "readback"]);
});

test("snapshot automation tolerates missing or malformed optional v2 profiles", async (t) => {
  const fixture = await setup(t, {
    snapshotEnv: { ...enabledSnapshotEnv, WEBSITE_OZON_DELIVERY_SNAPSHOT_APPROVED_PROFILES: "{" },
    snapshot: true, snapshotProfiles: [],
  });
  assertResponse(await fixture.send(), 200);
  assert.equal(fixture.transitions(), 1);
});

for (const [label, overrides, auto] of [
  ["disabled gate", { WEBSITE_OZON_DELIVERY_SNAPSHOT_AUTO_CREATE_ENABLED: "false" }, false],
  ["invalid date", { WEBSITE_OZON_DELIVERY_SNAPSHOT_AUTO_CREATE_START_AT: "2026-02-30T00:00:00Z" }, true],
]) {
  test(`snapshot configuration with ${label} preserves existing settlement`, async (t) => {
    const fixture = await setup(t, { auto, snapshotEnv: { ...enabledSnapshotEnv, ...overrides } });
    assertResponse(await fixture.send(), 200);
    assert.equal(fixture.transitions(), 1);
  });
}

for (const [name, options, changes, afterSigning, status, calls] of [
  ["invalid signature", {}, {}, { requestSign: "0".repeat(64) }, 401, []],
  ["wrong saved provider ID", {}, { orderID: "other" }, {}, 409, ["lookup"]],
  ["wrong merchant reference", {}, { extOrderID: "other" }, {}, 404, ["lookup"]],
  ["wrong signed amount", {}, { amount: 125046 }, {}, 400, ["lookup"]],
  ["wrong signed currency", {}, { currencyCode: "USD" }, {}, 400, ["lookup"]],
  ["early notification", { row: { ...ready, payment_state: "reserved", ozon_payment_id: null } }, {}, {}, 503, ["lookup"]],
  ["cancelled order", { row: { ...ready, status: "cancelled" } }, {}, {}, 409, ["lookup"]],
  ["fractional kopeck total", { row: { ...ready, total: "1250.45001" } }, {}, {}, 503, ["lookup"]],
  ["malformed amount", {}, { amount: null }, {}, 400, []],
  ["amount string", {}, { amount: "125045" }, {}, 400, []],
  ["missing transaction identifier", {}, { transactionUid: undefined }, {}, 400, []],
  ["provider HTTP error", { http: () => new Response(null, { status: 500 }) }, {}, {}, 503, ["lookup", "provider"]],
  ["invalid provider JSON", { http: () => new Response("{") }, {}, {}, 503, ["lookup", "provider"]],
  ["pending despite unsigned success claim", { providerResponse: { ...paid, status: "STATUS_PAYMENT_PENDING" } },
    { status: "Rejected" }, { status: "Completed" }, 503, ["lookup", "provider"]],
  ...["STATUS_AUTHORIZED", "STATUS_NEW", "STATUS_CANCELED", "STATUS_EXPIRED", "STATUS_REFUNDED"].map((status) =>
    [status, { providerResponse: { ...paid, status } }, {}, {}, 503, ["lookup", "provider"]]),
  ...[
    ["test mode", { isTestMode: true }],
    ["wrong authoritative amount", { originalAmount: { currencyCode: "643", value: "125046" } }],
    ["wrong authoritative currency", { originalAmount: { currencyCode: "USD", value: "125045" } }],
    ["wrong authoritative provider ID", { id: "other" }],
    ["wrong authoritative merchant reference", { extId: "other" }],
  ].map(([name, fields]) =>
    [name, { providerResponse: { ...paid, ...fields } }, {}, {}, 503, ["lookup", "provider"]]),
]) {
  test(name, async (t) => {
    const fixture = await setup(t, options);
    assertResponse(await fixture.send(changes, afterSigning), status);
    assert.deepEqual(fixture.calls, calls);
    assert.deepEqual(fixture.stored(), options.row ?? ready);
    assert.equal(fixture.transitions(), 0);
  });
}

test("provider timeout is temporary and is not retried", async (t) => {
  const controller = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (delay) => delay === 5000 ? controller.signal : timeout(delay));
  const fixture = await setup(t, {
    http(signal) {
      controller.abort();
      signal.throwIfAborted();
    },
  });
  assertResponse(await fixture.send(), 503);
  assert.deepEqual(fixture.calls, ["lookup", "provider"]);
  assert.deepEqual(fixture.stored(), ready);
});

test("concurrent requests recognize one mocked RPC winner and one durable replay", async (t) => {
  let entered = 0;
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const fixture = await setup(t, {
    async commit({ setConfirmed, result }) {
      const winner = ++entered === 1;
      if (!winner) release();
      await barrier;
      if (!winner) return result();
      setConfirmed();
      return result(confirmed);
    },
  });
  for (const response of await Promise.all([fixture.send(), fixture.send()])) {
    assertResponse(response, 200);
  }
  assert.equal(fixture.transitions(), 1);
  assert.equal(fixture.calls.filter((call) => call === "rpc").length, 2);
  assert.equal(fixture.calls.filter((call) => call === "readback").length, 1);
});

for (const [name, commit, status, transitions] of [
  ["zero rows without confirmation", ({ result }) => result(), 409, 0],
  ["zero rows after another confirmation", ({ result, setConfirmed }) => {
    setConfirmed();
    return result();
  }, 200, 1],
  ["response lost after commit", ({ setConfirmed }) => {
    setConfirmed();
    throw new Error("fixture timeout");
  }, 200, 1],
  ["error before commit", () => ({ data: null, error: { message: "fixture secret" } }), 503, 0],
  ["wrong RPC echo", ({ result }) => result({ ...confirmed, total: "1250.46" }), 503, 0],
]) {
  test(name, async (t) => {
    const fixture = await setup(t, { commit });
    assertResponse(await fixture.send(), status);
    assert.deepEqual(fixture.calls, ["lookup", "provider", "rpc", "readback"]);
    assert.equal(fixture.transitions(), transitions);
    assert.deepEqual(fixture.stored(), transitions ? confirmed : ready);
  });
}
