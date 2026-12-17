import assert from "node:assert/strict";
import test from "node:test";
import websiteTelegramWorker, { processWebsiteTelegramNotification } from "../src/modules/website/websiteTelegramWorker.js";

const postingNumber = "829EEE2299YP-348B";
const order = {
  total: 2200,
  promo_code: "OZON-888",
  city: "Воронеж",
  phone: "private-phone",
  address: "private-address",
  items: [{
    quantity: 2,
    variant: { volume_ml: 50, perfume: { name: "Bois Imperial", brand: { name: "Essential Parfums" } } },
  }],
};

async function run(job, respond, { events = [], orderResult, updateResult, claimError, relayUrl } = {}) {
  const writes = [];
  const requests = [];
  let orderSelect;
  const db = {
    rpc() {
      return { abortSignal: async () => ({ error: claimError, data: [{ order_id: "29", attempts: 1, ...job }] }) };
    },
    from(table) {
      return {
        select(columns) {
          if (table === "website_orders") orderSelect = columns;
          return this;
        },
        eq() { return this; },
        order() { return this; },
        maybeSingle() { return this; },
        update(values) {
          writes.push(values);
          return this;
        },
        async abortSignal() {
          return table === "website_orders" ? orderResult ?? { data: order } : updateResult ?? { data: { order_id: 29 } };
        },
      };
    },
  };
  const record = event => events.push(event);
  await processWebsiteTelegramNotification(db, { info: record, warn: record },
    { token: "fixture", chatId: "-123", relayUrl, relaySecret: "private-secret" },
    async (url, options) => {
      if (relayUrl) {
        assert.equal(url, relayUrl);
        assert.equal(options.headers.Authorization, "Bearer private-secret");
        assert.equal(options.headers["X-Expected-Chat"], "-123");
      }
      requests.push({ method: url.split("/").at(-1), body: JSON.parse(options.body) });
      return respond();
    });
  assert.equal(requests.length, 1);
  return { writes, request: requests[0], orderSelect, events };
}

const pending = { message_id: null, chat_id: null, posting_number: null };

test("logs configuration availability on startup without exposing values", async (t) => {
  const events = [];
  const hooks = {};
  const record = event => events.push(event);
  const app = { log: { info: record, warn: record }, addHook(name, fn) { hooks[name] = fn; } };
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = { ...original, WEBSITE_TELEGRAM_BOT_TOKEN: "private-token", WEBSITE_TELEGRAM_CHAT_ID: "" };
  await websiteTelegramWorker(app, {});
  assert.equal(hooks.onListen, undefined);
  process.env.WEBSITE_TELEGRAM_CHAT_ID = "private-chat";
  await websiteTelegramWorker(app, {});
  await hooks.onListen();
  await hooks.preClose();
  await hooks.onClose();
  assert.deepEqual(events, [
    { event: "website_telegram_worker_disabled", tokenConfigured: true, chatConfigured: false },
    { event: "website_telegram_worker_started", tokenConfigured: true, chatConfigured: true },
  ]);
});

test("traces delivery without logging credentials, posting numbers or message contents", async () => {
  const { events } = await run({ ...pending, posting_number: postingNumber, attempts: 189 },
    () => Response.json({ ok: true, result: { message_id: 72, text: "private-response" } }));
  assert.deepEqual(events.map(e => e.event), [
    "website_telegram_claimed", "website_telegram_order_loaded", "website_telegram_formatted",
    "website_telegram_updated", "website_telegram_request", "website_telegram_response", "website_telegram_updated",
  ]);
  assert.ok(events.every(e => e.orderId === "29" && e.attempt === 189));
  assert.equal(events[0].postingNumberAvailable, true);
  assert.equal(events[3].state, "sending");
  assert.equal(events[5].status, 200);
  assert.equal(events[6].state, "sent");
  assert.doesNotMatch(JSON.stringify(events), /private|fixture|-123|829EEE|Воронеж|Bois|OZON-888|Новый заказ/);
});

test("identifies claim, read, formatting and lease failures without sending or logging raw errors", async () => {
  const error = { code: "42501", message: "private-phone", details: "private-token" };
  for (const [options, stage, message] of [
    [{ claimError: error }, "claim", "Permission denied"],
    [{ orderResult: { error: { ...error, code: "PGRST100" } } }, "order", "Query parsing failed"],
    [{ orderResult: { data: null } }, "order", "Paid and confirmed order unavailable"],
    [{ orderResult: { data: { items: [] } } }, "order", "Order items unavailable"],
    [{ orderResult: { data: { items: [{ variant: null }] } } }, "format", "Telegram message formatting failed"],
    [{ updateResult: { error } }, "update", "Permission denied"],
    [{ updateResult: { data: null } }, "update", "No matching notification lease returned"],
  ]) {
    const events = [];
    let called = false;
    await assert.rejects(run(pending, () => { called = true; }, { ...options, events }), { message });
    assert.equal(called, false);
    const failure = events.at(-1);
    assert.equal(failure.stage, stage);
    assert.equal(failure.message, message);
    if (stage === "update") assert.equal(failure.state, "sending");
    if (message === "Query parsing failed") assert.equal(failure.code, "PGRST100");
    assert.doesNotMatch(JSON.stringify(events), /private|fixture|-123/);
  }
});

test("selects the complete nested order items, variants, perfumes and brands", async () => {
  const { orderSelect } = await run(pending, () => Response.json({
    ok: true, result: { message_id: 72 },
  }));
  assert.equal(orderSelect, "order_number,total,promo_code,city,items:website_order_items(" +
    "quantity,variant:perfume_variants(volume_ml,perfume:perfumes(name,brand:brands(name))))");
});

test("sends a paid order before shipment and saves the message ID", async () => {
  const { writes, request } = await run(pending, () => Response.json({
    ok: true, result: { message_id: 72 },
  }));
  assert.equal(request.method, "sendMessage");
  assert.equal(request.body.text, [
    "🛍 Новый заказ с сайта №29", "", "✅ Оплата подтверждена", "", "Состав заказа:", "",
    "1. Essential Parfums — Bois Imperial", "50 мл × 2 шт.", "",
    "Количество: 2 шт.", "Сумма: 2\u00a0200 ₽", "Промокод: OZON-888", "Город: Воронеж",
    "", "📦 Необходимо собрать заказ.",
  ].join("\n"));
  assert.equal(writes[0].state, "sending");
  assert.equal(writes[1].state, "sent");
  assert.equal(writes[1].message_id, 72);
});

test("omits an unavailable paid total from the initial alert", async () => {
  const { request } = await run(pending, () => Response.json({ ok: true, result: { message_id: 72 } }),
    { orderResult: { data: { ...order, total: null } } });
  assert.doesNotMatch(request.body.text, /Сумма:/);
});

test("edits the original group message and accepts a replay of the same edit", async () => {
  const { writes, request } = await run({
    message_id: 72, chat_id: "-456", posting_number: postingNumber,
  }, () => Response.json({ ok: false, error_code: 400, description: "message is not modified" },
    { status: 400 }));
  assert.equal(request.method, "editMessageText");
  assert.match(request.body.text, /Сумма: 2\u00a0200 ₽/);
  assert.equal(request.body.message_id, 72);
  assert.equal(request.body.chat_id, "-456");
  assert.match(request.body.text, new RegExp(`Отправление Ozon: ${postingNumber}`));
  assert.equal(writes[0].posting_number, postingNumber);
});

test("reschedules a Telegram rate limit using retry_after", async () => {
  const start = Date.now();
  const { writes } = await run(pending, () => Response.json({
    ok: false, error_code: 429, parameters: { retry_after: 60 },
  }, { status: 429 }));
  assert.equal(writes[1].state, "pending");
  assert.ok(Date.parse(writes[1].next_attempt_at) >= start + 60000);
});

test("parks an initial send with an unknown outcome to avoid duplicates", async () => {
  const { writes, events } = await run(pending, () => { throw new Error("response lost: private-token"); });
  assert.ok(events.some(e => e.event === "website_telegram_request_failed"));
  assert.doesNotMatch(JSON.stringify(events), /private-token/);
  assert.equal(writes[1].state, "blocked");
  assert.equal(writes[1].failure_reason, "SEND_OUTCOME_UNKNOWN");
});

test("relay carries the website reference and saves acceptance without exposing the secret", async () => {
  const { request, writes, events } = await run(pending,
    () => Response.json({ status: "accepted", message_id: 12 }), {
      relayUrl: "https://example.test/notifications",
      orderResult: { data: { ...order, order_number: "LDP-123-1234ABCD" } },
    });
  assert.deepEqual(Object.keys(request.body), ["text"]);
  assert.match(request.body.text, /LDP-123-1234ABCD/);
  assert.equal(writes[1].message_id, 12);
  assert.ok(events.some(e => e.orderNumber === "LDP-123-1234ABCD" && e.durationMs >= 0));
  assert.doesNotMatch(JSON.stringify(events), /private-secret/);
});

test("only definite non-delivery is rescheduled on relay failure", async () => {
  for (const [status, data, expected] of [
    [503, { status: "unsent", reason: "ECONNREFUSED" }, "pending"],
    [502, { status: "rejected", error_code: 429, retry_after: 30 }, "pending"],
    [504, { status: "unknown" }, "blocked"],
    [200, { status: "accepted" }, "blocked"],
  ]) {
    const { writes } = await run(pending, () => Response.json(data, { status }),
      { relayUrl: "https://example.test/notifications" });
    assert.equal(writes[1].state, expected);
  }
});

test("timeout diagnostics include elapsed time and redact raw error text", async () => {
  const { events, writes } = await run(pending, () => { throw new DOMException("private", "TimeoutError"); });
  assert.ok(events.some(event => event.reason === "TIMEOUT" && event.durationMs >= 0));
  assert.equal(writes[1].state, "blocked");
  assert.doesNotMatch(JSON.stringify(events), /private/);
});
