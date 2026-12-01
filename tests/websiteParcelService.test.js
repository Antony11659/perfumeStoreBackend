import assert from "node:assert/strict";
import { test } from "node:test";
import { calculateWebsiteParcels } from "../src/modules/website/websiteParcelService.js";

const item = (variantId, volumeMl, quantity = 1) => ({ variantId, volumeMl, quantity });

const smallPackage = { length_mm: 100, width_mm: 50, height_mm: 20 };
const mediumPackage = { length_mm: 200, width_mm: 60, height_mm: 80 };
const largePackage = { length_mm: 400, width_mm: 100, height_mm: 120 };

for (const [volumes, weight_g, dimensions = smallPackage] of [
  [[3], 60],
  [[10], 60],
  [[20], 60],
  [[30], 60],
  [[50], 60],
  [[3, 10], 70],
  [[3, 10, 10], 80],
  [[10, 20], 80],
  [[20, 30], 90],
  [[30, 30], 90],
  [[3, 50], 110],
  [[30, 50], 110],
  [[3, 50, 50], 160, mediumPackage],
  [[3, 50, 50, 50, 50], 260, mediumPackage],
  [[3, 50, 50, 50, 50, 50], 310, mediumPackage],
]) {
  test(`calculates one parcel for ${volumes.join(" + ")} ml`, () => {
    const basket = volumes.map((volumeMl, index) => item(index + 1, volumeMl));
    assert.deepEqual(calculateWebsiteParcels(basket), {
      version: 3,
      parcels: [{ items: basket, dimensions: { ...dimensions, weight_g } }],
    });
  });
}

for (const [quantity, weight_g, dimensions] of [
  [2, 110, mediumPackage],
  [3, 160, mediumPackage],
  [4, 210, mediumPackage],
  [5, 260, mediumPackage],
  [9, 460, largePackage],
]) {
  test(`selects one package for ${quantity} bottles of the same 50 ml variant`, () => {
    const basket = [item(1, 50, quantity)];
    assert.deepEqual(calculateWebsiteParcels(basket), {
      version: 3,
      parcels: [{ items: basket, dimensions: { ...dimensions, weight_g } }],
    });
  });
}

test("aggregates repeated variant lines and conserves quantities in one parcel", () => {
  const basket = Object.freeze([
    item(1598, 3, 2), item(20, 50, 2), item(12, 10, 3),
    item(1, 50), item(12, 10, 2), item(13, 10),
  ].map(Object.freeze));
  const result = calculateWebsiteParcels(basket);
  assert.deepEqual(result, calculateWebsiteParcels([...basket].reverse()));
  assert.deepEqual(result.parcels, [{
    items: [item(1, 50), item(12, 10, 5), item(13, 10), item(20, 50, 2), item(1598, 3, 2)],
    dimensions: { ...mediumPackage, weight_g: 273 },
  }]);
});

test("keeps all smaller units in one parcel when there are no 50 ml bottles", () => {
  const basket = [item(20, 30, 2), item(4, 30, 3)];
  const { parcels } = calculateWebsiteParcels(basket);
  assert.equal(parcels.length, 1);
  assert.deepEqual(parcels[0].items, [basket[1], basket[0]]);
  assert.deepEqual(parcels[0].dimensions, { ...mediumPackage, weight_g: 180 });
});

test("rejects empty baskets and malformed lines", () => {
  for (const basket of [undefined, null, {}, "basket", []]) {
    assert.throws(() => calculateWebsiteParcels(basket), /non-empty basket/);
  }
  for (const invalid of [undefined, null, [], "item"]) {
    assert.throws(() => calculateWebsiteParcels([invalid]), /Invalid parcel basket item/);
  }
  assert.throws(() => calculateWebsiteParcels(Array(1)), /Invalid parcel basket item/);
});

test("rejects unsupported, invalid or missing volumes", () => {
  for (const volumeMl of [undefined, null, "3", 0, 5, 51, NaN, Infinity]) {
    assert.throws(() => calculateWebsiteParcels([item(1, volumeMl)]), /Unsupported bottle volume/);
  }
  assert.throws(() => calculateWebsiteParcels([item(1, 3), item(1, 10)]), /Conflicting bottle volumes/);
});

test("rejects invalid or missing variant IDs and quantities", () => {
  for (const invalid of [undefined, null, "1", 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => calculateWebsiteParcels([{ ...item(1, 3), variantId: invalid }]), /Variant ID/);
    assert.throws(() => calculateWebsiteParcels([{ ...item(1, 3), quantity: invalid }]), /Quantity/);
  }
});

test("enforces technical input limits", () => {
  assert.throws(() => calculateWebsiteParcels(Array(1001).fill(item(1, 3))), /1,000 basket lines/);
  assert.throws(() => calculateWebsiteParcels([item(1, 50, Number.MAX_SAFE_INTEGER)]), /1,000 total units/);
  assert.throws(() => calculateWebsiteParcels([item(1, 50, 999), item(2, 10, 2)]), /1,000 total units/);
  assert.throws(() => calculateWebsiteParcels([item(1, 3, 1000)]), {
    code: "WEBSITE_PARCEL_MANUAL_ORDER_REQUIRED",
  });
});

for (const [total, items, dimensions, weight_g] of [
  [89, [item(1, 50), item(2, 30), item(3, 3, 3)], smallPackage, 146],
  [90, [item(1, 50), item(2, 30), item(3, 10)], smallPackage, 140],
  [91, [item(1, 50), item(2, 20), item(3, 3, 7)], mediumPackage, 148],
  [399, [item(1, 3, 3), item(2, 10, 39)], mediumPackage, 456],
  [400, [item(1, 50, 8)], mediumPackage, 410],
  [401, [item(1, 3, 7), item(2, 10, 38)], largePackage, 458],
  [1349, [item(1, 3, 3), item(2, 10, 134)], largePackage, 1406],
  [1350, [item(1, 50, 27)], largePackage, 1360],
]) {
  test(`selects the operational package at ${total} ml`, () => {
    assert.equal(items.reduce((sum, { volumeMl, quantity }) => sum + volumeMl * quantity, 0), total);
    assert.deepEqual(calculateWebsiteParcels(items), {
      version: 3,
      parcels: [{ items, dimensions: { ...dimensions, weight_g } }],
    });
  });
}

test("1351 ml requires manual ordering", () => {
  assert.throws(() => calculateWebsiteParcels([item(1, 3, 7), item(2, 10, 133)]), {
    code: "WEBSITE_PARCEL_MANUAL_ORDER_REQUIRED",
  });
});

test("28 bottles of 50 ml require manual ordering", () => {
  assert.throws(() => calculateWebsiteParcels([item(1, 50, 28)]), {
    code: "WEBSITE_PARCEL_MANUAL_ORDER_REQUIRED",
  });
});
