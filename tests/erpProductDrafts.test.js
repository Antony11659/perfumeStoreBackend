import { test } from "node:test";
import assert from "node:assert/strict";
import { imageFields } from "../src/modules/erp/ozonImportPreview.js";
import { motiveV1 } from "../src/modules/erp/motiveTemplate.js";
import { prepareDrafts, standardVolume, offerKey } from "../src/modules/erp/productDrafts.js";

const shop = { id: "shop", marketplace: "Ozon", code: "motive", name: "Motive", is_active: true };
const targets = [1, 3, 5, 10, 20, 30, 50];

function fixture({ gender = "U", existing = [], archived = [], active, unknown = false, groups = [], declared, stale = false, extra = [], slots = 7, mismatch = false, offline = false } = {}) {
  const perfume = { id: "27", name: "Test Name", gender, brand: { name: "Original" },
    variants: targets.map(volume_ml => ({ volume_ml })) };
  const mappings = existing.map((volume_ml, i) => ({
    volume_ml, sku: String(i + 1), shop_id: shop.id, perfume_id: perfume.id, is_active: true, is_archived: false,
  }));
  const db = { from(table) {
    return { select() { return this; }, order() { return this; }, eq() { return this; },
      range: async () => ({ data: { perfumes: [perfume], shop_products: mappings }[table] ?? [] }) };
  } };
  const client = { async post(path, body) {
    if (path === "/v3/product/list") {
      const items = body.filter.visibility === "ARCHIVED" ? archived.map((offer_id, i) => ({ product_id: i + 99, offer_id }))
        : body.filter.visibility === "ALL" ? mappings.map(m => ({ sku: m.sku, product_id: m.sku,
          offer_id: active ?? "Test Name " + m.volume_ml + "ml" })) : [];
      if (unknown && body.filter.visibility === "ALL") items.push({ product_id: 999, sku: 999, offer_id: "Unidentified" });
      return { result: { total: items.length, items } };
    }
    if (path === "/v3/product/info/list") return { items: [...(unknown ? [{ id: 999, is_archived: false }] : []), ...mappings.map(m => ({ id: m.sku, is_archived: false,
      statuses: { moderate_status: "approved", validation_status: "success" } }))] };
    if (path === "/v4/product/info/attributes") return { result: mappings.map((m, i) => ({
      id: m.sku, description_category_id: 17028988, type_id: 93397, attributes: [
        { id: 85, values: [{ dictionary_value_id: 972992415 }] },
        { id: 9048, values: [{ value: groups[i] ?? "Exact  Model" }] },
        { id: 8163, values: [{ value: declared ?? String(m.volume_ml + 0.1) }] },
      ],
    })) };
    if (offline) throw Error("offline");
    if (path === "/v1/description-category/attribute") return { result: [
      ...[85, 9048, 8163, 8205, 22232, 23536, 4191, 8229].map(id => ({
        id, type: ({ 8163: "Decimal", 8205: "Integer", 23536: "Boolean" })[id] ?? "String",
        dictionary_id: [85, 22232, 8229].includes(id) ? 1 : 0, is_required: [85, 8205, 22232, 23536, 8229].includes(id),
      })), ...extra,
    ] };
    if (path === "/v1/description-category/attribute/values/search")
      return { result: [{ id: 972992415, value: mismatch ? "Other" : "Унисекс Стойкие" }] };
    if (path === "/v1/description-category/attribute/values")
      return { result: [body.attribute_id === 8229 ? { id: 93397, value: "Духи" } :
        { id: 971397736, value: "3303001000 - Духи." }] };
    if (path === "/v4/product/info/limit")
      return { daily_create: { limit: slots, usage: 0 }, total: { limit: 500, usage: 5 } };
    assert.fail("Unexpected marketplace operation: " + path);
  } };
  const entry = { state: "ready", lastSync: new Date(Date.now() - (stale ? 86400001 : 0)).toISOString(),
    client, products: mappings.map(m => ({ sku: m.sku })) };
  return (selected = targets, account = shop, text) => prepareDrafts(db, account, entry, perfume.id, selected, text);
}

test("all seven template variants are preview only", async () => {
  const { drafts } = await fixture()();
  assert.deepEqual(drafts.map(d => [d.volumeMl, d.price, d.width, d.height, d.depth, d.weight]), [
    [1,20,50,80,30,10], [3,6888,50,80,30,10], [5,6888,50,80,30,10], [10,6888,50,100,30,15],
    [20,6888,50,80,40,30], [30,6888,50,80,40,45], [50,6888,50,100,40,65],
  ]);
  for (const d of drafts) {
    assert.equal(d.offerId, "Test Name " + d.volumeMl + "ml");
    assert.equal(d.grouping, "Test Name");
    assert.equal(d.validation.publishable, false);
    assert.equal(d.marking, true);
    assert.equal(d.barcode, undefined);
    assert.equal(d.vat, undefined);
    assert.equal(d.perfume.originalBrand, "Original");
    assert.deepEqual(d.attributes.map(a => a.value),
      ["Унисекс Стойкие", "Test Name", String(d.volumeMl), "1800", "3303001000 — Духи", "true"]);
  }
});

test("master gender controls brand and title", async () => {
  for (const [gender, label, name, id] of [
    ["U","унисекс","Унисекс Стойкие",972992415], ["M","мужские","Мужские Стойкие",972992416],
    ["W","женские","Женские Стойкие",972992417],
  ]) {
    const { drafts: [d] } = await fixture({ gender })([5]);
    assert.equal(d.title, "Духи Test Name, " + label + ", 5 мл");
    assert.equal(d.ozonBrand, name);
    assert.equal(d.attributes[0].dictionaryId, id);
  }
  for (const gender of [null, "", "X"]) assert.equal((await fixture({ gender })()).drafts.length, 0);
});

test("partial grouping is preserved, ambiguous or mismatched cards fail closed", async () => {
  const { drafts, issues } = await fixture({ existing: [3, 10] })([3, 5]);
  assert.deepEqual(drafts.map(d => [d.volumeMl, d.grouping]), [[5, "Exact  Model"]]);
  assert.equal(issues[0].category, "Mapping conflict");
  for (const opts of [{ groups: ["A", "B"] }, { declared: "50" }, { declared: "unknown" }]) {
    assert.equal((await fixture({ existing: [3, 10], ...opts })([1])).drafts.length, 0);
  }
});

test("normalized active and archived offer collisions only block affected volumes", async () => {
  const result = await fixture({ existing: [3], active: "TEST  NAME  5mll", archived: ["test-name 10.1 мл_deleted"] })([1, 5, 10]);
  assert.deepEqual(result.drafts.map(d => d.volumeMl), [1]);
  assert.match(result.issues[0].message, /active/);
  assert.match(result.issues[1].message, /archived/);
  assert.equal(offerKey("Test name 1ml"), offerKey("test NAME 1 ML"));
});

test("reject stale data, other shops and unsupported volumes", async () => {
  assert.equal((await fixture({ stale: true })()).drafts.length, 0);
  assert.equal((await fixture()([1], { ...shop, code: "raspiv" })).drafts.length, 0);
  assert.equal((await fixture()([2])).drafts.length, 0);
  assert.deepEqual(["1.1", "3,1", 9, 20.5, 50.1, 51, 0, "5ml", null].map(standardVolume),
    [1, 3, 5, 20, 50, null, null, null, null]);
});

test("new unidentified live listings and missing configuration block preparation", async () => {
  const unknown = await fixture({ unknown: true })([10]);
  assert.equal(unknown.drafts.length, 0);
  assert.equal(unknown.issues[0].category, "Mapping conflict");
  const config = motiveV1.volumes[10];
  try {
    delete motiveV1.volumes[10];
    const missing = await fixture()([10]);
    assert.equal(missing.drafts.length, 0);
    assert.equal(missing.issues[0].category, "Missing configuration");
  } finally {
    motiveV1.volumes[10] = config;
  }
});

test("seven Ozon items use typed allowlisted fields and shared validated prose only", async () => {
  const prose = "Аромат унисекс для повседневного настроения.";
  const { importPreview: preview } = await fixture()(targets, shop, prose);
  assert.equal(preview.publishable, false);
  assert.equal(preview.payload.items.length, 7);
  assert.equal(preview.shared.filter(c => c.status === "Validated").length, 3);
  assert.ok(preview.shared.some(c => c.status === "Unverified" && c.message.includes("marking")));
  for (const [i, item] of preview.payload.items.entries()) {
    assert.equal(item.type_id, 93397);
    assert.equal(item.description_category_id, 17028988);
    assert.equal(item.price, i ? "6888" : "20");
    assert.equal(item.currency_code, "RUB");
    assert.deepEqual(item.attributes.map(a => a.id), [85, 9048, 8163, 8205, 22232, 23536, 4191]);
    assert.deepEqual(item.attributes[4].values, [{ dictionary_value_id: 971397736, value: "3303001000 - Духи." }]);
    assert.equal(item.attributes.at(-1).values[0].value, prose);
    assert.ok(preview.volumes[i].checks.some(c => c.status === "Missing" && c.message.includes("image")));
    assert.equal(item.vat, "0");
    assert.deepEqual(item.attributes[5].values, [{ value: "true" }]);
    assert.doesNotMatch(JSON.stringify(item), /Original|barcode|product_id|sku|primary_image/);
  }
  assert.equal((await fixture()(targets, shop, prose + " Монталь")).drafts.length, 0);
});

test("schema drift, insufficient limits and dictionary mismatches remain blocking", async () => {
  const { importPreview } = await fixture({ extra: [{ id: 777, is_required: true }], slots: 6, mismatch: true })();
  for (const text of ["777", "capacity", "mismatch"])
    assert.ok(importPreview.shared.some(c => ["Missing", "Blocking error"].includes(c.status) && c.message.includes(text)));
  const offline = await fixture({ offline: true })();
  assert.ok(offline.drafts.every(d => d.validation.blockers.some(c => c.message.includes("limits unavailable"))));
});

test("image contract preserves approved gallery order and rejects unsuitable inputs", () => {
  const primary = { approved: true, publicVerified: true, url: "https://cdn.example.org/p.jpg",
    width: 900, height: 1200, format: "jpg", sizeBytes: 12345 };
  const gallery = ["b", "a"].map(k => ({ ...primary, url: primary.url + k }));
  assert.deepEqual(imageFields({ primary, gallery }).fields, { primary_image: primary.url, images: gallery.map(i => i.url) });
  for (const change of [{ approved: false }, { publicVerified: false }, { width: 199 }, { format: "svg" },
    { url: "https://127.0.0.1/x" }, { sizeBytes: 10000001 }])
    assert.equal(imageFields({ primary: { ...primary, ...change }, gallery }).check.status, "Blocking error");
  assert.deepEqual(imageFields({ primary, gallery: [primary] }).fields, {});
});
