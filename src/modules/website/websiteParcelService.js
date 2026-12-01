const SUPPORTED_VOLUMES_ML = new Set([3, 10, 20, 30, 50]);
const PACKAGES = [
  { maxVolumeMl: 90, dimensions: { length_mm: 100, width_mm: 50, height_mm: 20 } },
  { maxVolumeMl: 400, dimensions: { length_mm: 200, width_mm: 60, height_mm: 80 } },
  { maxVolumeMl: 1350, dimensions: { length_mm: 400, width_mm: 100, height_mm: 120 } },
];
const BASE_PACKED_WEIGHT_G = 60;

// Bound basket validation and calculation work. This is a technical limit,
// independent of the physical capacity of any parcel.
export const MAX_BASKET_UNITS = 1000;

/**
 * Calculate one provisional parcel from numeric variantId, volumeMl and quantity.
 * Accepts up to 1,000 basket lines and 1,000 total units.
 */
export function calculateWebsiteParcels(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new TypeError("Parcel calculation requires a non-empty basket");
  }
  if (items.length > MAX_BASKET_UNITS) {
    throw new RangeError("Parcel calculation allows at most 1,000 basket lines");
  }

  const basket = new Map();
  let totalUnits = 0;
  let totalVolumeMl = 0;
  let smallestVolumeMl = Infinity;
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new TypeError("Invalid parcel basket item");
    }
    const { variantId, volumeMl, quantity } = item;
    if (!Number.isSafeInteger(variantId) || variantId <= 0) {
      throw new TypeError("Variant ID must be a positive safe integer");
    }
    if (!SUPPORTED_VOLUMES_ML.has(volumeMl)) {
      throw new RangeError("Unsupported bottle volume");
    }
    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      throw new TypeError("Quantity must be a positive safe integer");
    }
    if (quantity > MAX_BASKET_UNITS - totalUnits) {
      throw new RangeError("Parcel calculation allows at most 1,000 total units");
    }
    totalUnits += quantity;
    totalVolumeMl += volumeMl * quantity;
    smallestVolumeMl = Math.min(smallestVolumeMl, volumeMl);

    const existing = basket.get(variantId);
    if (existing && existing.volumeMl !== volumeMl) {
      throw new TypeError("Conflicting bottle volumes for the same variant");
    }
    basket.set(variantId, { variantId, volumeMl, quantity: (existing?.quantity ?? 0) + quantity });
  }

  // Operational thresholds. Physical fit and carrier limits require verification.
  const selected = PACKAGES.find(({ maxVolumeMl }) => totalVolumeMl <= maxVolumeMl);
  if (!selected) {
    throw Object.assign(new RangeError("Basket exceeds the 1350 ml automatic delivery limit"), {
      code: "WEBSITE_PARCEL_MANUAL_ORDER_REQUIRED",
    });
  }

  return {
    version: 3,
    parcels: [{
      items: [...basket.values()].sort((a, b) => a.variantId - b.variantId),
      dimensions: { ...selected.dimensions, weight_g: BASE_PACKED_WEIGHT_G + totalVolumeMl - smallestVolumeMl },
    }],
  };
}
