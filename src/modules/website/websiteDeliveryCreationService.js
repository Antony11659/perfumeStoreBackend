import { randomUUID } from "node:crypto";
import { supabase } from "../../lib/supabase.js";
import {
  OZON_DEFAULT_PARCEL_DIMENSIONS,
  OZON_STANDARD_PARCEL_DESCRIPTION,
  OZON_WEBSITE_SHIPMENT_METHOD_ID,
  ozonDeliveryRequest,
  parseOzonQuoteKopecks,
} from "../delivery/ozon/ozonDeliveryService.js";

// Approve a variant only after verifying one packed unit fits the standard parcel.
const approvedVariantIds = new Set(
  (process.env.OZON_WEBSITE_STANDARD_PARCEL_VARIANT_IDS ?? "")
    .split(",").map((id) => id.trim()).filter((id) => /^[1-9]\d*$/.test(id))
);

function deliveryError(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code });
}

const unavailable = () => deliveryError(503, "DELIVERY_UNAVAILABLE", "Shipment storage is unavailable");
const blocked = (message) => deliveryError(422, "FULFILLMENT_BLOCKED", message);
const cutoffExpired = (message, job) => job ? deliveryError(422, "CUTOFF_EXPIRED", message) : blocked(message);
const conflict = () => deliveryError(409, "SHIPMENT_CONFLICT", "Shipment already exists or creation is in progress. Reconcile unresolved attempts before proceeding.");

async function logOzonFailure(operation, diagnostics, error) {
  const { response, redirectReason, phase, sensitiveValues } = diagnostics;
  const transportCode = error?.cause?.code ?? error?.code;
  let category = diagnostics.category ?? "unexpected_internal_error";
  if (redirectReason) category = "redirect_rejection";
  else if (error?.name === "TimeoutError" ||
      ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(transportCode)) {
    category = "network_timeout";
  } else if (transportCode === "ECONNRESET") category = "connection_reset";
  else if (["UND_ERR_SOCKET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EPIPE"].includes(transportCode)) {
    category = "network_error";
  }
  else if (phase === "oauth") category = "oauth_failure";
  else if (response && !response.ok) category = "ozon_http_error";
  else if (response && error instanceof SyntaxError) category = "invalid_provider_response";

  const entry = {
    event: "ozon_delivery_request_failed",
    operation,
    category,
    upstreamPath: phase === "oauth" ? "/oauth/token" : `/v1/order/${operation}`,
  };
  if (response) entry.upstreamStatus = response.status;
  if (phase === "oauth") entry.phase = phase;
  if (redirectReason) entry.redirectReason = redirectReason;

  const isSensitive = (value) => sensitiveValues.some((secret) => {
    if (typeof secret !== "string") return false;
    const normalized = value.toLowerCase();
    return secret.toLowerCase() === normalized ||
      (normalized.length >= 16 && secret.toLowerCase().includes(normalized));
  });
  const traceId = response?.headers.get("x-o3-trace-id") ?? response?.headers.get("x-trace-id");
  if (traceId && /^(?:[a-f0-9]{16}|[a-f0-9]{32})$/i.test(traceId) && !isSensitive(traceId)) {
    entry.ozonTraceId = traceId;
  }

  let code = diagnostics.providerError?.code;
  if (response && !response.ok && !redirectReason) {
    try {
      const body = await response.json();
      code = body?.error?.code ?? body?.code ?? body?.error_code ?? body?.error;
    } catch {
      // Keep the HTTP diagnostics when the error body is unavailable or malformed.
    }
  }
  if ((typeof code === "number" || typeof code === "string") &&
      (/^[0-9]{1,6}(?![\s\S])/.test(String(code)) ||
        ["invalid_client", "invalid_grant", "invalid_request", "invalid_scope", "unauthorized_client",
          "unsupported_grant_type"].includes(code)) && !isSensitive(String(code))) {
    entry.ozonErrorCode = code;
  }
  console.error(entry);
}

function decimalKopecks(value) {
  const match = typeof value === "string" && /^(\d+)(?:\.(\d{1,2})0*)?$/.exec(value);
  if (!match || match[0] !== value) return null;
  return BigInt(match[1] + (match[2] || "").padEnd(2, "0"));
}

function futureCutoff(value) {
  return typeof value === "string" && Date.parse(value) > Date.now();
}

function snapshotPosting(order, delivery, items, subtotal) {
  const parcel = delivery.checkout_parcel_snapshot;
  const quote = delivery.quote_snapshot;
  if (![2, 3].includes(parcel?.version) || quote?.version !== 1 || !Array.isArray(parcel.items) ||
      parcel.items.length === 0 || !parcel.dimensions || Object.keys(parcel.dimensions).length !== 4 ||
      !["length_mm", "width_mm", "height_mm", "weight_g"].every((field) =>
        Number.isSafeInteger(parcel.dimensions[field]) && parcel.dimensions[field] > 0)) {
    throw blocked("The saved checkout parcel and quote snapshots are invalid");
  }

  const quantities = new Map();
  for (const { variant_id, quantity } of items) {
    quantities.set(variant_id, (quantities.get(variant_id) ?? 0) + quantity);
  }
  for (const item of parcel.items) {
    const variantId = String(item?.variantId);
    if (!Number.isSafeInteger(item?.variantId) || item.variantId <= 0 ||
        !Number.isSafeInteger(item.quantity) || item.quantity <= 0 ||
        ![3, 10, 20, 30, 50].includes(item.volumeMl) || quantities.get(variantId) !== item.quantity) {
      throw blocked("The saved parcel allocation does not match the order items");
    }
    quantities.delete(variantId);
  }
  if (quantities.size) throw blocked("The saved parcel allocation does not match the order items");

  if (!futureCutoff(quote.cutoffAt)) throw cutoffExpired("The saved quote cutoff is missing or expired");
  const customerCharge = decimalKopecks(quote.customerDeliveryPrice);
  if (quote.shipmentMethodId !== String(OZON_WEBSITE_SHIPMENT_METHOD_ID) ||
      quote.pickupPointId !== String(delivery.delivery_point_id) || quote.currencyCode !== "RUB" ||
      decimalKopecks(quote.declaredValue) !== subtotal ||
      customerCharge === null || customerCharge !== decimalKopecks(order.delivery_price) ||
      subtotal + customerCharge !== decimalKopecks(order.total) ||
      decimalKopecks(quote.deliveryCost) === null || decimalKopecks(quote.insuranceCost) === null ||
      !Number.isSafeInteger(quote.estimatedDeliveryDays) || quote.estimatedDeliveryDays < 0 ||
      typeof quote.quotedAt !== "string" || !(Date.parse(quote.quotedAt) < Date.parse(quote.cutoffAt)) ||
      Date.parse(quote.cutoffAt) !== Date.parse(delivery.cutoff_at)) {
    throw blocked("The saved quote does not match the order or delivery");
  }
  // The SQL claim compares the two cutoff timestamps at PostgreSQL precision.
  return { dimensions: parcel.dimensions, cutoff_at: quote.cutoffAt };
}

async function prepareDeliveryBody(order, delivery, job, useSnapshots) {
  const point = String(delivery.delivery_point_id ?? "");
  if (!/^[1-9]\d*$/.test(point) || !Number.isSafeInteger(Number(point))) {
    throw blocked("The saved Ozon pickup point ID is missing or invalid");
  }
  const phone = typeof order.phone === "string" && order.phone.trim();
  const digits = phone && phone.replace(/\D/g, "");
  if (!phone || !/^\+?[\d\s()-]+$/.test(phone) || !/^7\d{10}$/.test(digits)) {
    throw blocked("The saved customer phone is invalid");
  }
  const name = typeof order.customer_name === "string" && order.customer_name.trim();
  if (!name || typeof order.order_number !== "string" || !order.order_number.trim()) {
    throw blocked("The saved recipient name or order reference is missing");
  }
  if (!futureCutoff(delivery.cutoff_at)) throw cutoffExpired("The saved delivery cutoff is missing or expired", job);
  if (!Number.isSafeInteger(OZON_WEBSITE_SHIPMENT_METHOD_ID) || OZON_WEBSITE_SHIPMENT_METHOD_ID <= 0) {
    throw blocked("The Web Site Shop shipment method is unavailable");
  }

  const subtotal = decimalKopecks(order.subtotal);
  if (!subtotal || subtotal <= 0n) throw blocked("The saved merchandise subtotal cannot be used as declared value");
  const { data: items, error } = await supabase.from("website_order_items")
    .select("variant_id::text,quantity,unit_price::text,line_total::text").eq("order_id", order.id)
    .abortSignal(AbortSignal.timeout(10000));
  if (error || !Array.isArray(items)) throw unavailable();
  if (!useSnapshots && (items.length !== 1 || items[0].quantity !== 1 || !approvedVariantIds.has(items[0].variant_id))) {
    throw blocked("This order has no verified fit for the standard parcel. Review it manually.");
  }
  let sum = 0n;
  for (const item of items) {
    const price = decimalKopecks(item.unit_price);
    const line = decimalKopecks(item.line_total);
    if (price === null || line === null || !Number.isSafeInteger(item.quantity) ||
        item.quantity <= 0 || price * BigInt(item.quantity) !== line) {
      throw blocked("Saved order item amounts are invalid");
    }
    sum += line;
  }
  if (sum !== subtotal) throw blocked("Saved order item amounts do not match the merchandise subtotal");

  return {
    order_external_id: order.order_number,
    recipient: { phone_number: `+${digits}`, full_name: name },
    delivery: { delivery_point: { delivery_point_id: Number(point) } },
    postings: [{
      request_id: 1,
      posting_external_id: `${order.order_number}-1`,
      shipment_method_id: OZON_WEBSITE_SHIPMENT_METHOD_ID,
      description: OZON_STANDARD_PARCEL_DESCRIPTION,
      declared_value: { amount: `${subtotal / 100n}.${String(subtotal % 100n).padStart(2, "0")}`, currency_code: "RUB" },
      ...(useSnapshots ? snapshotPosting(order, delivery, items, subtotal) : {
        cutoff_at: delivery.cutoff_at,
        dimensions: OZON_DEFAULT_PARCEL_DIMENSIONS,
      }),
    }],
  };
}

async function recordOutcome(orderId, key, state, errorCode, identifiers = {}, claimedAt) {
  let query = supabase.from("website_order_deliveries")
    .update({ ...identifiers, creation_state: state, creation_error: errorCode, creation_updated_at: new Date().toISOString() })
    .eq("order_id", orderId).eq("creation_key", key).eq("creation_state", "creating");
  if (claimedAt) query = query.eq("creation_updated_at", claimedAt);
  const { data, error } = await query.select("creation_key").abortSignal(AbortSignal.timeout(10000)).maybeSingle();
  if (error || data?.creation_key !== key) {
    throw deliveryError(503, "SHIPMENT_OUTCOME_UNCONFIRMED", "Shipment outcome could not be saved. Reconcile before retrying.");
  }
}

export async function createWebsiteDeliveryOrder(orderId, retry = false, job) {
  return createDeliveryOrder(orderId, retry, job, false);
}

// The snapshot worker only starts fresh claims. Explicit recovery uses no lease.
export async function createWebsiteDeliveryOrderFromSnapshots(orderId, retry = false, job) {
  if (retry && job) throw conflict();
  return createDeliveryOrder(orderId, retry, job, true);
}

async function createDeliveryOrder(orderId, retry, job, useSnapshots) {
  const { data: order, error: orderError } = await supabase.from("website_orders")
    .select("id,order_number,customer_name,phone,subtotal::text,status,payment_state" +
      (useSnapshots ? ",delivery_price::text,total::text" : ""))
    .eq("id", orderId).abortSignal(AbortSignal.timeout(10000)).maybeSingle();
  if (orderError) throw unavailable();
  if (!order) throw deliveryError(404, "ORDER_NOT_FOUND", "Website order not found");
  if (order.status !== "paid" || order.payment_state !== "confirmed") {
    throw blocked("Website order payment is not confirmed");
  }

  const { data: delivery, error: deliveryErrorResult } = await supabase.from("website_order_deliveries")
    .select("provider,delivery_type,delivery_point_id,cutoff_at,status,external_order_number,external_posting_number,creation_key,creation_body,creation_state" +
      (useSnapshots ? ",checkout_parcel_snapshot,quote_snapshot" : ""))
    .eq("order_id", orderId).abortSignal(AbortSignal.timeout(10000)).maybeSingle();
  if (deliveryErrorResult) throw unavailable();
  if (!delivery || delivery.provider !== "ozon" || delivery.delivery_type !== "pvz") {
    throw blocked("The saved Ozon pickup-point delivery is missing");
  }
  if (delivery.status !== "calculated" || delivery.external_order_number || delivery.external_posting_number) {
    throw conflict();
  }
  if (retry ? !["unknown", "retryable"].includes(delivery.creation_state) : delivery.creation_state !== null) {
    throw conflict();
  }
  const prepared = !retry || useSnapshots ? await prepareDeliveryBody(order, delivery, job, useSnapshots) : null;
  const body = retry ? delivery.creation_body : JSON.stringify(prepared);
  const payload = JSON.parse(body);
  const [posting] = payload.postings;
  if (!futureCutoff(posting.cutoff_at)) throw blocked("The saved attempt has an expired cutoff. Reconcile with Ozon before proceeding.");

  job?.assertActive();
  const key = retry ? delivery.creation_key : randomUUID();
  const claimRpc = job
    ? (useSnapshots ? "claim_website_delivery_for_job_v2" : "claim_website_delivery_for_job_v1")
    : (useSnapshots ? "claim_website_delivery_creation_v2" : "claim_website_delivery_creation_v1");
  const { data: claim, error: claimError } = await supabase.rpc(claimRpc, {
    p_order_id: orderId, p_key: key, p_body: body,
    ...(job ? { p_lease_token: job.token, p_start_at: job.startAt } : { p_retry: retry }),
    ...(job && useSnapshots && { p_approved_profiles: job.approvedProfiles }),
  }).abortSignal(AbortSignal.timeout(10000));
  if (claimError || !Array.isArray(claim)) throw unavailable();
  if (!claim.length) throw conflict();
  if (claim.length !== 1 || claim[0].creation_key !== key || claim[0].creation_body !== body) throw unavailable();
  const claimedAt = job ? claim[0].claimed_at : undefined;
  if (job && (typeof claimedAt !== "string" || !Number.isFinite(Date.parse(claimedAt)))) throw unavailable();

  const { posting_external_id, description, ...checkoutPosting } = posting;
  const sensitiveValues = [
    payload.recipient.full_name, payload.recipient.phone_number,
    process.env.WEBSITE_OZON_DELIVERY_ADMIN_KEY, key, key?.replaceAll("-", ""),
  ];
  const checkoutDiagnostics = { sensitiveValues };
  try {
    job?.assertActive();
    const response = await ozonDeliveryRequest("/v1/order/checkout", {
      body: {
        recipient: { phone_number: payload.recipient.phone_number },
        delivery: payload.delivery,
        postings: [checkoutPosting],
      },
      signal: AbortSignal.timeout(10000),
      diagnostics: checkoutDiagnostics,
    });
    if (!response.ok) throw unavailable();
    const { results } = (await response.json()) ?? {};
    const result = Array.isArray(results) && results.length === 1 && results[0];
    if (result?.error) {
      checkoutDiagnostics.category = "provider_rejection";
      checkoutDiagnostics.providerError = result.error;
      throw blocked("Ozon checkout rejected the saved shipment parameters");
    }
    if (!result?.posting || typeof result.posting !== "object" || Array.isArray(result.posting) ||
        (result.request_id !== undefined && result.request_id !== posting.request_id)) {
      checkoutDiagnostics.category = "invalid_provider_response";
      throw unavailable();
    }
    if (useSnapshots) {
      if (result.posting.cutoff_at !== undefined && !futureCutoff(result.posting.cutoff_at)) {
        throw blocked("Ozon checkout returned an unusable cutoff");
      }
      const deliveryCost = BigInt(parseOzonQuoteKopecks(result.posting.estimated_delivery_cost));
      const insuranceCost = BigInt(parseOzonQuoteKopecks(result.posting.estimated_insurance_cost));
      const quote = delivery.quote_snapshot;
      if (deliveryCost !== decimalKopecks(quote.deliveryCost) || insuranceCost !== decimalKopecks(quote.insuranceCost)) {
        throw deliveryError(422, "MERCHANT_QUOTE_CHANGED", "Ozon delivery or insurance estimate changed. Review before dispatch.");
      }
    }
    if (!futureCutoff(posting.cutoff_at)) throw cutoffExpired("The saved delivery cutoff expired during checkout", job);
  } catch (error) {
    if (error?.statusCode !== 422 || checkoutDiagnostics.providerError) {
      await logOzonFailure("checkout", checkoutDiagnostics, error).catch(() => {});
    }
    await recordOutcome(orderId, key, claim[0].previous_state === "unknown" ? "unknown" : "retryable",
      error?.code === "MERCHANT_QUOTE_CHANGED" ? error.code : "CHECKOUT_FAILED", undefined, claimedAt);
    if (error?.statusCode === 422) throw error;
    throw deliveryError(502, "CHECKOUT_FAILED", "Ozon shipment checkout could not be confirmed");
  }

  let identifiers;
  const createDiagnostics = { sensitiveValues };
  try {
    const response = await ozonDeliveryRequest("/v1/order/create", {
      body,
      idempotencyKey: key,
      signal: AbortSignal.timeout(10000),
      diagnostics: createDiagnostics,
      beforeRequest: (job || useSnapshots) && (() => {
        job?.assertActive();
        if (!futureCutoff(posting.cutoff_at)) throw cutoffExpired("The saved delivery cutoff expired before creation", job);
      }),
    });
    if (!response.ok) throw unavailable();
    const result = await response.json();
    const returnedPosting = Array.isArray(result?.postings) && result.postings.length === 1 && result.postings[0];
    if (result?.order_external_id !== payload.order_external_id || typeof result.order_number !== "string" ||
        !result.order_number.trim() || returnedPosting?.request_id !== posting.request_id ||
        returnedPosting.posting_external_id !== posting_external_id ||
        typeof returnedPosting.posting_number !== "string" || !returnedPosting.posting_number.trim()) {
      createDiagnostics.category = "invalid_provider_response";
      throw unavailable();
    }
    identifiers = { external_order_number: result.order_number, external_posting_number: returnedPosting.posting_number };
  } catch (error) {
    await logOzonFailure("create", createDiagnostics, error).catch(() => {});
    if ((job || useSnapshots) && !createDiagnostics.requestStarted) {
      await recordOutcome(orderId, key, claim[0].previous_state === "unknown" ? "unknown" : "retryable",
        "CREATE_NOT_SENT", undefined, claimedAt);
      if (error?.statusCode === 422) throw error;
      throw deliveryError(502, "CREATE_NOT_SENT", "Ozon shipment creation was not sent");
    }
    await recordOutcome(orderId, key, "unknown", "CREATE_OUTCOME_UNKNOWN", undefined, claimedAt);
    throw deliveryError(502, "CREATE_OUTCOME_UNKNOWN", "Ozon creation outcome is unknown. Reconcile before an explicit same-request retry.");
  }

  await recordOutcome(orderId, key, "created", null, identifiers, claimedAt);
  return { orderNumber: identifiers.external_order_number, postingNumber: identifiers.external_posting_number };
}
