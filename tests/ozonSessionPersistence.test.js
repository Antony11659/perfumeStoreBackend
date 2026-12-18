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

const priorSessionId = "00000000-0000-4000-8000-000000000001";
const posting = {
  scanit: "ABC1234", status: "awaiting_deliver", order_id: 23, order_number: "23", posting_number: "23-1",
  products: [{ sku: 170, quantity: 1 }, { sku: 171, offer_id: "unmapped", quantity: 2 }],
};
const codes = ["motive", "raspiv", "laDeParfum", "dubaiOil"];
const singleton = {
  id: 1, updated_at: "2026-12-10T21:30:30Z",
  shops: codes.map(shop => ({ shop, orders: shop === "raspiv" ? [posting] : [] })),
};
const success = (status) => ({ data: { status, session: singleton }, error: null });

async function setup(t, responses, {
  noActiveSession = false, session = singleton, postings = [posting], failure, shops = codes, page,
} = {}) {
  const events = [];
  const calls = [];
  const rows = {
    production_sessions: noActiveSession ? null : { id: priorSessionId },
    shops: shops.map(code => ({ code })),
    shop_products: [{ sku: 170, perfume_id: 8, volume_ml: 50 }],
    perfumes: [{ id: 8, name: "Fixture perfume" }],
    ozon_session: session,
  };

  globalThis[fixture] = {
    db: {
      from(table) {
        assert.ok(Object.hasOwn(rows, table));
        events.push(table);
        const result = { data: rows[table], error: failure === table ? { message: "offline" } : null };
        return {
          select(fields) {
            if (table === "production_sessions") assert.equal(fields, "id");
            return this;
          },
          eq(column, value) {
            if (table === "production_sessions") {
              assert.equal(value, { source: "ozon_fbs", status: "active" }[column]);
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
        assert.equal(name, "save_ozon_production_session_v2");
        calls.push(structuredClone(args));
        events.push("rpc");
        assert.ok(responses.length, "Unexpected extra RPC call");
        return { abortSignal: async () => {
          const result = responses.shift();
          if (result.data?.status === "saved") rows.ozon_session = result.data.session;
          return result;
        } };
      },
    },
    client(shop) {
      assert.ok(codes.includes(shop));
      return {
        async post(path, body, { signal }) {
          events.push(shop);
          assert.equal(path, "/v4/posting/fbs/list");
          assert.equal(body.limit, 100);
          assert.deepEqual(body.filter.statuses, ["awaiting_deliver"]);
          assert.equal(body.with.barcodes, true);
          assert.ok(signal instanceof AbortSignal);
          if (page) return page(shop, body);
          if (failure === "ozon") throw new Error("offline");
          return { postings: shop === "raspiv" ? postings : [], has_next: false };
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
  assert.deepEqual(events, ["production_sessions", "shops", ...codes, "shop_products", "perfumes", "rpc"]);
  const { p_write_id: writeId, ...args } = calls[0];
  assert.match(writeId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(args, {
    p_session_date: "2026-12-11",
    p_expected_session_id: priorSessionId,
    p_raw_shops: singleton.shops,
    p_perfume_by_sku: { 170: { perfumeId: 8, name: "Fixture perfume", volumeMl: 50 } },
  });
});

test("a lost response retries the same RPC arguments and returns a replay as 201", async (t) => {
  const { app, calls, events } = await setup(t, [
    { error: { message: "response lost" }, status: 0 },
    success("replayed"),
  ], { noActiveSession: true });
  const response = await app.inject({ method: "POST", url: "/ozon/session" });

  assert.equal(response.statusCode, 201);
  assert.deepEqual(response.json(), singleton);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].p_expected_session_id, null);
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(events, ["production_sessions", "shops", ...codes, "shop_products", "perfumes", "rpc", "rpc"]);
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

const datedPosting = (id, shipment_date, in_process_at) => ({
  ...posting, posting_number: `123-${id}-1`, scanit: `ii502920${id}`, shipment_date, in_process_at,
});

test("Raspiv packaging matches the 20 shipping labels across pages without changing the session", async (t) => {
  const expected = [
    "4569", "6109", "6784", "6896", "7121", "7356", "7360", "7614", "7743", "8327",
    "8642", "8745", "8898", "9315", "9325", "9912", "9913", "0259", "1937", "1021",
  ];
  // Original API sequence and UTC processing times, with synthetic posting/product data.
  const orders = [
    ["71021", "04:53:43"], ["74569", "07:15:48"], ["76109", "07:58:04"], ["76784", "08:19:18"],
    ["76896", "08:22:23"], ["77121", "08:29:21"], ["77356", "08:36:08"], ["77360", "08:36:17"],
    ["77614", "08:43:16"], ["77743", "08:46:50"], ["78327", "09:04:52"], ["78642", "09:15:56"],
    ["78745", "09:19:06"], ["78898", "09:23:26"], ["79315", "09:30:23"], ["79325", "09:30:34"],
    ["79912", "09:48:20"], ["79913", "09:48:20"], ["80259", "10:00:04"], ["81937", "10:51:09"],
  ].map(([id, time]) => datedPosting(id,
    id === "71021" ? "2026-12-20T10:59:00Z" : "2026-12-19T10:59:00Z", `2026-12-18T${time}Z`));
  const session = { ...singleton, shops: [{ shop: "raspiv", orders }] };
  const original = structuredClone(session);
  const { app } = await setup(t, [], { session });
  const first = (await app.inject("/ozon/packaging")).json();
  const second = (await app.inject(`/ozon/packaging?startIndex=${first.nextIndex}`)).json();
  assert.equal(first.totalOrders, 20);
  assert.equal(first.nextIndex, 10);
  assert.equal(second.hasNext, false);
  const result = [...first.orders, ...second.orders];
  assert.deepEqual(result.map(o => o.displayedNum), expected);
  assert.deepEqual(result.map(o => o.ii).sort(), orders.map(o => o.scanit).sort());
  assert.deepEqual(result.map(o => o.orderNumber).sort(), orders.map(o => o.posting_number).sort());
  const units = list => list.flatMap(o => o.products).reduce((sum, p) => sum + p.quantity, 0);
  assert.equal(units(result), 60);
  assert.equal(units(result), units(orders));
  const found = (await app.inject("/ozon/packaging?startNum=0259&limit=2")).json();
  assert.equal(found.startIndex, 17);
  assert.deepEqual(found.orders.map(o => o.displayedNum), ["0259", "1937"]);
  assert.deepEqual(session, original);
});

test("each shop sorts independently, preserving API ties, quantities and posting fallback search", async (t) => {
  const early = "2026-12-18T10:00:00Z";
  const late = "2026-12-18T11:00:00Z";
  const session = { ...singleton, shops: [
    { shop: "z", orders: [
      datedPosting("1000", late, late),
      datedPosting("9000", late, early),
      datedPosting("2000", late, "2026-12-18T13:00:00+03:00"),
    ] },
    { shop: "a", orders: [
      datedPosting("3000", late, early),
      { ...datedPosting("0012", early, late), scanit: "",
        products: [{ sku: 170, quantity: 4 }, { sku: 171, offer_id: "extra", quantity: 3 }] },
    ] },
  ] };
  const { app } = await setup(t, [], { session });
  const { orders } = (await app.inject("/ozon/packaging")).json();
  assert.deepEqual(orders.map(o => [o.shop, o.displayedNum]), [
    ["z", "9000"], ["z", "2000"], ["z", "1000"], ["a", "-0012-1"], ["a", "3000"],
  ]);
  const found = (await app.inject("/ozon/packaging?startNum=0012-1&limit=1")).json();
  assert.equal(found.startIndex, 3);
  assert.deepEqual(found.orders[0].products.map(p => p.quantity), [4, 3]);
  assert.equal((await app.inject("/ozon/packaging?startNum=9999")).statusCode, 404);
});

test("missing and invalid timestamps sort last for each key, with stable ties", async (t) => {
  const date = "2026-12-19T10:59:00Z";
  const orders = [
    datedPosting("5000", undefined, date),
    datedPosting("4000", date, "invalid"),
    datedPosting("3000", "invalid", "2026-12-18T00:00:00Z"),
    datedPosting("2000", date, null),
    datedPosting("1000", date, date),
  ];
  const { app } = await setup(t, [], { session: { ...singleton, shops: [{ shop: "a", orders }] } });
  const result = (await app.inject("/ozon/packaging")).json();
  assert.deepEqual(result.orders.map(o => o.displayedNum), ["1000", "4000", "2000", "3000", "5000"]);
});

test("empty Ozon results stop before mapping or saving, leaving the current session readable", async t => {
  const { app, calls, events } = await setup(t, [], { postings: [] });
  const response = await app.inject({ method: "POST", url: "/ozon/session" });
  assert.equal(response.statusCode, 409);
  assert.match(response.json().error, /No Ozon postings/);
  assert.deepEqual(events, ["production_sessions", "shops", ...codes]);
  assert.equal(calls.length, 0);
  assert.deepEqual((await app.inject("/ozon/session")).json(), singleton);
});

for (const failure of ["production_sessions", "ozon", "shop_products", "perfumes"]) {
  test(`failure in ${failure} prevents any session write`, async t => {
    const { app, calls } = await setup(t, [], { failure });
    assert.equal((await app.inject({ method: "POST", url: "/ozon/session" })).statusCode, 500);
    assert.equal(calls.length, 0);
    assert.deepEqual((await app.inject("/ozon/session")).json(), singleton);
  });
}

test("production start, sticking, printing data and packaging keep the singleton contract", async t => {
  const { app, calls } = await setup(t, [success("saved")], { session: { ...singleton, shops: [] } });
  const created = await app.inject({ method: "POST", url: "/ozon/session" });
  assert.equal(created.statusCode, 201);
  assert.deepEqual(created.json(), singleton);
  assert.equal(calls[0].p_expected_session_id, priorSessionId);
  for (const path of ["sticking", "print-sticking-labels", "packaging"]) {
    const response = await app.inject("/ozon/" + path);
    assert.equal(response.statusCode, 200);
    const data = response.json();
    if (path === "packaging") assert.equal(data.orders[0].orderNumber, posting.posting_number);
    else {
      assert.equal(data.unknownProducts[0].quantity, 2);
      if (path === "sticking") assert.equal(data.updatedAt, singleton.updated_at);
      else assert.ok(data.labels.some(label => label.name === "Fixture perfume"));
    }
  }
});

for (const [name, shops] of [
  ["missing", codes.slice(0, 3)],
  ["duplicate", [...codes, "raspiv"]],
  ["duplicate replacing another shop", [...codes.slice(0, 3), "motive"]],
  ["unexpected", [...codes.slice(0, 3), "other"]],
]) {
  test(`rejects ${name} shop configuration before fetching Ozon`, async t => {
    const { app, calls, events } = await setup(t, [], { shops });
    assert.equal((await app.inject({ method: "POST", url: "/ozon/session" })).statusCode, 500);
    assert.deepEqual(events, ["production_sessions", "shops"]);
    assert.equal(calls.length, 0);
  });
}

const finalPage = { has_next: false, postings: [posting] };
const more = { has_next: true, postings: [posting], cursor: "A" };
const other = { ...posting, posting_number: "23-2" };

test("short pages continue until false, preserving shop and posting sequence", async t => {
  const cursors = [];
  const { app, calls } = await setup(t, [success("saved")], {
    page(shop, body) {
      if (shop !== "raspiv") return { has_next: false, postings: [] };
      cursors.push(body.cursor);
      return body.cursor ? { has_next: false, postings: [other] } : more;
    },
  });
  assert.equal((await app.inject({ method: "POST", url: "/ozon/session" })).statusCode, 201);
  assert.deepEqual(cursors, ["", "A"]);
  assert.deepEqual(calls[0].p_raw_shops.map(s => s.shop), codes);
  assert.deepEqual(calls[0].p_raw_shops[1].orders, [posting, other]);
});

for (const [name, pages] of [
  ["missing flag", [{ postings: [posting] }]],
  ["null flag", [{ ...finalPage, has_next: null }]],
  ["string flag", [{ ...finalPage, has_next: "false" }]],
  ["numeric flag", [{ ...finalPage, has_next: 0 }]],
  ["missing cursor", [{ ...more, cursor: undefined }]],
  ["blank cursor", [{ ...more, cursor: "  " }]],
  ["non-string cursor", [{ ...more, cursor: 123 }]],
  ["cursor cycle", [more, { ...more, cursor: "B", postings: [other] },
    { ...more, postings: [{ ...other, posting_number: "23-3" }] }]],
  ["duplicate across pages", [more, finalPage]],
  ["bad second page", [more, { has_next: false, postings: {} }]],
  ["failure on second page", [more, new Error("offline")]],
  ["missing postings", [{ has_next: false }]],
  ["null posting", [{ ...finalPage, postings: [null] }]],
  ["empty products", [{ ...finalPage, postings: [{ ...posting, products: [] }] }]],
  ["invalid quantity", [{ ...finalPage, postings: [{ ...posting, products: [{ sku: 170, quantity: 0 }] }] }]],
]) {
  test(`fourth shop: ${name} prevents saving any part of the batch`, async t => {
    let count = 0;
    const { app, calls, events } = await setup(t, [], {
      page(shop) {
        if (shop !== "dubaiOil") return finalPage;
        const data = pages[count++];
        if (data instanceof Error) throw data;
        return data;
      },
    });
    assert.equal((await app.inject({ method: "POST", url: "/ozon/session" })).statusCode, 500);
    assert.equal(count, pages.length);
    assert.ok(!events.includes("shop_products"));
    assert.equal(calls.length, 0);
    assert.deepEqual((await app.inject("/ozon/session")).json(), singleton);
  });
}

test("unbounded unique continuation cursors abort instead of saving a partial result", async t => {
  let count = 0;
  const { app, calls } = await setup(t, [], {
    page(shop) {
      if (shop !== "raspiv") return finalPage;
      if (++count > 1000) throw new Error("test guard");
      return { has_next: true, postings: [], cursor: String(count) };
    },
  });
  const result = await app.inject({ method: "POST", url: "/ozon/session" });
  assert.equal(result.statusCode, 500);
  assert.match(result.json().error, /page limit/);
  assert.equal(count, 1000);
  assert.equal(calls.length, 0);
});

test("missing, null and empty scanit preserve raw data and use displayed posting suffix search", async t => {
  const orders = [undefined, null, "", "  "].map((scanit, i) => {
    const order = { ...posting, posting_number: `123-000${i}-1`, scanit };
    if (scanit === undefined) delete order.scanit;
    return order;
  });
  const session = { ...singleton, shops: [{ shop: "raspiv", orders }] };
  const original = structuredClone(session);
  const { app } = await setup(t, [], { session });
  for (const [index, raw] of orders.entries()) {
    const response = await app.inject(`/ozon/packaging?limit=1&startNum=000${index}-1`);
    assert.equal(response.statusCode, 200);
    const { startIndex, orders: [order] } = response.json();
    assert.equal(startIndex, index);
    assert.equal(order.ii, "");
    assert.equal(order.displayedNum, `-000${index}-1`);
    assert.equal(order.orderNumber, raw.posting_number);
  }
  assert.deepEqual(session, original);
});
