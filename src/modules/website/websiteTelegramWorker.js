import { randomUUID } from "node:crypto";

const pollIntervalMs = 5000;
const requestTimeoutMs = 10000;
const amountFormat = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const unsentNetworkErrors = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT",
]);

export function formatWebsiteTelegramMessage(orderId, order, postingNumber) {
  const items = order.items.map((item, index) => {
    const { volume_ml: volume, perfume } = item.variant;
    return `${index + 1}. ${perfume.brand.name} — ${perfume.name}\n${volume} мл × ${item.quantity} шт.`;
  });
  const quantity = order.items.reduce((sum, item) => sum + item.quantity, 0);
  return [
    `🛍 Новый заказ с сайта №${orderId}`,
    "",
    "✅ Оплата подтверждена",
    "",
    "Состав заказа:",
    "",
    items.join("\n\n"),
    "",
    `Количество: ${quantity} шт.`,
    `Сумма: ${amountFormat.format(order.total)} ₽`,
    ...(order.promo_code ? [`Промокод: ${order.promo_code}`] : []),
    `Город: ${order.city}`,
    ...(postingNumber ? [`Отправление Ozon: ${postingNumber}`] : []),
    "",
    "📦 Необходимо собрать заказ.",
  ].join("\n");
}

async function deliver(fetchTelegram, config, job, text) {
  const editing = job.message_id !== null;
  try {
    const response = await fetchTelegram(
      `https://api.telegram.org/bot${config.token}/${editing ? "editMessageText" : "sendMessage"}`,
      {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(requestTimeoutMs),
        body: JSON.stringify({
          chat_id: job.chat_id ?? config.chatId,
          ...(editing && { message_id: job.message_id }),
          text,
          link_preview_options: { is_disabled: true },
        }),
      },
    );
    const result = await response.json().catch(() => null);
    if (response.ok && result?.ok === true &&
        (editing || (Number.isSafeInteger(result.result?.message_id) && result.result.message_id > 0))) {
      return { messageId: job.message_id ?? result.result.message_id };
    }

    if (editing && result?.error_code === 400 && /message is not modified/i.test(result.description)) {
      return { messageId: job.message_id };
    }
    const code = result?.ok === false ? result.error_code : null;
    if (response.status === 429 || code === 429) {
      return { retry: true, retryAfter: result?.parameters?.retry_after };
    }
    if (code >= 500 || (editing && response.status >= 500)) return { retry: true };
    if (code >= 400 && code < 500) return { reason: "TELEGRAM_REJECTED" };
  } catch (error) {
    if (editing || unsentNetworkErrors.has(error.cause?.code)) return { retry: true };
  }
  return editing ? { retry: true } : { reason: "SEND_OUTCOME_UNKNOWN" };
}

export async function processWebsiteTelegramNotification(db, log, config, fetchTelegram = fetch) {
  const token = randomUUID();
  const { data: jobs, error } = await db.rpc("claim_website_telegram_notification_v1", {
    p_lease_token: token,
  }).abortSignal(AbortSignal.timeout(requestTimeoutMs));
  if (error || !Array.isArray(jobs) || jobs.length > 1) throw new Error("Telegram queue claim failed");
  if (!jobs.length) return;

  const job = jobs[0];
  const editing = job.message_id !== null;
  const { data: order, error: orderError } = await db.from("website_orders")
    .select("total,promo_code,city,items:website_order_items(quantity,variant:perfume_variants(volume_ml,perfume:perfumes(name,brand:brands(name))))")
    .eq("id", job.order_id).eq("status", "paid").eq("payment_state", "confirmed")
    .order("variant_id", { referencedTable: "items" })
    .maybeSingle().abortSignal(AbortSignal.timeout(requestTimeoutMs));
  if (orderError || !order?.items.length) throw new Error("Telegram order data unavailable");

  const text = formatWebsiteTelegramMessage(job.order_id, order, job.posting_number);
  async function save(values) {
    const { data, error: saveError } = await db.from("website_telegram_notifications")
      .update(values).eq("order_id", job.order_id).eq("lease_token", token)
      .select("order_id").maybeSingle().abortSignal(AbortSignal.timeout(requestTimeoutMs));
    if (saveError || !data) throw new Error("Telegram queue update unconfirmed");
  }

  let outcome;
  if (text.length > 4096) {
    outcome = { reason: "MESSAGE_TOO_LONG" };
  } else {
    // Telegram has no send idempotency key. A crash or lost response after this
    // write leaves the initial send for reconciliation instead of replaying it.
    if (!editing) await save({ state: "sending", failure_reason: "SEND_OUTCOME_UNKNOWN" });
    outcome = await deliver(fetchTelegram, config, job, text);
  }

  const release = { lease_token: null, lease_until: null };
  if (outcome.messageId) {
    await save({
      ...release, state: "sent", message_id: outcome.messageId, chat_id: job.chat_id ?? config.chatId,
      posting_number: job.posting_number, attempts: 0, failure_reason: null,
    });
  } else if (outcome.retry) {
    const backoffSeconds = Math.min(900, 2 ** Math.min(job.attempts, 10));
    const retryAfter = Number.isSafeInteger(outcome.retryAfter) ? outcome.retryAfter : 0;
    await save({
      ...release, state: editing ? "sent" : "pending", failure_reason: "TELEGRAM_RETRY",
      next_attempt_at: new Date(Date.now() + Math.max(retryAfter, backoffSeconds) * 1000).toISOString(),
    });
  } else {
    await save({ ...release, state: "blocked", failure_reason: outcome.reason });
    log.warn({ event: "website_telegram_notification_blocked", orderId: job.order_id, reason: outcome.reason });
  }
}

export default async function websiteTelegramWorker(fastify, { db }) {
  const config = {
    token: process.env.WEBSITE_TELEGRAM_BOT_TOKEN?.trim(),
    chatId: process.env.WEBSITE_TELEGRAM_CHAT_ID?.trim(),
  };
  if (!config.token || !config.chatId) return;

  let stopped = false;
  let timer;
  let running;

  function schedule(delay) {
    if (stopped) return;
    timer = setTimeout(() => {
      running = processWebsiteTelegramNotification(db, fastify.log, config)
        .catch(() => fastify.log.warn({ event: "website_telegram_notification_poll_failed" }))
        .finally(() => schedule(pollIntervalMs));
    }, delay);
    timer.unref();
  }

  fastify.addHook("onListen", async () => schedule(0));
  fastify.addHook("preClose", async () => {
    stopped = true;
    clearTimeout(timer);
  });
  fastify.addHook("onClose", async () => {
    await running;
  });
}
