import { test } from "node:test";
import assert from "node:assert/strict";
import { imageFields } from "../src/modules/erp/ozonImportPreview.js";
import { motiveV1, marketplaceVolumeMl, validMotiveVolume } from "../src/modules/erp/motiveTemplate.js";
import { fragranceWorkspace } from "../src/modules/erp/skuMatchingService.js";
import { publicationCoverage, prepareDrafts, standardVolume, offerKey } from "../src/modules/erp/productDrafts.js";

const shop = { id: "shop", marketplace: "Ozon", code: "motive", name: "Motive", is_active: true };
const targets = [1, 3, 5, 10, 20, 30, 50];

function fixture({ name = "Test Name", id = "27", pendingJob, jobs = [], pending = [], gender = "U", existing = [], archived = [], active, unknown = false, groups = [], declared, stale = false, extra = [], slots = 7, mismatch = false, offline = false } = {}) {
  const perfume = { id, name, gender, brand: { name: "Original" },
    variants: targets.map(volume_ml => ({ id: String(volume_ml), volume_ml })) };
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
          offer_id: active ?? name + " " + m.volume_ml + "ml" })) : [];
      if (body.filter.visibility === "ALL") items.push(...pending.map(p => ({
        offer_id: p.offerId, product_id: p.id, sku: p.sku,
      })));
      if (unknown && body.filter.visibility === "ALL") items.push({ product_id: 999, sku: 999, offer_id: "Unidentified" });
      return { result: { total: items.length, items } };
    }
    if (path === "/v3/product/info/list") return { items: [...pending.filter(p => !p.unavailable).map(p => ({
      id: p.id, offer_id: p.offerId, sku: p.sku, is_archived: false, statuses: p.statuses,
    })), ...(unknown ? [{ id: 999, is_archived: false }] : []), ...mappings.map(m => ({ id: m.sku, is_archived: false,
      statuses: { moderate_status: pendingJob ? "pending" : "approved", is_created: true, validation_status: "success" } }))] };
    if (path === "/v4/product/info/attributes") return { result: [...pending.flatMap(p => p.cards ?? []), ...mappings.map((m, i) => ({
      id: m.sku, description_category_id: 17028988, type_id: 93397, attributes: [
        { id: 85, values: [{ dictionary_value_id: motiveV1.genders[gender].dictionaryId }] },
        { id: 9048, values: [{ value: groups[i] ?? "Exact  Model" }] },
        { id: 8163, values: [{ value: declared ?? String(m.volume_ml + 0.1) }] },
      ],
    }))] };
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
    publications: async () => pendingJob ? [pendingJob] : jobs, client, products: mappings.map(m => ({ sku: m.sku })) };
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
    assert.equal(d.marking, d.volumeMl !== 1);
    assert.equal(d.barcode, undefined);
    assert.equal(d.vat, undefined);
    assert.equal(d.perfume.originalBrand, "Original");
    assert.deepEqual(d.attributes.map(a => a.value),
      ["Унисекс Стойкие", "Test Name", d.volumeMl + ".1", "1800", "3303001000 — Духи", String(d.volumeMl !== 1)]);
  }
});

test("master gender controls brand and title", async () => {
  for (const [gender, label, name, id] of [
    ["U","унисекс","Унисекс Стойкие",972992415], ["M","мужские","Мужские Стойкие",972992416],
    ["W","женские","Женские Стойкие",972992417],
  ]) {
    const { drafts: [d] } = await fixture({ gender })([5]);
    assert.equal(d.title, "Духи Test Name, " + label + ", 5.1 мл");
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
    assert.deepEqual(item.attributes[5].values, [{ value: i ? "true" : "false" }]);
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

test("only exact verified publication identities localize unmapped SKU coverage", () => {
  const perfumes = [perfume("27", "Test Name"), perfume("33", "Other")];
  function perfume(id, name) { return { id, name, variants: [{ id: "183", volume_ml: 1 }] }; }
  const offerId = "Test Name 1ml";
  const row = { status: "unmatched", sku: "456", productId: "123", offerId };
  const job = { ...row, shopId: shop.id, perfumeId: "27", identity: { offer: offerId, variantId: "183" },
    taskId: "789", created: true, identityVerified: true, volume: 1, state: "mapping_pending", mapping: "pending" };
  const workspace = (changes, extra = []) => fragranceWorkspace(perfumes,
    publicationCoverage(shop.id, [row, ...extra], [[], perfumes, []], [{ ...job, ...changes }]));
  const known = workspace({});
  assert.deepEqual(known.items[0].existing, [1]);
  assert.deepEqual(known.items[1].eligible, [1]);
  for (const change of [{ sku: "123" }, { productId: "999" }, { offerId: "other" }, { shopId: "other" },
    { identityVerified: false }, { state: "submission_uncertain" }, { volume: 3 }, { mapping: "verified" }])
    assert.equal(workspace(change).items[1].status, "unknown");
  assert.equal(workspace({}, [{ ...row, sku: "999" }]).items[1].status, "unknown");
});

test("pending moderation only permits grouping for the verified matching journal", async () => {
  const pendingJob = { shopId: shop.id, perfumeId: "27", identityVerified: true, taskId: "101",
    productId: "1", sku: "1", volume: 1, created: true, mapping: "verified", state: "moderation_pending",
    offerId: "Test Name 1ml", identity: { offer: "Test Name 1ml", variantId: "1" } };
  const draft = await fixture({ pendingJob, existing: [1] })([3]);
  assert.equal(draft.drafts[0]?.grouping, "Exact  Model");
  for (const change of [{ productId: "2" }, { identityVerified: false }, { state: "failed" }])
    assert.equal((await fixture({ pendingJob: { ...pendingJob, ...change }, existing: [1] })([3])).drafts.length, 0);
});

test("all Motive payloads require the mapped title and exactly one mapped quantity", async () => {
  const expected = ["1.1", "3.1", "5.1", "10.1", "20.1", "30.1", "50.1"];
  const { drafts, importPreview } = await fixture()();
  for (const [i, v] of targets.entries()) {
    const item = importPreview.payload.items[i];
    assert.equal(drafts[i].volumeMl, v);
    assert.equal(drafts[i].marketplaceVolumeMl, expected[i]);
    assert.equal(item.offer_id, "Test Name " + v + "ml");
    assert.equal(item.name, "Духи Test Name, унисекс, " + expected[i] + " мл");
    assert.equal(standardVolume(expected[i]), v);
    assert.equal(validMotiveVolume(item, v), true);
    assert.equal(validMotiveVolume({ ...item, name: item.name.replace(expected[i], String(v)) }, v), false);
    const quantity = item.attributes.find(a => a.id === 8163);
    assert.deepEqual(quantity.values, [{ value: expected[i] }]);
    assert.equal(validMotiveVolume({ ...item, attributes: [...item.attributes, quantity] }, v), false);
    quantity.values[0].value = String(v);
    assert.equal(validMotiveVolume(item, v), false);
  }
  assert.equal(marketplaceVolumeMl(7), null);
});

test("offline Fruits of the Musk 30 ml draft uses 30.1 in the title and import JSON", async () => {
  const { drafts, importPreview } = await fixture({ name: "Fruits of the Musk" })([30]);
  assert.equal(drafts[0].volumeMl, 30);
  const [item] = JSON.parse(JSON.stringify(importPreview.payload)).items;
  assert.equal(item.offer_id, "Fruits of the Musk 30ml");
  assert.equal(item.name, "Духи Fruits of the Musk, унисекс, 30.1 мл");
  assert.equal(item.attributes.find(a => a.id === 8163).values[0].value, "30.1");
});

test("an imported task awaiting SKU verification reserves only its exact variant", () => {
  const perfumes = ["Test Name", "Other"].map((name, i) => ({
    id: String(i + 1), name, variants: [{ id: "183", volume_ml: 1 }, { id: "184", volume_ml: 3 }],
  }));
  const offerId = "Test Name 1ml";
  const row = { status: "unmatched", sku: "456", productId: "123", offerId };
  const job = { shopId: shop.id, perfumeId: "1", volume: 1, identity: { offer: offerId, variantId: "183" },
    taskId: "789", taskStatus: "imported", productId: row.productId, offerId, state: "verifying" };
  const check = changes => fragranceWorkspace(perfumes,
    publicationCoverage(shop.id, [row], [[], perfumes, []], [{ ...job, ...changes }]));
  const known = check({});
  assert.equal(known.coverage.unresolvedSkus, 1);
  assert.equal(known.unassigned.length, 0);
  assert.deepEqual(known.items[0].unknownVolumes, [1]);
  assert.deepEqual(known.items[0].existing, []);
  assert.deepEqual(known.items[0].eligible, [3]);
  assert.deepEqual(known.items[1].eligible, [1,3]);
  for (const change of [{ productId: null }, { taskStatus: "pending" }, { sku: "999" }, { rejected: true }])
    assert.equal(check(change).unassigned.length, 1);
});

for (const [name, id, gender, existing, submitted, next] of [
  ["Mango Manga", "41", "U", [], [1, 3], [5, 10, 20, 30, 50]],
  ["Amber Rose", "853", "W", [10], [50], [1, 20]],
  ["Wild Forest", "64", "M", [], [30], [3, 5]],
]) test(name + " keeps one authorized group through asynchronous sibling imports", async () => {
  const config = { name, id, gender, existing };
  const reviewed = await fixture(config)([...submitted, ...next]);
  const group = existing.length ? "Exact  Model" : name;
  const jobs = submitted.map((volume, i) => {
    const offerId = name + " " + volume + "ml";
    return { shopId: shop.id, perfumeId: id, volume, offerId, taskId: String(100 + i),
      taskStatus: "imported", state: "verifying", productId: String(200 + i),
      identity: { offer: offerId, variantId: String(volume), gtinPending: volume !== 1 },
      payload: { items: [reviewed.importPreview.payload.items[i]] } };
  });
  const pending = jobs.map((job, i) => ({ id: job.productId, sku: String(300 + i), offerId: job.offerId }));
  const run = (changes = {}, volumes = next) => fixture({ ...config, jobs: structuredClone(jobs), pending, ...changes })(volumes);
  for (const changes of [{}, { pending: [] }, { pending: pending.map(p => ({ ...p, unavailable: true })) }, { pending: pending.map(p => ({ ...p, sku: null })) },
    { jobs: jobs.map(j => ({ ...j, state: "processing", taskStatus: "moderating", productId: null })) },
    { pending: pending.map(p => ({ ...p, cards: [{ id: p.id, attributes: [{ id: 9048, values: [] }] }] })) }]) {
    const result = await run(changes);
    assert.deepEqual(result.drafts.map(d => [d.volumeMl, d.grouping]), next.map(v => [v, group]), JSON.stringify(result.issues));
    assert.deepEqual(result.importPreview.payload.items, reviewed.importPreview.payload.items.slice(submitted.length));
  }
  assert.equal((await run({ pending: [] }, submitted)).drafts.length, 0);
  for (const change of [{ statuses: { moderate_status: "rejected" } },
    ...[{ id: 9048, values: [{ value: "Another group" }] }, { id: 8163, values: [{ value: "20.1" }] },
      { id: 85, values: [{ dictionary_value_id: 99 }] }].map(a => ({ cards: [{ id: pending[0].id, attributes: [a] }] }))]) {
    assert.equal((await run({ pending: [{ ...pending[0], ...change }] })).drafts.length, 0);
  }
  assert.equal((await run({ jobs: [] })).drafts.length, 0);
});
