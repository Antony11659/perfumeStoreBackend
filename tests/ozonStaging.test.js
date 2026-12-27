import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, access, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import Fastify from "fastify";
import { createOzonStaging } from "../src/modules/erp/ozonStaging.js";
import { stagingStorage } from "../src/modules/erp/stagingStorage.js";
import { requireErpStaff } from "../src/modules/erp/erpAuth.js";
import matching from "../src/modules/erp/erpMatchingRoutes.js";
import { gallery } from "../src/modules/erp/motiveInfographics.js";
import { digest } from "../src/modules/erp/erpImageStudioRunner.js";

const scope = { owner: "staff", shopId: "aaaaaaaa-0000-4000-8000-000000000001", perfumeId: "27" };
const volumes = [1,3,5,10,20,30,50];
const day = 86400000;
const proof = { shopId: scope.shopId, perfumeId: "27", templateVersion: 1, warnings: ["Review branding"],
  source: { name: "Fruits of the Musk", gender: "U", sha256: "a".repeat(64) }, assets: {},
  variants: volumes.map(volume => ({ volume, valid: true, gallery: ["primary-" + volume, ...gallery(volume, "U")] })) };
for (const name of new Set(proof.variants.flatMap(v => v.gallery))) {
  const format = name.startsWith("primary") ? "jpeg" : "png";
  const bytes = await sharp({ create: { width: 900, height: 1200, channels: 3,
    background: { r: Object.keys(proof.assets).length * 20, g: 100, b: 200 } } }).toFormat(format).toBuffer();
  proof.assets[name] = { preview: "data:image/" + format + ";base64," + bytes.toString("base64") };
}

async function setup(t, configured = true) {
  const root = await mkdtemp(join(tmpdir(), "erp-staging-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const objects = new Map([["perfume-library/keep", "permanent"]]);
  const mock = { time: Date.now(), puts: 0, deletes: 0 };
  const url = key => "https://s3.twcstorage.ru/fixture/" + key;
  const client = { async send({ input, constructor }) {
    const key = input.Key;
    assert.ok(key.startsWith("ozon-staging/motive/"));
    const existing = objects.get(key);
    if (constructor.name === "PutObjectCommand") {
      assert.equal(input.IfNoneMatch, "*");
      if (mock.failPut === mock.puts) throw Error("private-path");
      if (existing) throw { $metadata: { httpStatusCode: 412 } };
      mock.puts++;
      objects.set(key, input);
    } else if (constructor.name === "HeadObjectCommand") {
      if (!existing) throw { $metadata: { httpStatusCode: 404 } };
      return existing;
    } else {
      assert.equal(constructor.name, "DeleteObjectCommand");
      if (mock.failDelete) throw Error("offline");
      mock.deletes++;
      objects.delete(key);
    }
  } };
  const storage = stagingStorage(client, "fixture", url, async (href, options) => {
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    const entry = objects.get(new URL(href).pathname.slice("/fixture/".length));
    if (!entry) return new Response(null, { status: mock.ghost ? 200 : 403 });
    return new Response(mock.corrupt ? Buffer.alloc(entry.ContentLength) : entry.Body, {
      status: mock.status || 200,
      headers: { "content-type": mock.mime || entry.ContentType, "content-length": mock.length || entry.ContentLength },
    });
  });
  const create = () => createOzonStaging({ storage: configured ? storage : undefined, root, now: () => mock.time });
  const service = await create();
  const job = await service.generate(proof, scope.owner);
  const id = job.jobId;
  const path = join(root, id, "manifest.json");
  const manifest = async () => JSON.parse(await readFile(path));
  return { service, job, id, mock, objects, create, manifest, storage, path };
}

test("seven galleries survive restart, deduplicate assets and require scoped staff access", async t => {
  const { service, job, id, mock, create, manifest } = await setup(t);
  assert.deepEqual([job.uniqueImages, job.assignments], [12,28]);
  assert.equal(await service.cleanup(id), false);
  const app = Fastify();
  t.after(() => app.close());
  app.addHook("onRequest", requireErpStaff(async token => ({ data: { user: { id: token.split(".")[1],
    app_metadata: { erp_staff: !token.includes("guest") } } } })));
  app.register(matching, { prefix: "/erp", db: {}, staging: service });
  const call = (token, method = "GET", suffix = "") => app.inject({ method, url:
    "/erp/marketplaces/shops/" + scope.shopId + "/infographics/27/jobs/" + id + suffix,
    headers: { authorization: token ? "Bearer a." + token + ".c" : "" } });
  for (const [user, code] of [["",401],["guest",403],["another",404]]) assert.equal((await call(user,"POST")).statusCode,code);
  assert.equal(mock.puts,0);
  const res = await call("staff","POST");
  assert.equal(res.json().status,"staged");
  assert.doesNotMatch(res.body,/https|\/tmp|sha256|\.png/);
  assert.equal((await call("staff","GET","/preview")).json().variants.length,7);
  const next = await create();
  await next.stage(id,scope);
  assert.equal(mock.puts,12);
  for (const file of (await manifest()).files) {
    const bytes = await readFile(file.path);
    assert.equal(file.sha256,digest(bytes));
    assert.deepEqual([file.width,file.height],[900,1200]);
    assert.equal(file.mime, file.format === "jpg" ? "image/jpeg" : "image/png");
  }
  const transfer = await next.reserve(id,scope);
  assert.equal(transfer.publishable,false);
  for (const row of transfer.galleries) {
    assert.deepEqual([row.ozon.primary_image,...row.ozon.images],row.images.map(f => f.url));
    assert.deepEqual(row.images.map(f => f.sha256),proof.variants.find(v => v.volume === row.volume).gallery.map(name =>
      digest(Buffer.from(proof.assets[name].preview.split(",")[1],"base64"))));
  }
  assert.equal(transfer.galleries[0].ozon.images[0],transfer.galleries[3].ozon.images[0]);
});

test("partial upload and corrupt public bytes retain local images for a safe retry", async t => {
  const { service, id, mock, create, manifest } = await setup(t);
  mock.failPut = 4;
  const failed = await service.stage(id,scope);
  assert.equal(failed.uploaded,4);
  assert.equal(failed.status,"failed");
  assert.doesNotMatch(failed.error,/private-path/);
  for (const f of (await manifest()).files) await access(f.path);
  assert.equal(await service.cleanup(id),false);
  delete mock.failPut;
  const next = await create();
  for (const [key,value] of [["corrupt",true],["mime","text/html"],["length","123"],["status",403]]) {
    mock[key] = value;
    assert.equal((await next.stage(id,scope)).status,"failed");
    await assert.rejects(next.reserve(id,scope));
    delete mock[key];
  }
  assert.equal((await next.stage(id,scope)).verified,12);
  assert.equal(mock.puts,12);
  const updated = await next.generate({ ...proof, variants: proof.variants.slice(0,1) }, scope.owner, id);
  assert.equal(updated.assignments,28);
  assert.notEqual(updated.jobId,id);
});

test("expiry spares reserved, processing and failed imports, cleanup requires matching ordered evidence", async t => {
  const { service, id, mock, objects, manifest } = await setup(t);
  await service.stage(id,scope);
  await service.reserve(id,scope);
  mock.time += day * 2;
  await service.sweep();
  const record = (status, taskId = "T1", extra = {}) => service.record(id,scope,{ status,taskId,...extra });
  await record("import_submitted");
  await record("import_processing");
  await service.sweep();
  assert.equal(mock.deletes,0);
  await record("failed");
  await service.sweep();
  assert.equal(mock.deletes,0);
  await record("import_submitted","T2");
  const evidence = { importSucceeded:true, retryPossible:false, verifiedByVolume:{} };
  await assert.rejects(record("import_verified","T2",evidence));
  const before = await manifest();
  for (const row of before.galleries) evidence.verifiedByVolume[row.volume] = row.images;
  await assert.rejects(record("import_verified","T1",evidence));
  await record("import_verified","T2",evidence);
  mock.failDelete = true;
  assert.equal(await service.cleanup(id),false);
  assert.equal((await manifest()).status,"cleanup_pending");
  mock.failDelete = false;
  mock.ghost = true;
  assert.equal(await service.cleanup(id),false);
  mock.ghost = false;
  assert.equal(await service.cleanup(id),true);
  assert.equal(await service.cleanup(id),true);
  assert.equal(mock.deletes,12);
  assert.equal(objects.size,1);
  assert.equal((await manifest()).status,"cleaned");
  for (const f of before.files) await assert.rejects(access(f.path));
});

test("expired abandoned drafts clean only their own keys and invalid paths fail closed", async t => {
  const { service,id,mock,storage,manifest,path } = await setup(t);
  await service.stage(id,scope);
  const job = await manifest();
  await assert.rejects(storage.remove({ ...job.files[0], key:"perfume-library/keep" }));
  mock.time += day+1;
  await assert.rejects(service.reserve(id,scope));
  await writeFile(path,JSON.stringify({ ...job, files:[{ ...job.files[0], path:"/tmp/unsafe" }] }));
  await service.sweep();
  assert.equal(mock.deletes,0);
  await writeFile(path,JSON.stringify(job));
  await service.sweep();
  assert.equal(mock.deletes,12);
});

test("missing S3 configuration is explicit and preserves previews", async t => {
  const { service,id } = await setup(t,false);
  assert.match((await service.stage(id,scope)).error,/not configured/);
  assert.equal((await service.restore(id,scope)).variants.length,7);
});

test("repeat staging coalesces, handoff rechecks anonymous access and rejects stale URLs", async t => {
  const { service, id, mock, objects } = await setup(t);
  await Promise.all([service.stage(id,scope),service.stage(id,scope)]);
  assert.equal(mock.puts,12);
  objects.delete([...objects.keys()].find(k => k.startsWith("ozon-staging/")));
  await assert.rejects(service.reserve(id,scope));
  assert.equal((await service.status(id,scope)).status,"failed");
  assert.equal((await service.stage(id,scope)).verified,12);
  assert.equal(mock.puts,13);
  const a = await service.reserve(id,scope);
  const b = await service.reserve(id,scope);
  assert.deepEqual(a.galleries,b.galleries);
});

test("selected volume and gender determine the only files eligible for transfer", async t => {
  const { service,mock } = await setup(t);
  for (const gender of ["M","W"]) {
    const single = await service.generate({ ...proof, source:{ ...proof.source, gender },
      variants:[{ volume:20, valid:true, gallery:["primary-20",...gallery(20,gender)] }] },scope.owner);
    assert.deepEqual([single.uniqueImages,single.assignments],[3,3]);
    await service.stage(single.jobId,scope);
  }
  assert.equal(mock.puts,6);
});
