import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import sharp from "sharp";
import { requireErpStaff } from "../src/modules/erp/erpAuth.js";
import matching from "../src/modules/erp/erpMatchingRoutes.js";
import { prepareInfographics } from "../src/modules/erp/prepareInfographics.js";

const shop = { id: "aaaaaaaa-0000-4000-8000-000000000001", code: "motive", name: "Motive", marketplace: "Ozon", is_active: true };
const perfume = { id: "27", name: "Fruits of the Musk", gender: "U", originalBrand: "Montale" };
const drafts = [1, 3].map(volumeMl => ({ shop, perfume, volumeMl }));

test("staff authorization, typed volumes, stale coverage and shop restriction precede rendering", async t => {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook("onRequest", requireErpStaff(async token => ({ data: { user: { id: "staff", app_metadata: { erp_staff: token === "test.staff.token" } } } })));
  const db = { from(table) {
    assert.equal(table, "shops");
    return { select() { return this; }, order() { return this; }, range: async () => ({ data: [shop] }) };
  } };
  app.register(matching, { db, prefix: "/erp" });
  const post = (volumes, authorization = "Bearer test.staff.token") => app.inject({
    method: "POST", url: "/erp/marketplaces/shops/" + shop.id + "/infographics",
    payload: { perfumeId: "27", volumes }, headers: { authorization },
  });
  assert.equal((await post([1], "")).statusCode, 401);
  assert.equal((await post([1], "Bearer test.other.token")).statusCode, 403);
  for (const bad of [[], [1, 1], ["3"]]) assert.equal((await post(bad)).statusCode, 400);
  const stale = await post([1]);
  assert.match(stale.headers["cache-control"], /no-store/);
  assert.match(stale.json().errors[0], /Refresh/);
  shop.code = "other";
  assert.match((await post([1])).json().errors[0], /Motive only/);
  shop.code = "motive";
});

const source = await sharp({ create: { width: 30, height: 40, channels: 3, background: "black" } }).webp().toBuffer();
const read = async () => ({ ...perfume, brand: perfume.originalBrand, imageId: 3, source });
const fault = async () => { throw Error("/private/secret"); };

test("source, segmentation and template failures stay private", async () => {
  for (const options of [{ read: fault }, { read, maskFor: fault }, { read, maskFor: read, compose: fault }]) {
    const result = await prepareInfographics(null, drafts, options);
    assert.equal(result.publishable, false);
    assert.equal(result.errors.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /secret/);
  }
});

test("partial rendering preserves complete galleries and never approves a proof", async () => {
  const compose = async input => {
    assert.equal(input.reviewProof, true);
    assert.deepEqual(input.volumes, [1, 3]);
    return { issues: ["Review required"], variants: [
      { volume: 1, jpeg: await sharp(source).jpeg().toBuffer(), supporting: ["bottle-small.png", "men.png", "women.png"] },
      { volume: 3, error: "rendering failed" },
    ] };
  };
  const result = await prepareInfographics(null, drafts, { read, maskFor: read, compose });
  assert.equal(result.publishable, false);
  assert.equal(result.variants[1].valid, false);
  assert.deepEqual(result.variants[0].gallery, ["primary-1", "bottle-small.png", "men.png", "women.png"]);
  assert.match(result.assets["primary-1"].preview, /^data:image\/jpeg;base64,/);
  assert.equal(result.source.imageId, 3);
});
