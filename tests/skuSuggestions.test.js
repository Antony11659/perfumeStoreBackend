import assert from "node:assert/strict";
import { test } from "node:test";
import { createSkuMatcher } from "../src/modules/erp/skuSuggestions.js";

const creed = { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "Creed" };
const clive = { id: "aaaaaaaa-0000-4000-8000-000000000002", name: "Clive Christian" };
const full = "Strange Heavens Out Of The Blue";
const catalog = [
  { id: "1", name: full, brand: clive, variants: [{ id: "11", volume_ml: 1 }] },
  { id: "2", name: "Aventus", brand: creed, variants: [{ id: "22", volume_ml: 3 }] },
  { id: "3", name: "Absolu Aventus", brand: creed, variants: [{ id: "33", volume_ml: 3 }] },
  { id: "4", name: "Old", brand: creed, is_archived: true },
  { id: "5", name: "Another 13", brand: { name: "Le Labo" }, variants: [{ id: "55", volume_ml: 10 }] },
];
const match = createSkuMatcher(catalog);

test("Strange Heavens Out Of The Blue 1ml uses the entire name and catalog brand", () => {
  const result = match({ offerId: full + " 1ml" });
  assert.equal(result.extractedPerfumeName, full);
  assert.equal(result.perfumeName, full);
  assert.equal(result.brandName, "Clive Christian");
  assert.equal(result.brandId, clive.id);
  assert.equal(result.confidence, "exact");
  assert.deepEqual(result.registeredVariant, { id: "11", volumeMl: 1 });
});

test("Strange Heavens Out Of The Blue 50ml retains identity without a registered variant", () => {
  const result = match({ offerId: full + " 50ml" });
  assert.equal(result.perfumeId, "1");
  assert.equal(result.extractedVolume, 50);
  assert.equal(result.registeredVariant, null);
  assert.ok(result.warnings.includes("variant_not_registered"));
});

test("Another 13 10ml preserves the number in the name", () => {
  const result = match({ offerId: "Another 13 10ml" });
  assert.equal(result.extractedPerfumeName, "Another 13");
  assert.equal(result.volumeMl, 10);
});

test("Aventus 3ml and Absolu Aventus 3ml stay distinct", () => {
  assert.equal(match({ offerId: "Aventus 3ml" }).perfumeId, "2");
  const result = match({ offerId: "Absolu Aventus 3ml", name: "Парфюмерная вода Creed Absolu Aventus 3 мл" });
  assert.equal(result.perfumeId, "3");
  assert.equal(result.alternatives[0].perfumeId, "2");
  assert.ok(result.evidence.includes("title: confirms perfume"));
});

test("literal names precede normalized names, normalized ties stay unresolved", () => {
  const lookup = createSkuMatcher([...catalog, { id: "6", name: "Absolu-Aventus", brand: clive }]);
  assert.equal(lookup({ offerId: "Absolu-Aventus 1 ml" }).perfumeId, "6");
  assert.equal(lookup({ offerId: "ＡＢＳＯＬＵ   aventus 1 мл" }).perfumeId, null);
  assert.equal(match({ offerId: "ＡＢＳＯＬＵ—aventus 3 мл" }).perfumeId, "3");
});

test("unknown names retain all words even with a known brand or matching title", () => {
  for (const offerId of ["Creed Aventus 1ml", "Духи ночи 13 1 мл"]) {
    const result = match({ offerId, name: "Creed Aventus 1ml" });
    assert.equal(result.extractedPerfumeName, offerId.split(" 1m")[0].replace(/ 1 мл$/, ""));
    assert.equal(result.perfumeId, null);
    assert.equal(result.brandId, null);
    assert.equal(result.brandName, null);
    assert.equal(result.extractedVolume, 1);
    assert.ok(result.warnings.includes("perfume_not_found"));
  }
  assert.equal(match({ offerId: "Old 1ml" }).confidence, "none");
});

test("duplicate names across brands remain ambiguous even with a branded title", () => {
  const lookup = createSkuMatcher([...catalog, { id: "6", name: "Aventus", brand: clive }]);
  const result = lookup({ offerId: "Aventus 3 ml", name: "Creed Aventus 3ml" });
  assert.equal(result.perfumeId, null);
  assert.equal(result.brandName, null);
  assert.ok(result.warnings.includes("ambiguous_perfume"));
  assert.deepEqual(result.alternatives.slice(0, 2).map(c => c.perfumeId), ["2", "6"]);
});

test("decimal amounts never select the integer variant", () => {
  for (const suffix of ["3,1 мл", "3.1ml"]) {
    const result = match({ offerId: "Aventus " + suffix });
    assert.equal(result.extractedPerfumeName, "Aventus");
    assert.equal(result.extractedVolume, 3.1);
    assert.equal(result.volumeMl, null);
  }
});

test("title and attribute volume conflicts block variant selection", () => {
  for (const extra of [{ name: "Creed Aventus 1ml" }, { attributes: { volumesMl: ["3.1"] } }]) {
    const result = match({ offerId: "Aventus 3ml", ...extra });
    assert.equal(result.extractedVolume, null);
    assert.equal(result.registeredVariant, null);
    assert.ok(result.warnings.includes("volume_conflict"));
  }
});

test("title supplies fallback identity only without an Offer ID name", () => {
  const name = "Creed Aventus 3ml";
  assert.equal(match({ name }).perfumeId, "2");
  const result = match({ name, offerId: "Absolu Aventus 3ml" });
  assert.equal(result.perfumeId, "3");
  assert.ok(result.warnings.includes("perfume_conflict"));
});
