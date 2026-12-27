import test from "node:test";
import { cleanBackground } from "../src/modules/erp/motiveBackground.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { gallery, checkAssets, inspectBottle, fitName, composeMotive } from "../src/modules/erp/motiveInfographics.js";
import { reviewCutout } from "../src/modules/erp/motiveReviewCutout.js";

const volumes = [1, 3, 5, 10, 20, 30, 50];
const input = { perfumeId: "27", name: "Fruits of the Musk", brand: "Montale", brands: ["Montale"],
  volumes, registered: volumes, gender: "U", templateVersion: 1 };
const source = await sharp(Buffer.from('<svg width="200" height="400" xmlns="http://www.w3.org/2000/svg"><rect x="20" y="40" width="160" height="320" fill="lime"/></svg>')).png().toBuffer();
const noText = { ocr: async () => "" };

test("gallery order and sizes match the supplied PNG assets", () => {
  for (const volume of volumes) {
    const bottle = volume <= 10 ? "bottle-small.png" : volume <= 30 ? "bottle-medium.png" : "bottle-large.png";
    assert.deepEqual(gallery(volume, "M"), [bottle, "men.png"]);
    assert.deepEqual(gallery(volume, "W"), [bottle, "women.png"]);
    assert.deepEqual(gallery(volume, "U"), [bottle, "men.png", "women.png"]);
  }
  assert.throws(() => gallery(1, "X"), /gender/);
  assert.throws(() => gallery(6, "M"), /volume/);
});

test("missing input, unregistered volumes, wrong master, and designer names fail closed", async () => {
  await assert.rejects(checkAssets("/nonexistent/motive"), /background.png/);
  await assert.rejects(composeMotive(input), /Missing source/);
  await assert.rejects(composeMotive({ ...input, registered: [] }), /Unregistered/);
  await assert.rejects(composeMotive({ ...input, name: "Монталь Musk" }), /designer/);
  await assert.rejects(reviewCutout(source), /mask/);
  await assert.rejects(composeMotive({ ...input, source }, noText), /rights/);
});

test("OCR flags near matches, printed quantities and unavailable recognition", async () => {
  const scan = ocr => inspectBottle(source, "Montale", [], ocr);
  assert.equal((await scan(async () => "MONTARE 100ML")).issues.length, 2);
  assert.deepEqual((await scan(async () => { throw Error(); })).issues, ["OCR unavailable"]);
});

test("long names wrap without truncation or require review", async () => {
  const name = "Fruits of the Musk and a Long Fragrance Name";
  const { lines } = await fitName(name);
  assert.equal(lines.length, 2);
  assert.equal(lines.join(" "), name);
  await assert.rejects(fitName("W".repeat(120)), /truncation/);
});

test("unapproved artwork is rejected", async () => {
  await assert.rejects(cleanBackground(source), /Unverified Motive background/);
});

test("verified cutout uses proportional fit and confirms the preprinted decant label", async () => {
  const review = { perfumeId: input.perfumeId, digest: createHash("sha256").update(source).digest("hex"),
    authorizedAndAccurate: true, noDesignerMarks: true, decantVolumes: volumes };
  await assert.rejects(composeMotive({ ...input, source, review: { ...review, decantVolumes: [] } }, noText), /decant status/);
  const { variants } = await composeMotive({ ...input, source, review }, noText);
  assert.equal(variants.length, 7);
  for (const { jpeg, volume, badge } of variants) {
    const { width, height, format } = await sharp(jpeg).metadata();
    assert.deepEqual([width, height, format], [900, 1200, "jpeg"]);
    assert.equal(badge, "распив " + volume + " мл");
  }
  const pixels = await sharp(variants[0].jpeg).raw().toBuffer();
  let count = 0;
  for (let i = 0; i < pixels.length; i += 3) if (pixels[i+1] > 240 && pixels[i] < 20 && pixels[i+2] < 20) count++;
  assert.ok(Math.abs(count / (660 * 330) - 1) < 0.03);
});

test("Image Studio review masks preserve source RGB and reject mismatched inputs", async () => {
  const rgb = await sharp({ create: { width: 900, height: 1200, channels: 3, background: "#ad7090" } }).png().toBuffer();
  const values = Buffer.alloc(900 * 1200);
  values[100] = 23;
  values[450] = 255;
  values[451] = 22;
  for (const i of [1350, 2249, 2251, 3150]) values[i] = 255;
  const png = await sharp(values, { raw: { width: 900, height: 1200, channels: 1 } }).toColourspace("b-w").png().toBuffer();
  const sha = bytes => createHash("sha256").update(bytes).digest("hex");
  const report = { status: "technical-validation-passed", source: { sha256: sha(rgb) }, output: { maskSha256: sha(png) } };
  const cutout = await reviewCutout(rgb, { png, report });
  const alpha = await sharp(cutout).extractChannel("alpha").raw().toBuffer();
  assert.equal(alpha[2250], 255);
  assert.deepEqual([alpha[100], alpha[450], alpha[451]], [0, 255, 22]);
  assert.ok((await sharp(rgb).raw().toBuffer()).equals(await sharp(cutout).removeAlpha().raw().toBuffer()));
  await assert.rejects(reviewCutout(source, { png, report }), /mask/);
  await assert.rejects(reviewCutout(rgb, { png: source, report }), /mask/);
});
