import { registeredVolumeMl } from "../src/modules/erp/motiveTemplate.js";
import { fiveOffer, fiveGtin, fiveDescription, extraMethods, registration, certificateId } from "../src/modules/erp/ozonFivePilot.js";
import { pilotFor } from "../src/modules/erp/ozonPilot.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import Fastify from "fastify";
import { publicationHistory } from "../src/modules/erp/ozonPublicationJournal.js";
import { createPublication, reconcilePublicationSkus, confirmation, reviews } from "../src/modules/erp/ozonPublication.js";
import { checksum, motiveId, pilotDescription, approved, offer, validPilot } from "../src/modules/erp/ozonPilot.js";
import { tracedMaster } from "../src/modules/erp/motiveReviewCutout.js";
import { reconciliationItem, verifyGallery } from "../src/modules/erp/ozonReconciliation.js";
import { digest } from "../src/modules/erp/erpImageStudioRunner.js";
import { registerPublication } from "../src/modules/erp/ozonPublicationRoutes.js";

const input = { shopId: motiveId, staff: { id: "staff", erpStaff: true }, perfumeId: "27", volume: 10,
  stagingJobId: "aaaaaaaa-0000-4000-8000-000000000001",
  description: pilotDescription };
const shop = { id: input.shopId, code: "motive", name: "Motive Parfuma", marketplace: "Ozon", is_active: true };
const perfume = { id: "27", name: "Fruits of the Musk", brand: { name: "Montale" }, gender: "U", fragrance_family: "Floral Fruity",
  variants: [{ volume_ml: 10 }], images: [{ is_primary: true, image_type: "master",
    image_url: "https://example.org/27/master-v1-" + tracedMaster + ".webp" }] };
const db = { from(table) {
  return { select() { return this; }, order() { return this; }, eq() { return this; },
    maybeSingle: async () => ({ data: perfume }),
    range: async () => ({ data: { perfumes: [perfume], shops: [shop] }[table] ?? [] }) };
} };

async function fixture(t, options = {}, request = input) {
  const input = request;
  const general = !!input.offerId;
  const { approved, offer } = general ? { approved: pilotFor(5).approved, offer: input.offerId } : pilotFor(input.volume);
  const five = general || input.volume === 5;
  let marked = false, bound = !!options.alreadyBound;
  const root = await mkdtemp(join(tmpdir(), "pilot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = [];
  let status = "generated", item, codes = options.empty ? [] : ["OZN456"];
  const images = approved.map((sha256,i) => ({ sha256,
    url: "https://s3.twcstorage.ru/fixture/ozon-staging/motive/" + input.stagingJobId + "/" + sha256 + (i ? ".png" : ".jpg") }));
  function inspect(id, scope) {
    assert.equal(id, input.stagingJobId);
    assert.deepEqual(scope, { owner: "staff", shopId: shop.id, perfumeId: input.perfumeId });
    return { jobId: id, ...scope, gender: "U", name: general ? "Black Aoud" : perfume.name, expiresAt: new Date(Date.now()+3600000).toISOString(), status, templateVersion: 1, sourceSha256: tracedMaster,
      galleries: [{ volume: input.volume, images: images.map(f => ({ ...f, publicVerified: status === "staged" })) }] };
  }
  const staging = { inspect, reserve: inspect, stage() { log.push("stage"); status = "staged"; },
    status: () => ({ status }), record(id, scope, event) {
      if (event.status === "import_verified") assert.deepEqual(event.verifiedByVolume[input.volume], approved);
      status = event.status;
    },
    cleanup() {
      assert.equal(status, "import_verified");
      log.push("cleanup");
      if (options.cleanupFail) return false;
      status = "cleaned";
      return true;
    } };
  const client = { async post(path, body, requestOptions) {
    if (options.missing && path.includes("/marking/")) assert.fail("Missing GTIN accessed marking");
    if (five && path === extraMethods[2]) return { result: { certificate_id: certificateId,
      certificate_number: registration, status_code: "approved", type_code: "declaration",
      issue_date: "2020-01-01", expire_date: general ? "2031-10-29" : "2099-01-01" } };
    if (general && path === extraMethods[0] && !body.skus)
      return { cursor: "", response: [{ sku: 22, gtins: options.conflict ? [{ gtin: fiveGtin }] : [] }] };
    if (general && options.delayed && !marked && path === extraMethods[0]) return { response: [] };
    if (five && path === extraMethods[0]) return { response: [{ sku: body.skus[0], gtins: options.manualCodes ?? (marked ? [{ gtin: fiveGtin }] : []) }] };
    if (five && path === extraMethods[1]) {
      assert.deepEqual(body.sku_gtin_pairs, [{ sku: 456, gtin: fiveGtin }]);
      log.push("mark");
      marked = true;
      return {};
    }
    if (five && path === extraMethods[3]) {
      assert.deepEqual(body, { certificate_id: certificateId, skus: ["456"] });
      log.push("bind");
      if (options.bindingTimeout) throw Error("timeout");
      bound = true;
      return { result: true };
    }
    if (five && path === extraMethods[4]) return { total: Number(bound),
      products: bound ? [{ sku: 456, offer_id: offer, status: options.bindingStatus ?? "approved" }] : [] };
    if (path === "/v1/roles") return { roles: [{ methods: [...(options.missing ? extraMethods.slice(2) : five ? extraMethods : []),"/v3/product/import", "/v1/product/import/info",
      "/v3/product/info/list", "/v4/product/info/attributes", "/v1/barcode/generate", "/v4/product/info/limit"] }] };
    if (path.endsWith("/tree")) return { result: [{ disabled: false, children: [{ disabled: false,
      description_category_id: 17028988, children: [{ disabled: false, type_id: 93397 }] }] }] };
    if (path === "/v3/product/list") {
      const items = options.collision === body.filter.visibility ? [{ product_id: 33, sku: 45,
        offer_id: "FRUITS of the Musk 10 ml" }] : [];
      return { result: { items, total: items.length } };
    }
    const product = { ...item, id: 123, sku: 456, is_archived: false, barcodes: codes, vat: "0.00",
      price: options.price ?? "6888.00", statuses: { is_created: true, validation_status: "success",
        moderate_status: options.moderation ?? "approved" } };
    if (options.liveVolume && item && path === "/v4/product/info/attributes") {
      product.attributes = structuredClone(item.attributes);
      product.attributes.find(a => a.id === 8163).values[0].value = options.liveVolume;
    }
    if (options.missingSku) product.sku = 0;
    if (options.missingAttributeSku && path === "/v4/product/info/attributes") delete product.sku;
    if (options.duplicate && item) {
      product.sku = 0;
      product.errors = [{ code: "SPU_ALREADY_EXISTS_IN_ANOTHER_ACCOUNT" }];
      product.statuses.is_created = false;
    }
    if (path === "/v3/product/info/list") return { items: item ? [product] : [{ id: 33, is_archived: false }] };
    if (path === "/v4/product/info/attributes") return { result: [product] };
    if (path === "/v3/product/import") {
      log.push("import");
      item = body.items[0];
      options.captureImport?.(structuredClone(body));
      if (options.timeout) throw Error("timeout");
      if (options.acceptDelay) requestOptions.onRetryAfter(options.acceptDelay);
      return { result: { task_id: 789 } };
    }
    if (path === "/v1/product/import/info") {
      assert.deepEqual(body, { task_id: 789 });
      log.push("poll");
      if (options.retryAfter) throw Object.assign(Error("slow down"), { status: 429, retryAfter: options.retryAfter });
      return { result: { items: [{ status: options.task ?? "imported", offer_id: offer, product_id: 123, errors: options.historicalDuplicate ? [{ code: "SPU_ALREADY_EXISTS_IN_ANOTHER_ACCOUNT" }] : options.taskDuplicate ? product.errors : [] }] } };
    }
    if (path === "/v1/barcode/generate") {
      assert.deepEqual(body, { product_ids: ["123"] });
      log.push("generate");
      if (options.codeError) return { errors: [{}] };
      codes = ["OZN456"];
      return { errors: [] };
    }
    if (path === "/v1/description-category/attribute") return { result: [
      ...[85, 9048, 8163, 8205, 22232, 23536, 4191, 8229].map(id => ({
        id, type: ({ 8163: "Decimal", 8205: "Integer", 23536: "Boolean" })[id] ?? "String",
        dictionary_id: [85, 22232, 8229].includes(id) ? 1 : 0, is_required: [85, 8205, 22232, 23536, 8229].includes(id),
      })),
    ] };
    if (path === "/v1/description-category/attribute/values/search")
      return { result: [{ id: 972992415, value: "Унисекс Стойкие" }] };
    if (path === "/v1/description-category/attribute/values")
      return { result: [body.attribute_id === 8229 ? { id: 93397, value: "Духи" } :
        { id: 971397736, value: "3303001000 - Духи." }] };
    if (path === "/v4/product/info/limit")
      return { daily_create: { limit: options.slots ?? 7, usage: 0 }, total: { limit: 500, usage: 5 } };
    assert.fail(path);
  } };
  const entry = { state: "ready", lastSync: new Date().toISOString(), client, products: [] };
  const deps = { db, snapshots: new Map([[shop.id, entry]]), staging, root, wait: async () => {},
    env: { ERP_OZON_PRODUCT_PUBLICATION_ENABLED: "true", ERP_OZON_PILOT_OWNER_ID: input.staff.id },
    verifyImages: async () => {
      if (options.cdnFail) throw Error();
      return approved.map(source => ({ source }));
    } };
  if (five) {
    const source = "4f67992a-480f-4e95-947e-8f981fbae9db";
    deps.snapshots.set(source, { client: { post: async (path, body) => {
      if (path === extraMethods[2]) {
        const { result } = await client.post(path, body);
        return { result: { ...result, certificate_id: options.sourceCertificate ?? 6329510 } };
      }
      if (path === extraMethods[4]) {
        assert.equal(body.certificate_id, 6329510);
        return { total: 2, products: body.last_id === 123
          ? [{ sku: 3169689806, offer_id: "Fruits Of The Musk 5ml", status: options.sourceStatus ?? "approved" }]
          : [{ sku: 123 }] };
      }
      return path.endsWith("/attributes")
      ? { result: [{ sku: 3169689806, offer_id: "Fruits Of The Musk 5ml", attributes: [{ id: 8163, values: [{ value: "5.1" }] }] }] }
      : ({ response: [{ sku: 3169689806, gtins: [{ gtin: fiveGtin }] }] });
    } } });
    deps.db = { from(table) {
      const q = db.from(table);
      if (table === "perfumes") q.range = async () => ({ data: [{ ...perfume, variants: [{ volume_ml: 5 }] }] });
      if (table === "shop_products") q.maybeSingle = async () => ({ data: { perfume_id: 27, volume_ml: 5 } });
      if (table === "product_gtins") q.maybeSingle = async () => ({ data: { gtin: fiveGtin, source_shop_id: source,
        source_sku: "3169689806", source_offer_id: "Fruits Of The Musk 5ml", verification_status: "source_matched",
        perfume_variants: { perfume_id: 27, volume_ml: 5 } } });
      return q;
    } };
  }
  if (general) {
    const source = deps.snapshots.get("4f67992a-480f-4e95-947e-8f981fbae9db");
    const original = source.client.post;
    source.client.post = async (path, body) => {
      const result = await original(path, body);
      if (path.endsWith("/attributes")) result.result[0].attributes[0].values[0].value = options.sourceVolume ?? String(input.volume);
      return JSON.parse(JSON.stringify(result).replaceAll("Fruits Of The Musk 5ml", options.liveOffer ?? options.sourceOffer ?? offer));
    };
    const master = { ...perfume, name: "Black Aoud", id: input.perfumeId, variants: [{ id: "226", volume_ml: input.volume }],
      images: [{ ...perfume.images[0], image_url: "https://s3.twcstorage.ru/test/33/master-v1-" + tracedMaster + ".webp" }] };
    const sourceMapping = { perfume_id: "33", volume_ml: input.volume, is_active: true, is_archived: false };
    let mapping;
    deps.env.ERP_OZON_MOTIVE_PUBLICATION_ENABLED = "true";
    deps.db = {
      async rpc(name, args) {
        log.push("map");
        assert.equal(name, "erp_create_sku_v1");
        assert.equal(args.p_sku, "456");
        assert.equal(args.p_shop_id, shop.id);
        assert.equal(args.p_perfume_id, input.perfumeId);
        assert.equal(args.p_volume_ml, input.volume);
        if (!options.mappingFailure) mapping = options.wrongMapping ? { ...sourceMapping, volume_ml: 50 } : sourceMapping;
        return {};
      },
      from(table) {
        const q = db.from(table), filters = {};
        q.eq = (k,v) => { filters[k] = v; return q; };
        if (table === "perfumes") {
          q.range = async () => ({ data: [master] });
          q.maybeSingle = async () => ({ data: master });
        }
        if (table === "perfume_variants") q.maybeSingle = async () => ({ data: { id: "226" } });
        if (table === "shop_products") q.maybeSingle = async () => ({ data: filters.shop_id === shop.id ? mapping : { ...sourceMapping, ...options.sourceMapping } });
        if (table === "product_gtins") q.maybeSingle = async () => ({ error: options.registryError, data: options.missing ? null : {
          gtin: fiveGtin, source_shop_id: "4f67992a-480f-4e95-947e-8f981fbae9db", source_sku: "3169689806",
          source_offer_id: options.sourceOffer ?? offer, verification_status: "verified", ...options.registry } });
        return q;
      },
    };
  }
  const api = createPublication(deps, input.volume, input.offerId);
  const review = await api.preflight(input);
  const reviewed = { ...input, checksum: review.checksum, galleryChecksum: review.galleryChecksum };
  const prepare = { ...reviewed, complianceConfirmed: true, evidence: Object.fromEntries(reviews.map(k => [k, "fixture only"])) };
  if (five) {
    prepare.evidence.disclosures = registration;
    prepare.evidence.marking = options.missing
      ? input.volume === 1 ? "1 ml sample exemption" : "GTIN pending — manual assignment required"
      : fiveGtin;
    prepare.declarationCoversFive = true;
  }
  const approve = async () => ({ ...reviewed, confirmation: general ? "Publish " + offer + " to Motive for " + (input.volume === 1 ? 20 : 6888) + " RUB." : five ? confirmation.replace("10 ml","5 ml") : confirmation, ticket: (await api.prepare(prepare)).ticket });
  return { api, deps, log, review, images, prepare, approve, publish: async () => api.publish(await approve()),
    restart: job => createPublication(deps, input.volume, input.offerId).resume(input, job.jobId) };
}

test("read-only pilot schema, exact gallery, VAT, permissions and closed gates", async t => {
  const { api, review, deps, log, images, prepare } = await fixture(t);
  assert.ok(review.canPrepare && review.blockers.length === 3);
  assert.ok(validPilot(review.payload));
  const [item] = review.payload.items;
  assert.equal(item.vat, "0");
  assert.equal(item.price, "6888");
  assert.deepEqual([item.primary_image,...item.images], images.map(f => f.url));
  assert.deepEqual(item.attributes.map(a => a.id), [85,9048,8163,8205,22232,23536,4191]);
  assert.ok(!("barcode" in item));
  for (const patch of [{ staff: {} }, { volume: 5 }, { shopId: "other" }, { perfumeId: "28" },
    { description: "Дизайнер Montale" }]) await assert.rejects(api.prepare({ ...prepare, ...patch }));
  await assert.rejects(api.prepare({ ...prepare, checksum: "stale" }));
  await assert.rejects(api.prepare({ ...prepare, complianceConfirmed: false }));
  await assert.rejects(createPublication({ ...deps, env: {} }).prepare(prepare));
  images.reverse();
  await assert.rejects(api.prepare(prepare));
  assert.deepEqual(log, []);
});

test("previous unmarked payload and its approval checksum cannot be reused", async t => {
  const { api, review, prepare, log } = await fixture(t);
  const old = structuredClone(review.payload);
  const marking = old.items[0].attributes.find(a => a.id === 23536).values[0];
  assert.equal(marking.value, "true");
  marking.value = "false";
  assert.equal(validPilot(old), false);
  assert.notEqual(checksum(old), review.checksum);
  await assert.rejects(api.prepare({ ...prepare, checksum: checksum(old) }), /Reviewed payload changed/);
  marking.value = true;
  assert.equal(validPilot(old), false);
  assert.deepEqual(log, []);
});

test("all publication routes require staff", async () => {
  const routes = [];
  registerPublication((...args) => routes.push(args), {});
  assert.deepEqual(routes.map(r => r[1].split("/").pop()), ["publication","5ml",":perfumeId","preflight","prepare","submit","recover"]);
  for (const route of routes) {
    await route.at(-1)({}, { header() {}, code(n) { assert.equal(n,403); return { send() {} }; } });
  }
});

for (const options of [{ slots: 0 }, { collision: "ALL" }, { collision: "ARCHIVED" }])
  test("blocks before staging " + JSON.stringify(options), async t => {
    const f = await fixture(t, options);
    await assert.rejects(f.publish());
    assert.deepEqual(f.log, []);
  });

for (const [options, state] of [
  [{}, "completed"], [{ empty: true }, "completed"], [{ task: "failed" }, "failed"],
  [{ task: "skipped" }, "failed"], [{ task: "pending" }, "processing"], [{ task: "unknown" }, "processing"],
  [{ timeout: true }, "submission_uncertain"], [{ empty: true, codeError: true }, "barcode_pending"],
  [{ moderation: "pending" }, "moderation_pending"], [{ moderation: "declined" }, "failed"],
  [{ price: "20" }, "failed"], [{ cdnFail: true }, "verifying"], [{ cleanupFail: true }, "cleanup_pending"],
]) test("mock import " + JSON.stringify(options), async t => {
  const f = await fixture(t, options);
  const first = f.publish();
  await assert.rejects(f.publish());
  const job = await first;
  assert.equal(job.state, state, JSON.stringify(job.errors));
  assert.equal(job.taskId, options.timeout ? null : "789");
  if (state === "completed") {
    assert.equal(job.productId, "123");
    assert.equal(job.sku, "456");
    assert.equal(job.gallery, "verified");
    assert.equal(job.barcode, "verified");
  }
  if (options.timeout) assert.equal(job.unconfirmedProductId, "123");
  assert.equal(f.log.includes("cleanup"), ["completed","cleanup_pending"].includes(state));
  if (options.task === "pending") assert.equal(f.log.filter(v => v === "poll").length, 4);
  await assert.rejects(f.publish());
  assert.equal(await f.api.status({ ...input, staff: { ...input.staff, id: "another" } }), null);
  const recover = options.cleanupFail || options.task === "pending" || options.moderation === "pending" || options.cdnFail;
  if (recover) Object.assign(options, { task: "imported", cleanupFail: false, moderation: "approved", cdnFail: false });
  assert.equal((await f.restart(job)).state, recover ? "completed" : state);
  assert.equal(f.log.filter(v => v === "generate").length, options.empty ? 1 : 0);
  assert.equal(f.log.filter(v => v === "import").length, 1);
});

test("journal rejects payload edits", async t => {
  const f = await fixture(t, { task: "pending" });
  const job = await f.publish();
  const file = join(f.deps.root, "motive-27-10.json");
  await writeFile(file, (await readFile(file, "utf8")).replace("6888","20"));
  await assert.rejects(f.restart(job));
});

test("CDN verification accepts recompression and rejects reordered or off-domain images", async () => {
  const originals = new Map(), urls = [], cdn = new Map();
  for (const background of ["red","blue","pink","green"]) {
    const raw = await sharp({ create: { width: 600, height: 800, channels: 3, background } }).png().toBuffer();
    originals.set(digest(raw), raw);
    urls.push("https://cdn.ozone.ru/" + background);
    cdn.set(urls.at(-1), await sharp(raw).jpeg().toBuffer());
  }
  const check = () => verifyGallery({ primary_image: urls.slice(0,1), images: urls.slice(1) },
    [...originals.keys()], sha => originals.get(sha), url => new Response(cdn.get(url.href), { headers: { "content-type": "image/jpeg" } }));
  assert.equal((await check()).length, 4);
  urls.reverse();
  await assert.rejects(check(), /mismatch/);
  urls[0] = "https://example.org/image";
  await assert.rejects(check(), /CDN/);
});

test("no resubmission when the process stopped at the network boundary", async t => {
  const f = await fixture(t, { timeout: true });
  const result = await f.publish();
  const file = join(f.deps.root, "motive-27-10.json");
  const journal = JSON.parse(await readFile(file));
  journal.state = "submitting";
  await writeFile(file, JSON.stringify(journal));
  const recovered = await f.restart(result);
  assert.equal(recovered.state, "submission_uncertain");
  assert.equal(f.log.filter(v => v === "import").length, 1);
});

test("barcode generation timeout never retries, even on restart", async t => {
  const f = await fixture(t, { empty: true });
  const client = f.deps.snapshots.get(input.shopId).client;
  const post = client.post;
  let attempts = 0;
  client.post = async (path, ...args) => {
    if (path === "/v1/barcode/generate") { attempts++; throw Error("timeout"); }
    return post(path, ...args);
  };
  const job = await f.publish();
  assert.equal(job.state, "barcode_pending");
  assert.equal((await f.restart(job)).state, "barcode_pending");
  assert.equal(attempts, 1);
  assert.ok(!f.log.includes("cleanup"));
});

test("reservation mismatch stops transmission and preserves the job", async t => {
  const f = await fixture(t);
  const inspect = f.deps.staging.inspect;
  f.deps.staging.reserve = (...args) => ({ ...inspect(...args), shopId: "other" });
  assert.equal((await f.publish()).state, "preflight_failed");
  assert.deepEqual(f.log, ["stage"]);
});

test("preflight distinguishes unavailable evidence from revoked rights and disabled types", async t => {
  const { deps, api, log } = await fixture(t);
  const client = deps.snapshots.get(input.shopId).client;
  const post = client.post;
  const run = async (roles, tree) => {
    client.post = async (path, body) => {
      if (path === "/v1/roles") return roles();
      if (path.endsWith("/tree")) return tree();
      return post(path, body);
    };
    return (await api.preflight(input)).blockers;
  };
  const failed = await run(() => { throw Error('Ozon API error for shop "motive" 429: private'); },
    () => { throw new DOMException("private", "TimeoutError"); });
  assert.match(failed.join(" "), /roles .*HTTP 429/);
  assert.match(failed.join(" "), /tree .*timeout/);
  assert.doesNotMatch(failed.join(" "), /private|Missing Ozon|Type 93397 disabled/);
  const invalid = await run(() => ({ roles: [{}] }), () => ({ result: {} }));
  assert.equal(invalid.filter(b => b.startsWith("Unexpected")).length, 2);
  const denied = await run(() => ({ roles: [{ methods: ["/v3/product/import"] }] }), async () => {
    const tree = await post("/v1/description-category/tree");
    tree.result[0].children[0].children[0].disabled = true;
    return tree;
  });
  assert.ok(denied.includes("Type 93397 disabled."));
  assert.match(denied.join(" "), /Missing Ozon permissions: \/v1\/product\/import\/info/);
  assert.deepEqual(log, []);
});

test("owner ticket binds the immutable review and is consumed on mismatch", async t => {
  const f = await fixture(t);
  await assert.rejects(f.api.prepare({ ...f.prepare, evidence: {} }), /vat/);
  await assert.rejects(f.api.prepare({ ...f.prepare, staff: { erpStaff: true, id: "another" } }), /owner/);
  for (const patch of [{ checksum: "0".repeat(64) }, { galleryChecksum: "0".repeat(64) },
    { description: pilotDescription + " " }, { stagingJobId: "other" }, { confirmation: "" }]) {
    const signed = await f.approve();
    await assert.rejects(f.api.publish({ ...signed, ...patch }), /changed/);
    await assert.rejects(f.api.publish(signed), /consumed/);
  }
  const signed = await f.approve();
  await assert.rejects(createPublication(f.deps).publish(signed), /consumed/);
  f.deps.env.ERP_OZON_PRODUCT_PUBLICATION_ENABLED = "false";
  await assert.rejects(f.api.publish(signed), /disabled/);
  assert.deepEqual(f.log, ["stage"]);
});

const dynamic = { ...input, perfumeId: "33", volume: 3, offerId: "Black Aoud 3ml",
  description: "Black Aoud — аромат унисекс с мягким и выразительным характером для повседневного образа." };

test("documentation rate limit before staging reports only the failed read and preserves review safety", async t => {
  const f = await fixture(t, {}, dynamic);
  const source = f.deps.snapshots.get("4f67992a-480f-4e95-947e-8f981fbae9db").client;
  const original = source.post;
  const warnings = [], waits = [];
  f.deps.log = { warn: data => warnings.push(data) };
  f.deps.wait = async ms => waits.push(ms);
  source.post = async (path, body) => {
    if (path === extraMethods[4])
      throw Object.assign(Error('Ozon API error for shop "raspiv" 429: private'), { retryAfter: "3" });
    return original(path, body);
  };
  await assert.rejects(f.api.prepare(f.prepare), error => {
    assert.match(error.message, /3 ml: Raspiv .*certificate.*list .*HTTP 429/);
    assert.doesNotMatch(error.message, /private|gallery|payload|history/i);
    return true;
  });
  assert.deepEqual(waits, [3000,3000]);
  assert.equal(warnings.length, 3);
  assert.doesNotMatch(JSON.stringify(warnings), /private/);
  assert.deepEqual(f.log, []);
  assert.equal(await f.api.status(dynamic), null);
});

test("transient marking read retries only that read and staging preserves both checksums", async t => {
  const f = await fixture(t, {}, dynamic);
  const client = f.deps.snapshots.get(motiveId).client;
  const post = client.post;
  let attempts = 0;
  client.post = async (path, body, options) => {
    if (path === extraMethods[0] && attempts++ === 0) throw new DOMException("private", "TimeoutError");
    return post(path, body, options);
  };
  const staged = await f.api.prepare(f.prepare);
  assert.equal(attempts, 3);
  assert.equal(staged.galleryChecksum, f.review.galleryChecksum);
  assert.equal(staged.checksum, f.review.checksum);
  assert.deepEqual(f.log, ["stage"]);
});

test("post-staging declaration denial retains images, issues no ticket and never reports changed images", async t => {
  const f = await fixture(t, {}, dynamic);
  const client = f.deps.snapshots.get(motiveId).client;
  const post = client.post;
  let failures = 0;
  client.post = async (path, body, options) => {
    if (path === extraMethods[2] && f.log.includes("stage")) {
      failures++;
      throw Error('Ozon API error for shop "motive" 403: private');
    }
    return post(path, body, options);
  };
  await assert.rejects(f.api.prepare(f.prepare), error => {
    assert.match(error.message, /Motive .*certificate.*HTTP 403/);
    assert.doesNotMatch(error.message, /private|payload|gallery/i);
    return true;
  });
  assert.equal(failures, 1);
  assert.deepEqual(f.log, ["stage"]);
  assert.equal(await f.api.status(dynamic), null);
});

test("submission maps before independent declaration and moderation verification", async t => {
  const options = { bindingStatus: "background_check", moderation: "pending" };
  const f = await fixture(t, options, dynamic);
  const created = await f.api.publish(await f.approve(), true);
  assert.equal(created.state, "product_created");
  assert.equal(created.mapping, "verified");
  assert.equal(created.identityVerified, true);
  assert.deepEqual(f.log, ["stage","import","poll","map","bind"]);
  const pending = await f.restart(created);
  assert.equal(pending.bindingStatus, "background_check");
  assert.equal(pending.cleanup, "retained");
  assert.equal(pending.mapping, "verified");
  options.bindingStatus = "approved";
  assert.equal((await f.restart(pending)).state, "moderation_pending");
  options.moderation = "approved";
  assert.equal((await f.restart(pending)).state, "completed");
  assert.deepEqual(f.log, ["stage","import","poll","map","bind","mark","cleanup"]);
});

test("general publication retains mapping failures and resumes without another write to Ozon", async t => {
  const options = { mappingFailure: true };
  const f = await fixture(t, options, dynamic);
  assert.deepEqual(f.review.canPrepare, true, f.review.blockers.join(" "));
  const job = await f.publish();
  assert.equal(job.state, "mapping_pending");
  assert.equal(job.cleanup, "retained");
  options.mappingFailure = false;
  const result = await f.restart(job);
  assert.equal(result.state, "completed");
  assert.equal(result.mapping, "verified");
  assert.equal(result.identity.variantId, "226");
  assert.deepEqual(f.log, ["stage","import","poll","map","map","bind","mark","cleanup"]);
  await assert.rejects(f.publish(), /Existing publication/);
});

test("registry errors and conflicting GTINs still block publication", async t => {
  for (const options of [{ missing: true, registryError: { code: "PGRST116" } }, { conflict: true }]) {
    const f = await fixture(t, options, dynamic);
    assert.equal(f.review.canPrepare, false);
    assert.deepEqual(f.log, []);
  }
});

test("exempt 1 ml sample skips marking, retains barcode and declaration, then recovers mapping", async t => {
  const options = { missing: true, price: "20.00", empty: true, mappingFailure: true };
  const f = await fixture(t, options, { ...dynamic, volume: 1, offerId: "Black Aoud 1ml" });
  assert.equal(f.review.canPrepare, true, f.review.blockers.join(" "));
  const item = f.review.payload.items[0];
  assert.equal(item.price, "20");
  assert.deepEqual(item.attributes.find(a => a.id === 23536).values, [{ value: "false" }]);
  assert.equal(f.review.identity.gtin, null);
  assert.equal(f.review.identity.markingExempt, true);
  const job = await f.publish();
  assert.equal(job.state, "mapping_pending");
  assert.equal(job.bindingStatus, undefined);
  assert.equal(job.barcode, "unchecked");
  assert.equal(job.gtinAttempted, undefined);
  options.mappingFailure = false;
  const result = await f.restart(job);
  assert.equal(result.state, "completed");
  assert.equal(result.cleanup, "verified");
  assert.equal(result.bindingStatus, "approved");
  assert.equal(result.barcode, "verified");
  assert.deepEqual(f.log, ["stage","import","poll","map","map","bind","generate","cleanup"]);
  await assert.rejects(f.publish(), /Existing publication/);
});

test("delayed marking requires approved binding and a clean index before a single GTIN add", async t => {
  const f = await fixture(t, { delayed: true }, dynamic);
  const job = await f.publish();
  assert.equal(job.bindingStatus, "approved");
  assert.equal(job.gtin, undefined);
  assert.equal((await f.restart(job)).state, "completed");
  assert.deepEqual(f.log, ["stage","import","poll","map","bind","mark","cleanup"]);
});

test("wrong mapping readback retains images and never overwrites a conflicting SKU", async t => {
  const f = await fixture(t, { wrongMapping: true }, dynamic);
  const job = await f.publish();
  assert.equal(job.state, "mapping_pending");
  assert.match(job.errors[0], /Conflicting SKU/);
  assert.equal((await f.restart(job)).state, "mapping_pending");
  assert.deepEqual(f.log, ["stage","import","poll","map"]);
});

test("Motive requires explicit general enablement and preserves both historical offers", async t => {
  const f = await fixture(t, {}, dynamic);
  delete f.deps.env.ERP_OZON_MOTIVE_PUBLICATION_ENABLED;
  await assert.rejects(f.api.prepare(f.prepare), /disabled/);
  for (const [volume, offerId] of [[5, fiveOffer], [10, offer]]) {
    const service = createPublication(f.deps, volume, offerId);
    await assert.rejects(service.prepare({ ...input, volume, offerId }), /Unsupported/);
  }
  assert.deepEqual(f.log, []);
});

test("general certificate timeout is retained and never repeats import, GTIN or binding", async t => {
  const f = await fixture(t, { bindingTimeout: true }, dynamic);
  const job = await f.publish();
  assert.equal(job.bindingError, "timeout");
  assert.equal((await f.restart(job)).state, "verifying");
  assert.deepEqual(f.log, ["stage","import","poll","map","bind","mark"]);
});

test("HTTP handoff returns mapped product and verifies the same journal independently", async t => {
  const f = await fixture(t, { bindingStatus: "background_check" }, dynamic);
  const routes = new Map();
  registerPublication((method, url, summary, schema, handle) => routes.set(url.split("/").pop(), handle), f.deps);
  const call = (action, body) => routes.get(action)({ params: { shopId: motiveId }, erpStaff: input.staff, body }, { header() {} });
  const { ticket, confirmation } = await call("prepare", f.prepare);
  const { job } = await call("submit", { ...f.prepare, ticket, confirmation });
  assert.equal(job.state, "product_created");
  assert.equal(job.verifying, true);
  assert.equal(job.mapping, "verified");
  let status;
  for (let i = 0; i < 200; i++) {
    status = (await call("publication")).jobs[0];
    if (!status.verifying) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(status.jobId, job.jobId);
  assert.equal(status.canResume, true);
  assert.equal(status.bindingStatus, "background_check");
  assert.equal(status.cleanup, "retained");
  assert.deepEqual(f.log, ["stage","import","poll","map","bind","mark"]);
});

test("HTTP preparation, confirmation, replay rejection and owner recovery", async t => {
  const f = await fixture(t, { task: "pending" }, dynamic);
  const app = Fastify();
  t.after(() => app.close());
  app.addHook("onRequest", async req => { req.erpStaff = input.staff; });
  registerPublication((method, url, summary, schema, handler) => app.route({ method, url, schema, handler }), f.deps);
  const post = (action, payload) => app.inject({ method: "POST",
    url: "/marketplaces/shops/" + motiveId + "/publication/" + action, payload });
  const { shopId, staff, evidence, complianceConfirmed, ...review } = f.prepare;
  delete review.declarationCoversFive;
  const prepare = { ...review, evidence, complianceConfirmed };
  f.deps.env.ERP_OZON_PRODUCT_PUBLICATION_ENABLED = "false";
  assert.equal((await post("prepare", prepare)).statusCode, 403);
  f.deps.env.ERP_OZON_PRODUCT_PUBLICATION_ENABLED = "true";
  const response = await post("prepare", prepare);
  assert.equal(response.statusCode, 200, response.body);
  const { ticket } = response.json();
  assert.ok(ticket);
  const confirmed = { ...review, ticket, confirmation: response.json().confirmation };
  assert.equal((await post("submit", { ...confirmed, price: "20" })).statusCode, 400);
  assert.equal((await post("submit", { ...confirmed, offer_id: "other" })).statusCode, 400);
  assert.equal((await post("submit", { ...confirmed, perfumeId: "27", volume: 5 })).statusCode, 403);
  const result = await post("submit", confirmed);
  assert.equal(result.statusCode, 200, result.body);
  const job = result.json().job;
  assert.equal(job.state, "processing");
  assert.equal(job.authorization, undefined);
  assert.equal((await post("submit", confirmed)).statusCode, 409);
  const recover = { perfumeId: "33", volume: 3, offerId: dynamic.offerId, jobId: job.jobId };
  assert.equal((await post("recover", recover)).json().job.state, "processing");
  assert.equal(f.log.filter(v => v === "import").length, 1);
  f.deps.env.ERP_OZON_PRODUCT_PUBLICATION_ENABLED = "false";
  assert.equal((await post("recover", recover)).statusCode, 403);
});

test("recovery rejects modified owner evidence", async t => {
  const f = await fixture(t, { task: "pending" });
  const result = await f.publish();
  const file = join(f.deps.root, "motive-27-10.json");
  const journal = JSON.parse(await readFile(file));
  journal.authorization.evidence.vat = "changed";
  await writeFile(file, JSON.stringify(journal));
  await assert.rejects(f.restart(result), /integrity/);
});

test("shared authorization cannot create two simultaneous imports", async t => {
  const f = await fixture(t);
  const input = await f.approve();
  const attempts = await Promise.allSettled([f.api.publish(input), f.api.publish(input)]);
  assert.deepEqual(attempts.map(a => a.status), ["fulfilled", "rejected"]);
  assert.equal(f.log.filter(v => v === "import").length, 1);
});

test("5 ml pilot requires declaration review and verifies separate marking and binding before cleanup", async t => {
  const f = await fixture(t, {}, { ...input, volume: 5, description: fiveDescription });
  assert.equal(f.review.canPrepare, true, f.review.blockers.join(" "));
  assert.equal(validPilot(f.review.payload, 5), true);
  assert.equal(validPilot(f.review.payload), false);
  await assert.rejects(f.api.prepare({ ...f.prepare, declarationCoversFive: false }), /declaration/);
  const job = await f.publish();
  assert.equal(job.state, "completed", job.errors.join(" "));
  assert.equal(job.bindingStatus, "approved");
  assert.equal(job.gtin, fiveGtin);
  assert.deepEqual(f.log.slice(-3), ["bind","mark","cleanup"]);
  assert.equal((await f.restart(job)).state, "completed");
});

test("uncertain certificate binding retains images and does not repeat writes", async t => {
  const f = await fixture(t, { bindingTimeout: true }, { ...input, volume: 5, description: fiveDescription });
  const job = await f.publish();
  assert.equal((await f.restart(job)).state, "verifying");
  assert.deepEqual(f.log.filter(x => ["import","mark","bind","cleanup"].includes(x)), ["import","bind","mark"]);
});

test("5 ml preflight rejects swapped certificate IDs and unapproved source associations", async t => {
  for (const options of [{ sourceCertificate: 6350944 }, { sourceStatus: "declined" }]) {
    const f = await fixture(t, options, { ...input, volume: 5, description: fiveDescription });
    assert.equal(f.review.canPrepare, false);
    assert.deepEqual(f.log, []);
  }
});

for (const taskDuplicate of [false, true]) {
  test("duplicate rejection before SKU preserves the job and staging, task error " + taskDuplicate, async t => {
    const f = await fixture(t, { duplicate: true, taskDuplicate }, dynamic);
    const job = await f.publish();
    assert.equal(job.productId, "123");
    assert.equal(job.cleanup, "retained");
    assert.equal(job.rejected, true);
    assert.match(job.errors[0], /SPU_ALREADY_EXISTS_IN_ANOTHER_ACCOUNT/);
    const resumed = await f.restart(job);
    assert.match(resumed.errors[0], /SPU_ALREADY_EXISTS_IN_ANOTHER_ACCOUNT/);
    assert.deepEqual(f.log, ["stage","import","poll"]);
  });
}

test("moderating, delayed SKU and attribute SKU survive separate restarts", async t => {
  const options = { task: "moderating" };
  const f = await fixture(t, options, dynamic);
  let job = await f.publish();
  assert.equal(job.state, "processing");
  assert.equal(job.taskStatus, "moderating");
  assert.equal(job.productId, null);
  Object.assign(options, { task: "imported", missingSku: true });
  job = await f.restart(job);
  assert.equal(job.state, "verifying");
  assert.equal(job.productId, "123");
  Object.assign(options, { missingSku: false, missingAttributeSku: true });
  job = await f.restart(job);
  assert.equal(job.state, "verifying");
  assert.deepEqual(f.log, ["stage","import","poll","poll"]);
  options.missingAttributeSku = false;
  job = await f.restart(job);
  assert.equal(job.state, "completed");
  assert.ok(job.history.some(h => h.taskId === "789" && h.taskStatus === "moderating"));
  assert.equal(f.log.filter(v => v === "import").length, 1);
});

for (const retryAfter of ["120", new Date(Date.now() + 180000).toUTCString()]) {
  test("Retry-After survives restart: " + retryAfter, async t => {
    const f = await fixture(t, { retryAfter }, dynamic);
    const job = await f.publish();
    assert.equal(job.taskId, "789");
    assert.ok(job.retryAt > Date.now() + 60000);
    assert.equal((await f.restart(job)).retryAt, job.retryAt);
    assert.deepEqual(f.log, ["stage","import","poll"]);
  });
}

test("bounded worker polls moderation independently and stops with a resumable task", async t => {
  const f = await fixture(t, { task: "moderating" }, dynamic);
  const routes = new Map(), delays = [];
  f.deps.wait = async delay => delays.push(delay);
  registerPublication((method, url, summary, schema, handle) => routes.set(url.split("/").pop(), handle), f.deps);
  const call = (action, body) => routes.get(action)({ params: { shopId: motiveId }, erpStaff: input.staff, body }, { header() {} });
  const { ticket, confirmation } = await call("prepare", f.prepare);
  const { job } = await call("submit", { ...f.prepare, ticket, confirmation });
  assert.equal(job.verifying, true);
  let status;
  for (let i = 0; i < 200; i++) {
    status = (await call("publication")).jobs[0];
    if (!status.verifying) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(status.state, "processing");
  assert.equal(status.canResume, true);
  assert.equal(status.cleanup, "retained");
  assert.deepEqual(delays, [2000,4000,8000,16000,30000]);
  assert.equal(f.log.filter(v => v === "poll").length, 6);
  assert.equal(f.log.filter(v => v === "import").length, 1);
});

test("an accepted import with Retry-After is durable before polling, independent of other offers", async t => {
  const delayed = await fixture(t, { acceptDelay: "180" }, dynamic);
  const job = await delayed.publish();
  assert.equal(job.state, "submitted");
  assert.equal(job.taskId, "789");
  assert.ok(job.retryAt > Date.now());
  const other = await fixture(t, {}, { ...dynamic, volume: 20, offerId: "Black Aoud 20ml" });
  assert.equal((await other.publish()).state, "completed");
  assert.equal((await delayed.restart(job)).taskId, "789");
  assert.deepEqual(delayed.log, ["stage","import"]);
  await assert.rejects(delayed.publish(), /Existing publication/);
});

test("manual volume recovery is bound to the exact journal and leaves the submitted quantity intact", () => {
  const identity = { jobId: "job", shopId: "shop", perfumeId: "27", volume: 3, offerId: "Test 3ml",
    taskId: "1", productId: "2", sku: "3", payloadChecksum: "original" };
  const item = { attributes: [{ id: 8163, values: [{ value: "3" }] }] };
  const job = { ...identity, identity: { variantId: "184" }, payload: { items: [item] } };
  assert.equal(reconciliationItem(job), item);
  job.volumeCorrection = { ...identity, variantId: "184", original: "3", live: "3.1" };
  assert.equal(reconciliationItem(job).attributes[0].values[0].value, "3.1");
  assert.equal(item.attributes[0].values[0].value, "3");
  for (const key of Object.keys(identity)) assert.throws(() => reconciliationItem({ ...job, [key]: "other" }));
  job.volumeCorrection.live = "3.2";
  assert.throws(() => reconciliationItem(job));
});

test("mock Ozon receives the mapped title and attribute for every Motive size", async t => {
  for (const volume of [1,3,5,10,20,30,50]) {
    const offerId = "Black Aoud " + volume + "ml";
    let sent;
    const f = await fixture(t, { task: "pending", captureImport: body => { sent = body; } },
      { ...dynamic, volume, offerId });
    assert.ok(f.review.canPrepare, f.review.blockers.join(" "));
    await f.publish();
    assert.equal(sent.items.length, 1);
    const [item] = sent.items;
    assert.equal(item.offer_id, offerId);
    assert.equal(item.name, "Духи Black Aoud, унисекс, " + volume + ".1 мл");
    assert.deepEqual(item.attributes.filter(a => a.id === 8163).map(a => a.values), [[{ value: volume + ".1" }]]);
  }
});

test("sync recovers a delayed SKU after restart without post-import marketplace writes", async t => {
  const options = { task: "pending", moderation: "pending", empty: true };
  const f = await fixture(t, options, dynamic);
  const pending = await f.publish();
  assert.equal(pending.productId, null);
  const product = { sku: "456", productId: "123", offerId: dynamic.offerId };
  const catalog = [[], [{ id: "33", name: "Black Aoud", variants: [{ id: "226", volume_ml: 3 }] }], [], []];
  const sync = async (rows = [product], staff = input.staff) => reconcilePublicationSkus(f.deps, shop, staff,
    f.deps.snapshots.get(shop.id).client, rows, catalog, await publicationHistory(f.deps.root));
  options.task = "imported";
  options.historicalDuplicate = true;
  assert.equal(await sync([product], { ...input.staff, id: "other" }), false);
  assert.equal(await sync([product, { ...product, sku: "999" }]), false);
  assert.equal(await sync([{ ...product, catalogCollision: true }]), false);
  assert.equal(await sync([{ ...product, productId: "222" }]), false);
  assert.equal(await sync([{ ...product, sku: "999" }]), false);
  catalog[2].push({ sku: "456" });
  assert.equal(await sync(), false);
  catalog[2].pop();
  options.liveVolume = "30.1";
  assert.equal(await sync(), false);
  delete options.liveVolume;
  catalog[3] = null; // Optional ignored-SKU table is absent on older installations.
  assert.equal(await sync(), true);
  assert.equal(await sync(), false);
  const [job] = await publicationHistory(f.deps.root);
  assert.equal(job.mapping, "verified");
  assert.equal(job.taskId, pending.taskId);
  assert.equal(job.moderation, "pending");
  assert.equal(job.sku, "456");
  assert.equal(job.cleanup, "retained");
  assert.deepEqual(job.originalTaskErrors, ["SPU_ALREADY_EXISTS_IN_ANOTHER_ACCOUNT"]);
  assert.deepEqual(f.log.filter(v => v !== "poll"), ["stage","import","map"]);
});

test("missing GTIN keeps all mandatory sizes publishable and separates final verification", async t => {
  for (const volume of [3,5,10,20,30,50]) {
    const options = { missing: true, empty: true };
    const f = await fixture(t, options, { ...dynamic, volume, offerId: "Black Aoud " + volume + "ml" });
    assert.equal(f.review.canPrepare, true, f.review.blockers.join(" "));
    assert.equal(f.review.identity.gtinPending, true);
    assert.equal(f.review.identity.gtin, null);
    assert.deepEqual(f.review.payload.items[0].attributes.find(a => a.id === 23536).values, [{ value: "true" }]);
    const job = await f.publish();
    assert.equal(job.state, "gtin_pending", job.errors.join(" "));
    assert.equal(job.errors[0], "GTIN pending — manual assignment required");
    assert.equal(job.mapping, "verified");
    assert.equal(job.barcode, "verified");
    assert.equal(job.bindingStatus, "approved");
    assert.equal(job.gallery, "verified");
    assert.equal(job.cleanup, "retained");
    assert.equal(job.gtinAttempted, undefined);
    assert.equal((await f.restart(job)).state, "gtin_pending");
    assert.deepEqual(f.log, ["stage","import","poll","map","bind","generate"]);
  }
});

test("manual GTIN completion requires matching registry and Ozon SKU readback", async t => {
  const options = { missing: true, bindingStatus: "background_check" };
  const f = await fixture(t, options, dynamic);
  await assert.rejects(f.api.prepare({ ...f.prepare, evidence: { ...f.prepare.evidence, marking: "null value" } }), /reviewed GTIN/);
  const job = await f.publish();
  assert.equal(job.bindingStatus, "background_check");
  options.bindingStatus = "approved";
  options.missing = false;
  options.manualCodes = [{ gtin: "different" }];
  assert.equal((await f.restart(job)).state, "gtin_pending");
  options.manualCodes = [{ gtin: fiveGtin }];
  const done = await f.restart(job);
  assert.equal(done.gtin, fiveGtin);
  assert.equal(done.state, "completed");
  assert.deepEqual(f.log, ["stage","import","poll","map","bind","cleanup"]);
});

test("owner recovery after restart continues background checks without snapshots or duplicate writes", async t => {
  const options = { missing: true, bindingStatus: "background_check", empty: true };
  const f = await fixture(t, options, dynamic);
  const job = await f.api.publish(await f.approve(), true);
  assert.ok(job.bindingAcceptedAt);
  assert.equal(job.bindingStatus, "background_check");
  assert.equal(job.barcode, "unchecked");
  const user = { id: input.staff.id, app_metadata: { erp_staff: false } };
  const client = f.deps.snapshots.get(shop.id).client;
  const recovery = () => registerPublication(() => {}, {
    ...f.deps, db: { ...f.deps.db, auth: { admin: { getUserById: async () => ({ data: { user } }) } } },
    snapshots: new Map(), ozonFactory: () => client,
  });
  const recover = recovery();
  await recover();
  assert.deepEqual(f.log, ["stage","import","poll","map","bind"]);
  user.app_metadata.erp_staff = true;
  await recover();
  const [pending] = await publicationHistory(f.deps.root);
  assert.equal(pending.bindingStatus, "background_check");
  assert.equal(pending.state, "verifying");
  options.bindingStatus = "approved";
  await recovery()();
  const [approved] = await publicationHistory(f.deps.root);
  assert.equal(approved.bindingStatus, "approved");
  assert.equal(approved.state, "gtin_pending");
  assert.deepEqual(f.log, ["stage","import","poll","map","bind","generate"]);
});

test("existing declaration associations are read without a binding attempt", async t => {
  for (const bindingStatus of ["background_check", "approved", "declined"]) {
    const f = await fixture(t, { missing: true, bindingStatus, alreadyBound: true }, dynamic);
    const job = await f.publish();
    assert.equal(job.bindingStatus, bindingStatus);
    assert.equal(job.bindingAttempted, undefined);
    assert.equal(f.log.includes("bind"), false);
  }
});

test("GTIN source quantities accept only registered sizes and their configured decimals", () => {
  for (const volume of [1,3,5,10,20,30,50]) {
    for (const raw of [volume, String(volume), volume + ".1", volume + ",1"])
      assert.equal(registeredVolumeMl(raw), volume);
  }
  for (const raw of [0, 4, "3.2", "5ml", "9", "50.2", null]) assert.equal(registeredVolumeMl(raw), null);
});

test("Raspiv brand prefixes and decimal quantities do not change Motive identity", async t => {
  const sourceOffer = "Montale Black Aoud 3ml";
  const f = await fixture(t, { sourceOffer, sourceVolume: "3.1" }, dynamic);
  assert.equal(f.review.canPrepare, true, f.review.blockers.join(" "));
  assert.equal(f.review.identity.sourceOffer, sourceOffer);
  assert.equal(f.review.identity.offer, dynamic.offerId);
  assert.equal(f.review.identity.gtin, fiveGtin);
  assert.deepEqual(f.log, []);
});

test("GTIN conflicts identify the failing source check before staging", async t => {
  for (const [options, reason] of [
    [{ sourceMapping: { perfume_id: "99" } }, /different perfume/],
    [{ sourceMapping: { volume_ml: 5 } }, /different internal volume/],
    [{ liveOffer: "Other 3ml" }, /Raspiv Offer ID differs/],
    [{ sourceVolume: "5.1" }, /attribute 8163/],
    [{ registry: { verification_status: "disputed" } }, /status is disputed/],
    [{ registry: { source_shop_id: shop.id } }, /source shop is not Raspiv/],
    [{ registry: { gtin: "04620613293377" } }, /checksum is invalid/],
    [{ conflict: true }, /Motive SKU 22 already has this GTIN/],
  ]) {
    const f = await fixture(t, options, dynamic);
    assert.equal(f.review.canPrepare, false);
    assert.match(f.review.blockers.join(" "), reason);
    assert.deepEqual(f.log, []);
  }
});
