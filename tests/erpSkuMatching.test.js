import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import swagger from "@fastify/swagger";
import { requireErpStaff } from "../src/modules/erp/erpAuth.js";
import { erpBearer } from "../src/modules/erp/erpRoutes.js";
import erpSkuRoutes from "../src/modules/erp/erpSkuRoutes.js";
import erpMatchingRoutes from "../src/modules/erp/erpMatchingRoutes.js";
import { fragranceWorkspace, fragranceCoverage, referenceAssortment, compareProducts, fetchNonArchivedProducts, suggestMatch } from "../src/modules/erp/skuMatchingService.js";

const shop = { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "Test shop", marketplace: "Ozon", code: "fixture", is_active: true };
const other = "aaaaaaaa-0000-4000-8000-000000000002";
const perfume = { id: "9007199254740993", name: "Imagination", brand: { id: other, name: "Louis Vuitton" }, variants: [{ id: "77", volume_ml: 10 }] };
const stamp = "2026-11-24T12:00:00.123456Z";
const mappingId = "bbbbbbbb-0000-4000-8000-000000000001";
const staff = { authorization: "Bearer fixture.staff.token" };
const options = {
  post: async (path, body) => {
    if (path === "/v3/product/list") {
      if (body.filter.visibility === "REMOVED_FROM_SALE") return {
        result: { items: [{ product_id: 2 }], total: 1, last_id: "" },
      };
      assert.equal(body.filter.visibility, "ALL");
      return { result: body.last_id
        ? { items: [{ product_id: 2, sku: "456" }, { product_id: 3, sku: "789" }], total: 3, last_id: "next" }
        : { items: [{ product_id: 1, sku: "123", offer_id: "Hayati 1.17" }], total: 3, last_id: "next" } };
    }
    if (path === "/v4/product/info/attributes") {
      assert.deepEqual(body.filter.product_id, ["1"]);
      return { result: [{ id: 1, attributes: [
        { id: 85, values: [{ value: "Listing brand" }] },
        { id: 8163, values: [{ value: "10" }] },
        { id: 8962, values: [{ value: "1.17" }] },
      ] }] };
    }
    return { items: body.product_id.map(id => ({
      id, name: "Louis Vuitton Imagination 10 мл", primary_image: ["https://cdn.example/fixture.jpg"],
      is_archived: id === "3", visibility_details: { has_stock: false },
      statuses: { status_name: "Ready for sale", status_description: "Out of stock" },
    })) };
  },
};

test("paginates small pages, retrieves metadata and retries a bounded rate limit", async () => {
  const calls = [];
  const waits = [];
  const products = await fetchNonArchivedProducts({ post: async (...args) => {
    calls.push(args[0]);
    if (calls.length === 1) throw Error('Ozon API error for shop "fixture" 429: fixture');
    return options.post(...args);
  } }, async delay => waits.push(delay));
  assert.equal(calls.filter(path => path === "/v3/product/list").length, 4);
  assert.deepEqual(waits, [1000]);
  assert.deepEqual(products.map(row => row.sku), ["123", "456"]);
  assert.equal(products[0].offerId, "Hayati 1.17");
  assert.equal(products[0].productStatus, "Ready for sale");
  assert.equal(products[0].statusDescription, "Out of stock");
  assert.ok(products[0].imageUrl);
  assert.equal(products[0].removedFromSale, false);
  assert.equal(products[1].removedFromSale, true);
  await assert.rejects(fetchNonArchivedProducts({ post: async () => ({ result: { total: 3, items: [], last_id: "" } }) }), /ended before/);
});

function skuValidationFixture(listingSku, info) {
  return { post: async (path, body) => {
    if (path === "/v3/product/list") {
      const items = body.filter.visibility === "ALL"
        ? [{ product_id: 1, sku: listingSku, offer_id: "Pending offer" }, { product_id: 2, sku: "456" }]
        : [];
      return { result: { items, total: items.length, last_id: "" } };
    }
    assert.equal(path, "/v3/product/info/list");
    return { items: [
      { id: 1, is_archived: false, sku: 0, statuses: { is_created: false }, sources: [], ...info },
      { id: 2, is_archived: false },
    ] };
  } };
}

test("skips and logs uncreated products with no SKU and includes them on refresh once assigned", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const missing = [null, undefined, 0, "0"];
  for (const listingSku of missing) {
    for (const infoSku of missing) {
      const products = await fetchNonArchivedProducts(skuValidationFixture(listingSku, { sku: infoSku }), undefined, shop.code);
      assert.deepEqual(products.map(row => row.sku), ["456"]);
    }
  }
  assert.equal(warn.mock.callCount(), 16);
  for (const call of warn.mock.calls) {
    assert.deepEqual(call.arguments[1], { shopCode: shop.code, productId: "1", offerId: "Pending offer" });
  }
  const refreshed = await fetchNonArchivedProducts(skuValidationFixture(0, { sku: "123" }), undefined, shop.code);
  assert.deepEqual(refreshed.map(row => row.sku), ["123", "456"]);
  assert.equal(warn.mock.callCount(), 16);
});

test("rejects unexpected invalid primary SKUs", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const [label, listingSku, info] of [
    ["created product", 0, { statuses: { is_created: true } }],
    ["unknown creation status", 0, { statuses: {} }],
    ["missing sources", 0, { sources: undefined }],
    ["null sources", 0, { sources: null }],
    ["non-array sources", 0, { sources: {} }],
    ["populated sources", 0, { sources: [{ sku: 123 }] }],
    ["malformed listing SKU", "", { sku: "123" }],
    ["malformed info SKU", 0, { sku: "00" }],
    ["unsafe numeric SKU", Number.MAX_SAFE_INTEGER + 1, {}],
  ]) {
    await assert.rejects(fetchNonArchivedProducts(skuValidationFixture(listingSku, info), undefined, shop.code),
      { message: "Marketplace returned a missing or unsafe primary SKU." }, label);
  }
  assert.equal(warn.mock.callCount(), 0);
});

test("distinguishes conflicts and requires a unique name and a compatible volume for complete suggestions", () => {
  const mappings = [
    ["a", shop.id, true, false, 3], ["b", other, true, false, 10],
    ["c", shop.id, false, false, 10], ["d", shop.id, true, true, 10],
    ["e", shop.id, true, false, 20], ["f", shop.id, true, false, 20],
  ].map(([sku, shop_id, is_active, is_archived, volume_ml]) => ({
    sku, shop_id, is_active, is_archived, volume_ml, perfume_id: perfume.id,
  }));
  const products = [..."abcdefghi"].map(sku => ({ sku, name: "Louis Vuitton Imagination 10 ml", catalogCollision: sku === "i" }));
  const { rows, stats } = compareProducts(shop.id, products, mappings, [perfume]);
  assert.deepEqual(rows.map(row => row.status), ["matched", "otherShop", "inactive", "archived", "ambiguous", "ambiguous", "unmatched", "unmatched", "catalogConflict"]);
  assert.deepEqual(stats, { total: 9, matched: 1, unmatched: 2, conflicts: 6, ignored: 0, completion: 11.11 });
  assert.equal(rows[6].suggestion.volumeMl, 10);
  assert.equal(suggestMatch("Imagination 10 ml and 20 ml", [perfume]).volumeMl, null);
  assert.equal(suggestMatch("Imagination 10 ml", [perfume, { ...perfume, id: "2", brand: { name: "Other" } }]).perfumeId, null);
});

test("staff protects all routes and batch replay does not overwrite changed or cross-shop rows", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const warn = t.mock.method(console, "warn", () => {});
  const mapped = [];
  const detached = [{ id: mappingId, sku: "789", shop_id: shop.id }];
  let archived = false;
  let ignoreTableAvailable = true;
  const ignored = [];
  const calls = [];
  const evidenceCalls = [];
  const db = {
    from: table => ({
      upsert: async (row) => {
        if (!ignored.some(item => item.sku === row.sku && item.shop_id === row.shop_id)) ignored.push(row);
        return {};
      },
      delete: () => ({ eq: (field, shopId) => ({ eq: async (_key, sku) => {
        assert.equal(field, "shop_id");
        const index = ignored.findIndex(row => row.sku === sku && row.shop_id === shopId);
        if (index >= 0) ignored.splice(index, 1);
        return {};
      } }) }),
      select: () => {
      const query = {
        order: () => query,
        eq(column, value) {
          assert.equal(table, "perfumes");
          assert.equal(column, "is_archived");
          assert.equal(value, false);
          return query;
        },
        range: async () => table === "erp_ignored_marketplace_skus" && !ignoreTableAvailable
          ? { error: { code: "PGRST205" } } : ({ data: { erp_ignored_marketplace_skus: ignored, shops: [shop], perfumes: archived ? [] : [perfume], shop_products: mapped, erp_unmatched_skus: detached }[table] }),
      };
      return query;
    } }),
    rpc: async (name, input) => {
      calls.push({ name, input });
      if (name !== "erp_create_sku_v1") return { error: { code: name.includes("delete") ? "P0001" : "40001" } };
      const existing = mapped.find(item => item.sku === input.p_sku);
      if (existing) {
        if (input.p_allow_replay && existing.shop_id === input.p_shop_id && existing.perfume_id === input.p_perfume_id
          && existing.volume_ml === input.p_volume_ml) return { data: { ...existing, replayed: true } };
        return { error: { code: "23505" } };
      }
      const data = { id: mappingId, sku: input.p_sku, shop_id: input.p_shop_id, perfume_id: input.p_perfume_id,
        volume_ml: input.p_volume_ml, is_active: true, is_archived: false, updated_at: stamp };
      mapped.push(data);
      const detachedIndex = detached.findIndex(row => row.sku === input.p_sku);
      if (detachedIndex >= 0) detached.splice(detachedIndex, 1);
      return { data };
    },
  };
  await app.register(swagger, { openapi: { info: { title: "Fixture", version: "1" }, components: { securitySchemes: { erpBearer } } } });
  await app.register(async router => {
    router.addHook("onRequest", requireErpStaff(async token => ({ data: { user: { id: "fixture", app_metadata: { erp_staff: token === "fixture.staff.token" } } } })));
    await router.register(erpSkuRoutes, { db });
    await router.register(erpMatchingRoutes, { db, ozonFactory: code => ({
      post: async (path, body) => {
        assert.equal(code, shop.code);
        if (!body.sku) {
          const response = await options.post(path, body);
          if (body.filter?.visibility === "ALL") {
            response.result.total++;
            if (body.last_id) response.result.items.push({ product_id: 4, sku: 0 });
          }
          if (body.product_id?.includes("1")) response.items.find(item => item.id === "1").offer_id = "Imagination 10ml";
          if (body.product_id?.includes("4")) {
            Object.assign(response.items.find(item => item.id === "4"), {
              offer_id: "Pending offer", sku: 0, sources: [], statuses: { is_created: false },
            });
          }
          return response;
        }
        evidenceCalls.push(body.sku[0]);
        return { items: body.sku[0] === "123" ? [{
          id: "1", sku: "123", name: "Full Ozon title", offer_id: "Hayati 1.17", is_archived: true,
          primary_image: ["https://cdn.example/primary.jpg"], statuses: { status_name: "Archived" },
        }] : body.sku[0] === "456" ? [{
          id: "2", sku: "456", is_archived: false,
        }] : [] };
      },
    }) });
  }, { prefix: "/erp" });
  const base = "/erp/marketplaces/shops";
  const batch = base + "/" + shop.id + "/mappings/batch";
  const skuPath = "/erp/perfumes/" + perfume.id + "/skus";
  const request = (method, url, payload) => app.inject({ method, url, headers: staff, payload });
  for (const [method, url] of [["POST",batch], ["GET",base], ["GET",base+"/"+shop.id+"/coverage"], ["POST",base+"/"+shop.id+"/drafts"], ["POST","/erp/marketplaces/sync"], ["GET",base+"/"+shop.id+"/matching"],
    ["GET",base+"/"+shop.id+"/matching/123/attributes"], ["GET",base+"/"+shop.id+"/products/123"], ["PUT",base+"/"+shop.id+"/ignored/123"], ["POST",skuPath], ["PATCH",skuPath+"/"+mappingId], ["DELETE",skuPath+"/"+mappingId]]) {
    assert.equal((await app.inject({ method, url })).statusCode, 401);
    assert.equal((await app.inject({ method, url, headers: { authorization: "Bearer fixture.other.token" } })).statusCode, 403);
  }
  assert.equal(calls.length, 0);
  assert.equal((await request("GET",base)).json()[0].stats, null);
  const evidence = base + "/" + shop.id + "/products/";
  const archivedEvidence = await request("GET", evidence + "123");
  assert.equal(archivedEvidence.statusCode, 200);
  assert.deepEqual(archivedEvidence.json(), {
    sku: "123", name: "Full Ozon title", offerId: "Hayati 1.17", imageUrl: "https://cdn.example/primary.jpg",
    productStatus: "Archived", statusDescription: null, isArchived: true,
    attributes: { brands: ["Listing brand"], volumesMl: ["10"] },
  });
  const partial = await request("GET", evidence + "456");
  assert.equal(partial.statusCode, 200);
  assert.equal(partial.json().isArchived, false);
  assert.equal(partial.json().attributes, null);
  assert.equal((await request("GET", evidence + "999")).statusCode, 404);
  assert.equal((await request("GET", evidence + "123")).statusCode, 200);
  assert.deepEqual(evidenceCalls, ["123", "456", "999", "123"]);
  const matching = base + "/" + shop.id + "/matching";
  const retained = await request("GET", matching + "?status=unmatched");
  assert.equal(retained.statusCode, 200);
  assert.deepEqual(retained.json().items, []);
  const archivedRecord = { sku: "789", perfume_id: perfume.id, volume_ml: 10 };
  assert.equal((await request("POST", batch, { records: [archivedRecord] })).json().results[0].code, "ERP_SKU_SCOPE");
  assert.equal((await request("POST","/erp/marketplaces/sync",{})).statusCode, 202);
  await new Promise(resolve => setImmediate(resolve));
  const matches = await request("GET",base+"/"+shop.id+"/matching?pageSize=1&status=unmatched");
  assert.equal(matches.statusCode, 200);
  const detail = (await request("GET", base+"/"+shop.id+"/coverage")).json();
  assert.deepEqual(detail.coverage, (await request("GET", base)).json()[0].coverage);
  assert.equal(detail.items[0].status, "unknown");
  assert.equal(detail.potentialCards, 0);
  assert.equal(matches.json().items.length, 1);
  assert.equal(matches.json().items[0].suggestion.volumeMl, 10);
  assert.equal(matches.json().total, 1);
  assert.equal(matches.json().stats.total, 1);
  const enriched = (await request("GET", matching + "?includeAttributes=true")).json();
  assert.equal(enriched.items[0].suggestion.extractedPerfumeName, "Imagination");
  assert.equal(enriched.items[0].suggestion.brandId, perfume.brand.id);
  assert.equal(enriched.items[0].suggestion.registeredVariant.id, "77");
  assert.ok(enriched.items[0].suggestion.evidence.includes("attribute: 10 ml"));
  assert.deepEqual(enriched.items[0].attributes, { brands: ["Listing brand"], volumesMl: ["10"] });
  const removed = (await request("GET", matching + "?sale=removed")).json();
  assert.deepEqual(removed.items.map(item => item.sku), ["456"]);
  const ignorePath = base + "/" + shop.id + "/ignored/123";
  assert.equal((await request("PUT", ignorePath, { ignored: true })).statusCode, 200);
  assert.equal((await request("GET", matching + "?status=unmatched")).json().total, 0);
  assert.equal((await request("GET", matching + "?status=ignored")).json().stats.ignored, 1);
  assert.equal((await request("POST", batch, { records: [{ sku: "123", perfume_id: perfume.id, volume_ml: 10 }] })).json().results[0].code, "ERP_SKU_IGNORED");
  await request("POST", "/erp/marketplaces/sync", { shopId: shop.id });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual((await request("GET", matching + "?status=ignored")).json().items.map(item => item.sku), ["123"]);
  assert.equal((await request("PUT", ignorePath, { ignored: false })).statusCode, 200);
  ignoreTableAvailable = false;
  assert.equal((await request("GET", matching)).json().ignoreAvailable, false);
  ignoreTableAvailable = true;
  assert.deepEqual((await request("GET", matching + "/123/attributes")).json(), {
    brands: ["Listing brand"], volumesMl: ["10"],
  });
  assert.equal((await request("GET", matching + "/789/attributes")).statusCode, 404);
  assert.equal((await request("POST", batch, { records: [archivedRecord] })).json().results[0].code, "ERP_SKU_SCOPE");
  assert.equal(detached.length, 1);
  const records = [{ sku: "123", perfume_id: perfume.id, volume_ml: 10 }];
  assert.equal((await request("POST",batch,{records})).json().results[0].status, "registered");
  assert.equal((await request("POST",batch,{records})).json().results[0].status, "alreadyRegistered");
  assert.equal((await request("POST",batch,{records:[{ ...records[0], volume_ml: 3 }]})).json().results[0].status, "conflict");
  assert.equal((await request("POST",batch,{records:[{ ...records[0], sku: "999" }]})).json().results[0].code, "ERP_SKU_SCOPE");
  assert.equal((await request("POST",skuPath,{sku:123,shop_id:shop.id,volume_ml:10})).statusCode,400);
  assert.equal((await request("PATCH",skuPath+"/"+mappingId,{expected_updated_at:stamp,is_archived:true})).json().code,"ERP_SKU_STALE");
  assert.equal((await request("DELETE",skuPath+"/"+mappingId)).json().code,"ERP_SKU_DEPENDENCY");
  assert.equal(mapped.length, 1);
  const previousMappings = structuredClone(mapped);
  const previousDetached = structuredClone(detached);
  const previousCallCount = calls.length;
  assert.equal((await request("POST", "/erp/marketplaces/sync", { shopId: shop.id })).statusCode, 202);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await request("GET", base)).json()[0].state, "ready");
  assert.equal((await request("GET", matching)).json().items.find(item => item.sku === "123").status, "matched");
  assert.deepEqual(mapped, previousMappings);
  assert.deepEqual(detached, previousDetached);
  assert.equal(calls.length, previousCallCount);
  assert.deepEqual(warn.mock.calls.at(-1).arguments[1], { shopCode: shop.code, productId: "4", offerId: "Pending offer" });
  archived = true;
  const afterArchive = (await request("GET", base + "/" + shop.id + "/matching")).json();
  assert.equal(afterArchive.items.find(item => item.sku === "123").status, "matched");
  assert.ok(afterArchive.items.filter(item => item.status === "unmatched").every(item => item.suggestion.perfumeId === null));
  assert.equal(app.swagger().paths["/erp/marketplaces/shops/{shopId}/mappings/batch"].post.security[0].erpBearer.length, 0);
});

test("coverage separates unique listings, uncertain identities and confirmed gaps", () => {
  const assortment = referenceAssortment([perfume, { ...perfume, id: "2" }, { ...perfume, id: "3" },
    { ...perfume, id: "4", is_archived: true }]);
  const row = (perfumeId, extra) => ({ status: "matched", mapping: { perfumeId, volumeMl: 10 }, ...extra });
  const rows = [row(perfume.id), row(perfume.id), row("4"), row("2", { status: "ambiguous" }),
    row("3", { removedFromSale: true }), row("3", { ignored: true })];
  assert.deepEqual(fragranceCoverage(assortment, rows), { total: 3, listed: 1, missing: 1, unknown: 1, unresolvedSkus: 1 });
  assert.equal(fragranceCoverage(assortment, [...rows, { status: "unmatched" }]).unknown, 2);
  assert.equal(fragranceCoverage(assortment, [...rows, row("2")]).unknown, 0);
  assert.equal(fragranceCoverage(assortment, [row("2", { mapping: { perfumeId: "2", volumeMl: 99 } })]).listed, 0);
  assert.equal(fragranceCoverage(assortment, null).missing, null);
  assert.equal(fragranceCoverage(assortment, []).missing, 3);
});

test("preparation counts only registered, missing, unambiguous volumes", () => {
  const catalog = [perfume, { ...perfume, id: "2" }, { ...perfume, id: "3", is_archived: true }];
  const mapping = { perfumeId: perfume.id, volumeMl: 10 };
  const rows = [{ mapping, status: "matched" }, { mapping: { ...mapping, volumeMl: 5 }, status: "ambiguous" }];
  const result = fragranceWorkspace(catalog, rows);
  assert.deepEqual(result.coverage, fragranceCoverage(referenceAssortment(catalog), rows));
  assert.deepEqual(result.items.map(i => i.status), ["partial", "missing"]);
  assert.deepEqual(result.items[0].unknownVolumes, [5]);
  assert.deepEqual(result.items[0].eligible, []);
  assert.deepEqual(result.items[1].eligible, [10]);
  assert.equal(result.potentialCards, 1);
  assert.equal(fragranceWorkspace(catalog, null).potentialCards, null);
  assert.equal(fragranceWorkspace(catalog, [...rows, { status: "otherShop" }]).potentialCards, 0);
});
