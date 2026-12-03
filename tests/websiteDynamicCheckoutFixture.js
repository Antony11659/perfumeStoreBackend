import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import Fastify from "fastify";
import { bearerToken } from "../src/modules/website/websiteAuthRoutes.js";
import { createWebsiteAuthService } from "../src/modules/website/websiteAuthService.js";
import { websiteCustomerBearer } from "../src/modules/website/websiteAuthSchemas.js";
import swagger from "@fastify/swagger";

const root = new URL("../src/modules/", import.meta.url);
const moduleUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;

async function fixtureModule(file, bindings, imports = {}) {
  let code = await readFile(new URL(file, root), "utf8");
  for (const [path, url] of Object.entries(imports)) {
    code = code.replaceAll(JSON.stringify(path), JSON.stringify(url));
  }
  return moduleUrl(`${bindings}\n${code}`);
}

const small = { length_mm: 100, width_mm: 50, height_mm: 20, weight_g: 140 };
const medium = { length_mm: 200, width_mm: 60, height_mm: 80, weight_g: 110 };
const large = { length_mm: 400, width_mm: 100, height_mm: 120, weight_g: 460 };
const startAt = "2026-01-01T00:00:00Z";
const cutoff = "2099-01-01T00:00:00.123456Z";

export async function verifyDynamicCheckoutFixture(t, service, sql) {
  const calls = [];
  const payments = new Map();
  const timers = [];
  const log = [];
  const env = {
    WEBSITE_OZON_DELIVERY_DYNAMIC_CHECKOUT_ENABLED: "true",
    WEBSITE_OZON_DELIVERY_SNAPSHOT_AUTO_CREATE_ENABLED: "true",
    WEBSITE_OZON_DELIVERY_SNAPSHOT_AUTO_CREATE_START_AT: startAt,
    WEBSITE_OZON_PAY_ENABLED: "true",
    WEBSITE_PAYMENT_TOKEN_SECRET: randomBytes(32).toString("hex"),
    OZON_PAY_ACCESS_KEY: "fixture-access",
    OZON_PAY_SECRET_KEY: "fixture-secret",
    OZON_PAY_NOTIFICATION_SECRET_KEY: "fixture-notification",
    OZON_PAY_EXPECTED_MODE: "production",
    OZON_PAY_FISCALIZATION_NO_VAT: "VAT_NONE",
    OZON_DELIVERY_CLIENT_ID: "fixture-client",
    OZON_DELIVERY_CLIENT_SECRET: "fixture-secret",
  };
  globalThis.websiteDynamicCheckoutFixture = {
    service,
    env,
    timer(callback) { timers.push(callback); return { unref() {} }; },
    fetch(url, options) {
      const { origin, pathname } = new URL(url);
      if (origin === "https://xapi.ozon.ru" && pathname === "/oauth/token") {
        return Response.json({ access_token: "fixture-token" });
      }
      const body = JSON.parse(options.body);
      if (origin === "https://payapi.ozon.ru" && pathname === "/v1/createOrder") {
        return Response.json({ order: {
          id: `payment-${body.extId}`, status: "fixture-created",
          payLink: "https://fixture.invalid/payment", isTestMode: false,
        } });
      }
      if (origin === "https://payapi.ozon.ru" && pathname === "/v1/getOrderStatus") {
        assert.ok(payments.has(body.id));
        return Response.json(payments.get(body.id));
      }
      assert.equal(origin, "https://api-delivery.ozon.ru");
      calls.push({ pathname, body });
      if (pathname === "/v1/delivery/check-client") return Response.json({ can_be_delivered: true });
      if (pathname === "/v1/delivery-point/info") {
        return Response.json({ delivery_points: [{ delivery_point_id: 42, is_active: true }] });
      }
      if (pathname === "/v1/delivery-point/check-availability") {
        return Response.json({ results: [{ delivery_point_id: 42 }] });
      }
      if (pathname === "/v1/order/checkout") return Response.json({ results: [{ request_id: 1, posting: {
        cutoff_at: cutoff, estimated_delivery_days: 2,
        estimated_delivery_cost: { amount: "94.25", currency_code: "RUB" },
        estimated_insurance_cost: { amount: "10.00", currency_code: "RUB" },
      } }] });
      assert.equal(pathname, "/v1/order/create");
      assert.match(options.headers["Idempotency-Key"], /^[0-9a-f-]{36}$/);
      return Response.json({
        order_external_id: body.order_external_id, order_number: `ozon-${body.order_external_id}`,
        postings: [{
          request_id: 1, posting_external_id: body.postings[0].posting_external_id,
          posting_number: `ozon-${body.postings[0].posting_external_id}`,
        }],
      });
    },
  };
  t.after(() => delete globalThis.websiteDynamicCheckoutFixture);

  const bindings = `const process = { env: globalThis.websiteDynamicCheckoutFixture.env };
    const fetch = (...args) => globalThis.websiteDynamicCheckoutFixture.fetch(...args);`;
  const db = moduleUrl("export const supabase = globalThis.websiteDynamicCheckoutFixture.service;");
  const pay = await fixtureModule("payment/ozon/ozonPayService.js", bindings);
  const business = await fixtureModule("delivery/ozon/ozonDeliveryService.js", bindings);
  const checkout = await fixtureModule("website/websiteDeliveryService.js", "", {
    "../delivery/ozon/ozonDeliveryService.js": business,
  });
  const orders = await fixtureModule("website/websiteOrdersService.js", bindings, {
    "../../lib/supabase.js": db, "../payment/ozon/ozonPayService.js": pay, "./websiteDeliveryService.js": checkout,
  });
  const dynamic = await fixtureModule("website/websiteDynamicDeliveryService.js", "", {
    "../delivery/ozon/ozonDeliveryService.js": business, "./websiteDeliveryService.js": checkout,
    "./websiteOrdersService.js": orders, "./websiteParcelService.js": new URL("website/websiteParcelService.js", root).href,
  });
  const creation = await fixtureModule("website/websiteDeliveryCreationService.js", bindings, {
    "../../lib/supabase.js": db, "../delivery/ozon/ozonDeliveryService.js": business,
  });
  const feature = await fixtureModule("website/websitePaymentFeature.js", bindings);
  const token = await fixtureModule("website/websitePaymentAccessToken.js", bindings);
  const { default: deliveryRoutes } = await import(await fixtureModule("website/websiteDeliveryRoutes.js", "", {
    "./websiteDeliverySchemas.js": new URL("website/websiteDeliverySchemas.js", root).href,
    "./websiteDynamicDeliveryService.js": dynamic,
    "../delivery/ozon/ozonDeliveryService.js": business,
    "../delivery/dadata/dadataService.js": moduleUrl("export function suggestAddress() { throw Error('Unexpected DaData'); }"),
    "../delivery/ozonSeller/ozonSellerMapService.js": moduleUrl("export function findOzonSellerDeliveryPointAtLocation() { throw Error('Unexpected Seller'); }"),
  }));
  const { default: orderRoutes } = await import(await fixtureModule("website/websiteOrdersRoutes.js", "", {
    "./websiteOrdersSchemas.js": new URL("website/websiteOrdersSchemas.js", root).href,
    "./websiteOrdersService.js": orders, "./websiteDynamicDeliveryService.js": dynamic,
    "./websitePaymentFeature.js": feature, "./websitePaymentAccessToken.js": token,
  }));
  const { default: paymentRoutes } = await import(await fixtureModule("website/websitePaymentRoutes.js", "", {
    "./websiteOrdersService.js": orders, "../payment/ozon/ozonPayService.js": pay,
    "./websitePaymentFeature.js": feature, "./websitePaymentAccessToken.js": token,
  }));
  const { default: worker } = await import(await fixtureModule("website/websiteDeliveryWorker.js", `${bindings}
    const setTimeout = (...args) => globalThis.websiteDynamicCheckoutFixture.timer(...args);
    const clearTimeout = () => {};`, {
    "../../lib/supabase.js": db, "./websiteOrdersService.js": orders, "./websiteDeliveryCreationService.js": creation,
  }));
  const { createOzonPayNotificationSign } = await import(pay);

  const app = Fastify();
  t.after(() => app.close());
  await app.register(swagger, { openapi: { components: { securitySchemes: { websiteCustomerBearer } }, info: { title: "Website fixture", version: "1" } } });
  await app.register(deliveryRoutes, { prefix: "/website/delivery" });
  const auth = createWebsiteAuthService({ db: service,
    config: { version: "fixture", peppers: new Map([["fixture", randomBytes(32)]]), rateKey: randomBytes(32) } });
  const credentials = { phone: "+79990007990", pin: "246813" };
  await auth.register(credentials);
  const customerToken = await auth.login(credentials);
  const ownerId = await auth.checkoutCustomerId(customerToken);
  assert.ok(ownerId);
  await app.register(orderRoutes, { prefix: "/website",
    resolveCheckoutOwner: request => auth.checkoutCustomerId(bearerToken(request)) });
  await app.register(orderRoutes);
  await app.register(paymentRoutes);
  await app.ready();
  const doc = app.swagger();
  const estimateDoc = doc.paths["/website/delivery/checkout"].post;
  assert.equal(estimateDoc.requestBody.content["application/json"].schema.oneOf.length, 2);
  assert.ok(estimateDoc.responses["503"]);
  const estimateResult = estimateDoc.responses["200"].content["application/json"].schema;
  assert.ok(estimateResult.properties.delivery.anyOf[0].properties.dimensions);
  for (const path of ["/orders", "/website/orders"]) {
    const orderDoc = doc.paths[path].post.requestBody.content["application/json"].schema;
    assert.deepEqual(orderDoc.properties.delivery.properties.quoteMode.enum, ["snapshot"]);
  }
  assert.match(doc.paths["/website/orders/{orderId}/payment"].post.description, /at least 60 minutes/);

  const hooks = {};
  await worker({ addHook(name, callback) { hooks[name] = callback; },
    log: { info(entry) { log.push(entry); }, warn(entry) { log.push(entry); } } });
  await hooks.onListen();
  t.after(async () => { await hooks.preClose(); await hooks.onClose(); });
  const quote = (items, promoCode = null) => app.inject({
    method: "POST", url: "/website/delivery/checkout",
    payload: { phone: "+79990000000", deliveryPointId: 42, items, promoCode },
  });
  const dbData = ({ data, error }) => {
    assert.equal(error, null, JSON.stringify(error));
    return data;
  };
  const orderPayload = (items, promoCode) => ({
    customer: { name: "Fixture", phone: "+79990000000", city: "Fixture", address: "Fixture" },
    delivery: { provider: "ozon", deliveryPointId: "42", quoteMode: "snapshot" }, items, promoCode,
  });
  const submit = (payload, key, sessionToken) => app.inject({
    method: "POST", url: "/website/orders", headers: { "idempotency-key": key, ...(sessionToken && { authorization: `Bearer ${sessionToken}` }) }, payload,
  });

  delete env.WEBSITE_OZON_DELIVERY_DYNAMIC_CHECKOUT_ENABLED;
  assert.equal((await quote([{ variantId: 201, quantity: 1 }])).statusCode, 503);
  const legacyQuote = await app.inject({
    method: "POST", url: "/website/delivery/checkout", payload: {
      phone: "+79990000000", deliveryPointId: 42, declaredValue: 150,
    },
  });
  assert.equal(legacyQuote.statusCode, 200, legacyQuote.body);
  assert.equal(legacyQuote.json().delivery.parcelCalculationVersion, undefined);
  env.WEBSITE_OZON_DELIVERY_DYNAMIC_CHECKOUT_ENABLED = "true";
  env.WEBSITE_OZON_DELIVERY_SNAPSHOT_AUTO_CREATE_ENABLED = "false";
  assert.equal((await quote([{ variantId: 201, quantity: 1 }])).statusCode, 503);
  env.WEBSITE_OZON_DELIVERY_SNAPSHOT_AUTO_CREATE_ENABLED = "true";
  const oversized = [{ variantId: 203, quantity: 28 }];
  const before = calls.length;
  const rejectedQuote = await quote(oversized);
  assert.equal(rejectedQuote.statusCode, 400, rejectedQuote.body);
  assert.equal(rejectedQuote.json().code, "WEBSITE_PARCEL_MANUAL_ORDER_REQUIRED");
  const rejected = await submit(orderPayload(oversized, null), randomUUID());
  assert.equal(rejected.statusCode, 400, rejected.body);
  assert.equal(rejected.json().code, "WEBSITE_PARCEL_MANUAL_ORDER_REQUIRED");
  assert.equal(calls.length, before);
  assert.equal((await app.inject({
    method: "POST", url: "/website/delivery/checkout",
    payload: { phone: "+79990000000", deliveryPointId: 42, items: oversized, declaredValue: 150 },
  })).statusCode, 400);

  for (const [items, promoCode, dimensions, estimatedValue] of [
    [[{ variantId: 202, quantity: 1, volumeMl: 50, price: 1 },
      { variantId: 203, quantity: 1 }, { variantId: 204, quantity: 1 }], null, small, 1000],
    [[{ variantId: 203, quantity: 2 }], " promo ", medium, 800],
    [[{ variantId: 203, quantity: 9 }], null, large, 4500],
  ]) {
    const caseStart = calls.length;
    const estimate = await quote(items, promoCode);
    assert.equal(estimate.statusCode, 200, estimate.body);
    assert.equal(estimate.json().delivery.parcelCalculationVersion, 3);
    assert.deepEqual(estimate.json().delivery.dimensions, dimensions);
    assert.equal(estimate.json().delivery.declaredValue, estimatedValue);
    const changedPrice = dimensions === small;
    if (changedPrice) sql("UPDATE public.prices SET website_price = 220 WHERE volume_ml = 10");
    const declaredValue = changedPrice ? 1020 : estimatedValue;
    const key = randomUUID();
    const payload = orderPayload(items, promoCode);
    const sessionToken = dimensions === medium ? customerToken : undefined;
    const result = await submit(payload, key, sessionToken);
    assert.equal(result.statusCode, 201, result.body);
    const { order, paymentAccessToken } = result.json();
    if (changedPrice) sql("UPDATE public.prices SET website_price = 200 WHERE volume_ml = 10");
    assert.equal(order.total, declaredValue);
    const beforeReplay = calls.length;
    assert.deepEqual((await submit(payload, key, sessionToken)).json().order, order);
    if (sessionToken) {
      assert.equal(sql(`SELECT owner_customer_id FROM public.website_orders WHERE id = ${order.id}`), ownerId);
      assert.equal((await submit(payload, key)).statusCode, 409);
    }
    assert.equal(calls.length, beforeReplay);
    const stored = dbData(await service.from("website_order_deliveries")
      .select("checkout_parcel_snapshot,quote_snapshot").eq("order_id", order.id).single());
    assert.equal(stored.checkout_parcel_snapshot.version, 3);
    assert.deepEqual(stored.checkout_parcel_snapshot.dimensions, dimensions);
    assert.equal(stored.quote_snapshot.cutoffAt, cutoff);
    assert.equal(stored.quote_snapshot.declaredValue, declaredValue.toFixed(2));

    // Exercise the real payment route with mocked Ozon, then simulate settlement.
    assert.deepEqual(dbData(await service.rpc("reserve_website_order_payment_v1", { p_order_id: order.id })), []);
    const initiatePayment = () => app.inject({
      method: "POST", url: `/website/orders/${order.id}/payment`,
      headers: { "x-website-payment-token": paymentAccessToken }, payload: {},
    });
    if (changedPrice) {
      env.WEBSITE_OZON_DELIVERY_DYNAMIC_CHECKOUT_ENABLED = "false";
      assert.equal((await initiatePayment()).statusCode, 409);
      env.WEBSITE_OZON_DELIVERY_DYNAMIC_CHECKOUT_ENABLED = "true";
    }
    const payment = await initiatePayment();
    assert.equal(payment.statusCode, 200, payment.body);
    const paymentId = payment.json().payment.ozonPayOrderId;
    assert.equal(paymentId, `payment-${order.orderNumber}`);
    const amount = Math.round(declaredValue * 100);
    payments.set(paymentId, {
      id: paymentId, extId: order.orderNumber, status: "STATUS_PAID", isTestMode: false,
      originalAmount: { currencyCode: "643", value: String(amount) },
    });
    const notice = {
      orderID: paymentId, extOrderID: order.orderNumber, amount, currencyCode: "643",
      transactionUid: "fixture-uid", status: "Completed", operationType: "Payment", testMode: 0,
    };
    notice.requestSign = createOzonPayNotificationSign(notice);
    for (let attempt = 0; attempt < 2; attempt++) {
      const notification = await app.inject({ method: "POST", url: "/website/payments/ozon/notification", payload: notice });
      assert.equal(notification.statusCode, 200, notification.body);
    }
    const job = () => service.from("website_delivery_jobs").select("state,shipment_mode,attempts").eq("order_id", order.id).single();
    assert.deepEqual(dbData(await job()), { state: "pending", shipment_mode: "snapshot", attempts: 0 });
    timers.shift()();
    await hooks.onClose();
    assert.deepEqual(dbData(await job()), { state: "completed", shipment_mode: "snapshot", attempts: 1 });
    const created = dbData(await service.from("website_order_deliveries")
      .select("external_order_number,external_posting_number,creation_state,creation_body").eq("order_id", order.id).single());
    assert.equal(created.creation_state, "created");
    assert.equal(created.external_order_number, `ozon-${order.orderNumber}`);
    assert.equal(created.external_posting_number, `ozon-${order.orderNumber}-1`);
    const postings = calls.slice(caseStart).filter(({ body }) => body.postings).map(({ body }) => body.postings);
    assert.equal(postings.length, 6);
    for (const posting of postings) {
      assert.equal(posting.length, 1);
      assert.deepEqual(posting[0].dimensions, dimensions);
    }
    assert.deepEqual(JSON.parse(created.creation_body).postings, postings.at(-1));
  }
  assert.deepEqual(log.map(({ state }) => state), ["completed", "completed", "completed"]);
}
