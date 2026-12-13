import assert from "node:assert/strict";
import test from "node:test";
import { processWebsiteTelegramNotification } from "../src/modules/website/websiteTelegramWorker.js";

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

async function run(job, respond) {
  const writes = [];
  const requests = [];
  let orderSelect;
  const db = {
    rpc() {
      return { abortSignal: async () => ({ data: [{ order_id: "29", attempts: 1, ...job }] }) };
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
          return { data: table === "website_orders" ? order : { order_id: 29 } };
        },
      };
    },
  };
  await processWebsiteTelegramNotification(db, { warn() {} }, { token: "fixture", chatId: "-123" },
    async (url, options) => {
      requests.push({ method: url.split("/").at(-1), body: JSON.parse(options.body) });
      return respond();
    });
  assert.equal(requests.length, 1);
  return { writes, request: requests[0], orderSelect };
}

const pending = { message_id: null, chat_id: null, posting_number: null };

test("selects the complete nested order items, variants, perfumes and brands", async () => {
  const { orderSelect } = await run(pending, () => Response.json({
    ok: true, result: { message_id: 72 },
  }));
  assert.equal(orderSelect, "total,promo_code,city,items:website_order_items(" +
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

test("edits the original group message and accepts a replay of the same edit", async () => {
  const { writes, request } = await run({
    message_id: 72, chat_id: "-456", posting_number: postingNumber,
  }, () => Response.json({ ok: false, error_code: 400, description: "message is not modified" },
    { status: 400 }));
  assert.equal(request.method, "editMessageText");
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
  const { writes } = await run(pending, () => { throw new Error("response lost"); });
  assert.equal(writes[1].state, "blocked");
  assert.equal(writes[1].failure_reason, "SEND_OUTCOME_UNKNOWN");
});
