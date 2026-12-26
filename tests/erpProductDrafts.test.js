import { test } from "node:test";
import assert from "node:assert/strict";
import { motiveV1 } from "../src/modules/erp/motiveTemplate.js";
import { prepareDrafts, standardVolume, offerKey } from "../src/modules/erp/productDrafts.js";

const shop = { id: "shop", marketplace: "Ozon", code: "motive", name: "Motive", is_active: true };
const targets = [1, 3, 5, 10, 20, 30, 50];

function fixture({ gender = "U", existing = [], archived = [], active, unknown = false, groups = [], declared, stale = false } = {}) {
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
        { id: 9048, values: [{ value: groups[i] ?? "Exact  Model" }] },
        { id: 8163, values: [{ value: declared ?? String(m.volume_ml + 0.1) }] },
      ],
    })) };
    if (path === "/v1/description-category/attribute") return { result: [85, 9048, 8163, 8205, 22232, 23536].map(id => ({ id })) };
    assert.fail("Unexpected marketplace operation: " + path);
  } };
  const entry = { state: "ready", lastSync: new Date(Date.now() - (stale ? 86400001 : 0)).toISOString(),
    client, products: mappings.map(m => ({ sku: m.sku })) };
  return (selected = targets, account = shop) => prepareDrafts(db, account, entry, perfume.id, selected);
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
    assert.equal(d.barcode, undefined);
    assert.equal(d.vat, undefined);
    assert.equal(d.perfume.originalBrand, "Original");
    assert.deepEqual(d.attributes.map(a => a.value),
      ["Унисекс Стойкие", "Test Name", String(d.volumeMl), "1800", "3303001000 — Духи", "false"]);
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
