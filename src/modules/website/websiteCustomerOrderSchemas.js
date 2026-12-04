import { websiteCustomerOrderMaxPage } from "./websiteCustomerOrders.js";

function object(properties) {
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}

const text = { type: ["string", "null"] };
const amount = (description) => ({ type: ["number", "null"], description });
const id = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const page = { type: "integer", minimum: 1, maximum: websiteCustomerOrderMaxPage, default: 1 };
const pageSize = { type: "integer", minimum: 1, maximum: 50, default: 20 };

const order = object({
  id,
  orderNumber: { type: "string" },
  createdAt: { ...text, format: "date-time" },
  status: text,
  paymentState: { ...text, description: "Stored payment state (reserved, unknown, ready or confirmed), or null when unset." },
  subtotal: amount("Stored merchandise subtotal in RUB."),
  deliveryPrice: amount("Stored price charged to the customer for delivery in RUB."),
  total: amount("Stored order total in RUB."),
  items: {
    type: "array",
    description: "Purchased lines with stored prices. Catalog metadata can change or be unavailable.",
    items: object({
      variantId: { ...id, type: ["integer", "null"] },
      name: text,
      brand: text,
      imageUrl: text,
      volumeMl: { type: ["number", "null"] },
      quantity: { type: "integer" },
      unitPrice: amount("Stored unit price in RUB."),
      lineTotal: amount("Stored line total in RUB."),
    }),
  },
  deliveries: {
    type: "array",
    description: "Stored delivery information. Empty when unavailable. No live carrier lookup.",
    items: object({
      provider: text,
      type: text,
      status: text,
      shipmentRegistered: { type: "boolean", description: "True when successful Ozon shipment registration is recorded. This is not a live delivery status." },
      pickupPointName: text,
      pickupPointAddress: text,
      estimatedDeliveryDays: { type: ["integer", "null"] },
    }),
  },
});

function error(description, code) {
  return { description, ...object({ code: { type: "string", enum: [code] }, message: { type: "string" } }) };
}

const common = {
  tags: ["Website customer orders"],
  security: [{ websiteCustomerBearer: [] }],
};
const errors = {
  400: error("Invalid path or pagination parameters.", "AUTH_VALIDATION_ERROR"),
  401: {
    ...error("Missing, invalid, expired or revoked customer session.", "AUTH_REQUIRED"),
    headers: { "WWW-Authenticate": { type: "string", example: "Bearer" } },
  },
  503: error("Session validation or order data is temporarily unavailable.", "AUTH_UNAVAILABLE"),
};

export const websiteCustomerOrderSchemas = {
  list: {
    ...common,
    summary: "List orders owned by the authenticated customer",
  description: "Lists orders in descending creation date and ID order. Guest orders are excluded. Results are not cached.",
    querystring: {
      type: "object",
      properties: {
        page: { ...page, description: "One-based page number. Pages beyond the available results are empty." },
        pageSize: { ...pageSize, description: "Maximum orders per page." },
      },
    },
    response: {
      200: {
        description: "A page of customer orders.",
        ...object({ orders: { type: "array", items: order }, page, pageSize, hasMore: { type: "boolean" } }),
      },
      ...errors,
    },
  },
  detail: {
    ...common,
    summary: "Get one order owned by the authenticated customer",
    description: "Returns a stored order and its purchased lines and delivery information. Missing orders and orders the caller does not own return the same response. Results are not cached.",
    params: object({ orderId: { ...id, description: "Website order ID." } }),
    response: {
      200: { description: "Customer order details.", ...object({ order }) },
      404: error("Order does not exist or is inaccessible to this customer.", "ORDER_NOT_FOUND"),
      ...errors,
    },
  },
};

