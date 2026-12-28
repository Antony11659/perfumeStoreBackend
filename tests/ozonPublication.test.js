import { fiveOffer, fiveGtin, fiveDescription, extraMethods, registration, certificateId } from "../src/modules/erp/ozonFivePilot.js";
import { pilotFor } from "../src/modules/erp/ozonPilot.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import Fastify from "fastify";
import { createPublication, confirmation, reviews } from "../src/modules/erp/ozonPublication.js";
import { checksum, motiveId, pilotDescription, approved, offer, validPilot } from "../src/modules/erp/ozonPilot.js";
import { tracedMaster } from "../src/modules/erp/motiveReviewCutout.js";
import { verifyGallery } from "../src/modules/erp/ozonReconciliation.js";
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
  const { approved, offer } = pilotFor(input.volume);
  const five = input.volume === 5;
  let marked = false, bound = false;
  const root = await mkdtemp(join(tmpdir(), "pilot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = [];
  let status = "generated", item, codes = options.empty ? [] : ["OZN456"];
  const images = approved.map((sha256,i) => ({ sha256,
    url: "https://s3.twcstorage.ru/fixture/ozon-staging/motive/" + input.stagingJobId + "/" + sha256 + (i ? ".png" : ".jpg") }));
  function inspect(id, scope) {
    assert.equal(id, input.stagingJobId);
    assert.deepEqual(scope, { owner: "staff", shopId: shop.id, perfumeId: "27" });
    return { jobId: id, ...scope, expiresAt: new Date(Date.now()+3600000).toISOString(), status, templateVersion: 1, sourceSha256: tracedMaster,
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
  const client = { async post(path, body) {
    if (five && path === extraMethods[2]) return { result: { certificate_id: certificateId,
      certificate_number: registration, status_code: "approved", type_code: "declaration",
      issue_date: "2020-01-01", expire_date: "2099-01-01" } };
    if (five && path === extraMethods[0]) return { response: [{ sku: body.skus[0], gtins: marked ? [{ gtin: fiveGtin }] : [] }] };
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
      return {};
    }
    if (five && path === extraMethods[4]) return { total: Number(bound),
      products: bound ? [{ sku: 456, offer_id: fiveOffer, status: "approved" }] : [] };
    if (path === "/v1/roles") return { roles: [{ methods: [...(five ? extraMethods : []),"/v3/product/import", "/v1/product/import/info",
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
    if (path === "/v3/product/info/list") return { items: item ? [product] : [{ id: 33, is_archived: false }] };
    if (path === "/v4/product/info/attributes") return { result: [product] };
    if (path === "/v3/product/import") {
      log.push("import");
      item = body.items[0];
      if (options.timeout) throw Error("timeout");
      return { result: { task_id: 789 } };
    }
    if (path === "/v1/product/import/info") {
      assert.deepEqual(body, { task_id: 789 });
      log.push("poll");
      return { result: { items: [{ status: options.task ?? "imported", offer_id: offer, product_id: 123, errors: [] }] } };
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
  const api = createPublication(deps, input.volume);
  const review = await api.preflight(input);
  const reviewed = { ...input, checksum: review.checksum, galleryChecksum: review.galleryChecksum };
  const prepare = { ...reviewed, complianceConfirmed: true, evidence: Object.fromEntries(reviews.map(k => [k, "fixture only"])) };
  if (five) {
    prepare.evidence.disclosures = registration;
    prepare.evidence.marking = fiveGtin;
    prepare.declarationCoversFive = true;
  }
  const approve = async () => ({ ...reviewed, confirmation: five ? confirmation.replace("10 ml","5 ml") : confirmation, ticket: (await api.prepare(prepare)).ticket });
  return { api, deps, log, review, images, prepare, approve, publish: async () => api.publish(await approve()),
    restart: job => createPublication(deps, input.volume).resume(input, job.jobId) };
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
  assert.deepEqual(routes.map(r => [r[0],r[1].split("/").pop()]), [["GET","publication"],["POST","preflight"],
    ["POST","prepare"],["POST","submit"],["POST","recover"],
    ["GET","5ml"],["POST","preflight"],["POST","prepare"],["POST","submit"],["POST","recover"]]);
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

test("HTTP preparation, confirmation, replay rejection and owner recovery", async t => {
  const f = await fixture(t, { task: "pending" });
  const app = Fastify();
  t.after(() => app.close());
  app.addHook("onRequest", async req => { req.erpStaff = input.staff; });
  registerPublication((method, url, summary, schema, handler) => app.route({ method, url, schema, handler }), f.deps);
  const post = (action, payload) => app.inject({ method: "POST",
    url: "/marketplaces/shops/" + motiveId + "/publication/" + action, payload });
  const { shopId, staff, evidence, complianceConfirmed, ...review } = f.prepare;
  const prepare = { ...review, evidence, complianceConfirmed };
  f.deps.env.ERP_OZON_PRODUCT_PUBLICATION_ENABLED = "false";
  assert.equal((await post("prepare", prepare)).statusCode, 403);
  f.deps.env.ERP_OZON_PRODUCT_PUBLICATION_ENABLED = "true";
  const response = await post("prepare", prepare);
  assert.equal(response.statusCode, 200, response.body);
  const { ticket } = response.json();
  assert.ok(ticket);
  const confirmed = { ...review, ticket, confirmation };
  assert.equal((await post("submit", { ...confirmed, price: "20" })).statusCode, 400);
  assert.equal((await post("submit", { ...confirmed, offer_id: "other" })).statusCode, 400);
  assert.equal((await post("submit", { ...confirmed, volume: 5 })).statusCode, 403);
  const result = await post("submit", confirmed);
  assert.equal(result.statusCode, 200, result.body);
  const job = result.json().job;
  assert.equal(job.state, "processing");
  assert.equal(job.authorization, undefined);
  assert.equal((await post("submit", confirmed)).statusCode, 409);
  const recover = { perfumeId: "27", volume: 10, jobId: job.jobId };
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
  assert.deepEqual(f.log.slice(-3), ["mark","bind","cleanup"]);
  assert.equal((await f.restart(job)).state, "completed");
});

test("uncertain certificate binding retains images and does not repeat writes", async t => {
  const f = await fixture(t, { bindingTimeout: true }, { ...input, volume: 5, description: fiveDescription });
  const job = await f.publish();
  assert.equal((await f.restart(job)).state, "verifying");
  assert.deepEqual(f.log.filter(x => ["import","mark","bind","cleanup"].includes(x)), ["import","mark","bind"]);
});

test("5 ml preflight rejects swapped certificate IDs and unapproved source associations", async t => {
  for (const options of [{ sourceCertificate: 6350944 }, { sourceStatus: "declined" }]) {
    const f = await fixture(t, options, { ...input, volume: 5, description: fiveDescription });
    assert.equal(f.review.canPrepare, false);
    assert.deepEqual(f.log, []);
  }
});
