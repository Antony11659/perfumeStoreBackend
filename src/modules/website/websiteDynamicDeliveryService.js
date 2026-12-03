import { OZON_WEBSITE_SHIPMENT_METHOD_ID } from "../delivery/ozon/ozonDeliveryService.js";
import { calculateWebsiteOzonDelivery } from "./websiteDeliveryService.js";
import {
  createWebsiteOrderWithSnapshots,
  requireWebsiteDynamicCheckoutConfig,
  resolveWebsiteBasket,
} from "./websiteOrdersService.js";
import { calculateWebsiteParcels, MAX_BASKET_UNITS } from "./websiteParcelService.js";

function basketError(message, code) {
  return Object.assign(new Error(message), { statusCode: 400, code });
}

/**
 * Estimate an Ozon PVZ delivery from catalog variant IDs and quantities.
 * The declared value is the same authoritative merchandise subtotal used by order creation.
 */
export async function estimateWebsiteOzonDelivery({ phone, deliveryPointId, items, promoCode }) {
  const { delivery } = await estimatePricedDelivery({ phone, deliveryPointId, items, promoCode });
  return delivery;
}

export async function estimateWebsiteCheckoutDelivery(input) {
  await requireWebsiteDynamicCheckoutConfig();
  return (await estimatePricedDelivery(input)).delivery;
}

function priceInKopecks(price) {
  const amount = Math.round(price * 100);
  if (!Number.isSafeInteger(amount) || amount < 0 || amount / 100 !== price) {
    throw new Error("Invalid price precision for website delivery snapshot");
  }
  return amount;
}

async function estimatePricedDelivery({ phone, deliveryPointId, items, promoCode }) {
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_BASKET_UNITS) {
    throw basketError("Invalid delivery basket");
  }
  if ((typeof deliveryPointId !== "number" && typeof deliveryPointId !== "string") ||
      !/^[1-9]\d*$/.test(String(deliveryPointId)) || !Number.isSafeInteger(Number(deliveryPointId))) {
    throw basketError("Invalid Ozon delivery point ID");
  }

  let totalUnits = 0;
  const basket = [];
  for (const item of items) {
    if (!Number.isSafeInteger(item?.variantId) || item.variantId <= 0 ||
        !Number.isSafeInteger(item.quantity) || item.quantity <= 0 ||
        item.quantity > MAX_BASKET_UNITS - totalUnits) {
      throw basketError("Invalid delivery basket variant or quantity");
    }
    totalUnits += item.quantity;
    basket.push({ variantId: item.variantId, quantity: item.quantity });
  }

  const { calculatedItems, pricingMode, normalizedPromoCode, variantMap } = await resolveWebsiteBasket(basket, promoCode);
  const parcelItems = calculatedItems.map(({ variant_id, quantity }) => {
    const variantId = Number(variant_id);
    const variant = variantMap.get(variantId);
    if (variant.perfume?.is_archived !== false) {
      throw basketError("One or more perfumes are unavailable");
    }
    return { variantId, volumeMl: Number(variant.volume_ml), quantity };
  });
  let subtotalKopecks = 0;
  const pricedItems = calculatedItems.map((item) => {
    const lineKopecks = priceInKopecks(item.unit_price) * item.quantity;
    subtotalKopecks += lineKopecks;
    return { ...item, line_total: lineKopecks / 100 };
  });
  const subtotal = subtotalKopecks / 100;
  if (!Number.isSafeInteger(subtotalKopecks) || subtotalKopecks <= 0 ||
      priceInKopecks(subtotal) !== subtotalKopecks) {
    throw basketError("Invalid declared value");
  }
  let calculated;
  try {
    calculated = calculateWebsiteParcels(parcelItems);
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) throw basketError(error.message, error.code);
    throw error;
  }
  const { version, parcels: [parcel] } = calculated;
  const delivery = await calculateWebsiteOzonDelivery({
    phone, deliveryPointId, declaredValue: subtotal, dimensions: parcel.dimensions,
  });
  return {
    delivery: {
      ...delivery,
      parcelCalculationVersion: version,
      parcel,
      declaredValue: subtotal,
      quotedAt: new Date().toISOString(),
    },
    pricing: { calculatedItems: pricedItems, subtotal, pricingMode, normalizedPromoCode },
  };
}

export async function createWebsiteOrderWithDeliverySnapshots(payload, idempotencyKey, { requireRollout = false, ownerId = null } = {}) {
  return createWebsiteOrderWithSnapshots(payload, idempotencyKey, async (input) => {
    if (requireRollout) await requireWebsiteDynamicCheckoutConfig();
    const { pricing, delivery } = await estimatePricedDelivery(input);
    return {
      pricing,
      delivery,
      snapshots: {
        checkout_parcel_snapshot: {
          version: delivery.parcelCalculationVersion,
          items: delivery.parcel.items,
          dimensions: delivery.parcel.dimensions,
        },
        quote_snapshot: {
          version: 1,
          shipmentMethodId: String(OZON_WEBSITE_SHIPMENT_METHOD_ID),
          pickupPointId: delivery.deliveryPointId,
          currencyCode: "RUB",
          declaredValue: delivery.declaredValue.toFixed(2),
          deliveryCost: delivery.deliveryCost.toFixed(2),
          insuranceCost: delivery.insuranceCost.toFixed(2),
          customerDeliveryPrice: delivery.customerDeliveryPrice.toFixed(2),
          estimatedDeliveryDays: delivery.estimatedDeliveryDays,
          quotedAt: delivery.quotedAt,
          cutoffAt: delivery.cutoffAt,
        },
      },
    };
  }, ownerId);
}
