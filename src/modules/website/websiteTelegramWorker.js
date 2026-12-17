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
    ...(order.order_number ? [`Заказ на сайте: ${order.order_number}`] : []),
    "",
    "✅ Оплата подтверждена",
    "",
    "Состав заказа:",
    "",
    items.join("\n\n"),
    "",
    `Количество: ${quantity} шт.`,
    ...(/^\d+(?:\.\d+)?$/.test(String(order.total)) && Number(order.total) > 0
      ? [`Сумма: ${amountFormat.format(order.total)} ₽`] : []),
    ...(order.promo_code ? [`Промокод: ${order.promo_code}`] : []),
    `Город: ${order.city}`,
    ...(postingNumber ? [`Отправление Ozon: ${postingNumber}`] : []),
    "",
    "📦 Необходимо собрать заказ.",
  ].join("\n");
}

function relayResult(response, data) {
  if (response.ok && data?.status === "accepted") {
    return { ok: true, result: { message_id: data.message_id } };
  }
  if (response.status === 503 && data?.status === "unsent" && unsentNetworkErrors.has(data.reason)) {
    return { ok: false, unsent: true, reason: data.reason };
  }
  if (response.status === 502 && data?.status === "rejected") {
    return {
      ok: false, error_code: Number.isInteger(data.error_code) ? data.error_code : null,
      parameters: { retry_after: data.retry_after },
      reason: /^[a-z_]{1,32}$/.test(data.reason) ? data.reason : "rejected",
    };
  }
  if ([400, 401, 409].includes(response.status) && ["invalid_payload", "unauthorized", "chat_mismatch"].includes(data?.error)) {
    return { ok: false, error_code: response.status, reason: data.error };
  }
  const reason = response.headers.get("x-notification-error");
  return { reason: ["TIMEOUT", "INVALID_JSON", "REQUEST_FAILED"].includes(reason) ? reason : "INVALID_RESPONSE" };
}

async function deliver(fetchTelegram, config, job, text, log, context) {
  const editing = job.message_id !== null;
  const method = editing ? "editMessageText" : "sendMessage";
  const trace = { ...context, method, transport: config.relayUrl ? "relay" : "direct" };
  log.info({ ...trace, event: "website_telegram_request" });
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const chatId = job.chat_id ?? config.chatId;
  const signal = AbortSignal.timeout(requestTimeoutMs);
  try {
    const response = await fetchTelegram(
      config.relayUrl || `https://api.telegram.org/bot${config.token}/${method}`,
      {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          ...(config.relayUrl && { Authorization: "Bearer " + config.relaySecret, "X-Expected-Chat": chatId }),
        },
        signal,
        body: JSON.stringify({
          ...(!config.relayUrl && { chat_id: chatId, link_preview_options: { is_disabled: true } }),
          ...(editing && { message_id: job.message_id }),
          text,
        }),
      },
    );
    const data = await response.json().catch(error => {
      if (response.status === 429) return null;
      throw error;
    });
    const result = config.relayUrl ? relayResult(response, data) : data;
    const validId = Number.isSafeInteger(result?.result?.message_id) && result.result.message_id > 0;
    log.info({
      ...trace, event: "website_telegram_response", status: response.status, durationMs: elapsed(),
      reason: config.relayUrl ? result.reason : undefined,
      messageIdPresent: validId,
      ok: result?.ok === true, apiCode: Number.isInteger(result?.error_code) ? result.error_code : undefined,
    });
    if (response.ok && result?.ok === true &&
        (editing || validId)) {
      return { messageId: job.message_id ?? result.result.message_id };
    }

    if (editing && result?.error_code === 400 && /message is not modified/i.test(result.description)) {
      return { messageId: job.message_id };
    }
    const code = result?.ok === false ? result.error_code : null;
    if (response.status === 429 || code === 429 || (config.relayUrl && result.unsent)) {
      return { retry: true, retryAfter: result?.parameters?.retry_after };
    }
    if (code >= 400 && code < 500) return { reason: "TELEGRAM_REJECTED" };
    if (code >= 500 || (editing && response.status >= 500)) return { retry: true };
  } catch (error) {
    const code = error?.cause?.code;
    const knownNetworkError = unsentNetworkErrors.has(code) ||
      ["ECONNRESET", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(code);
    log.warn({
      ...trace, event: "website_telegram_request_failed", durationMs: elapsed(),
      reason: knownNetworkError ? code : signal.aborted || error?.name === "TimeoutError" ? "TIMEOUT" :
        error instanceof SyntaxError ? "INVALID_JSON" : "REQUEST_FAILED",
    });
    if (editing || unsentNetworkErrors.has(error?.cause?.code)) return { retry: true };
  }
  return editing ? { retry: true } : { reason: "SEND_OUTCOME_UNKNOWN" };
}

export async function processWebsiteTelegramNotification(db, log, config, fetchTelegram = fetch) {
  const context = { stage: "claim", message: "Telegram queue claim failed" };
  try {
    await processJob(db, log, config, fetchTelegram, context);
  } catch (error) {
    // Raw errors can include URLs, query values or row contents.
    const code = typeof error?.code === "string" && /^(?:PGRST\d{3}|[0-9A-Z]{5})$/.test(error.code)
      ? error.code : undefined;
    const message = {
      PGRST100: "Query parsing failed",
      PGRST116: "Unexpected row count",
      PGRST200: "Relationship missing",
      PGRST201: "Ambiguous relationship",
      "42501": "Permission denied",
      "23514": "Check constraint failed",
      "57014": "Query canceled",
    }[code] ?? (error?.name === "TimeoutError" ? "Request timed out" : context.message);
    log.warn({ ...context, event: "website_telegram_notification_poll_failed", code, message });
    throw new Error(message);
  }
}

async function processJob(db, log, config, fetchTelegram, context) {
  const token = randomUUID();
  const { data: jobs, error } = await db.rpc("claim_website_telegram_notification_v1", {
    p_lease_token: token,
  }).abortSignal(AbortSignal.timeout(requestTimeoutMs));
  if (error) throw error;
  if (!Array.isArray(jobs) || jobs.length > 1) throw new Error(context.message);
  if (!jobs.length) return;

  const job = jobs[0];
  const editing = job.message_id !== null;
  const trace = {
    orderId: /^\d+$/.test(job.order_id) ? job.order_id : undefined,
    attempt: Number.isInteger(job.attempts) ? job.attempts : undefined,
  };
  Object.assign(context, trace);
  log.info({
    ...trace, event: "website_telegram_claimed", editing,
    postingNumberAvailable: Boolean(job.posting_number),
  });
  context.stage = "order";
  context.message = "Telegram order query failed";
  const { data: order, error: orderError } = await db.from("website_orders")
    .select("order_number,total,promo_code,city,items:website_order_items(quantity,variant:perfume_variants(volume_ml,perfume:perfumes(name,brand:brands(name))))")
    .eq("id", job.order_id).eq("status", "paid").eq("payment_state", "confirmed")
    .order("variant_id", { referencedTable: "items" })
    .maybeSingle().abortSignal(AbortSignal.timeout(requestTimeoutMs));
  if (orderError) throw orderError;
  if (!order?.items?.length) {
    context.message = order ? "Order items unavailable" : "Paid and confirmed order unavailable";
    throw new Error(context.message);
  }
  if (/^LDP-\d+-[A-F0-9]{8}$/.test(order.order_number)) trace.orderNumber = order.order_number;
  log.info({ event: "website_telegram_order_loaded", ...trace });

  context.stage = "format";
  context.message = "Telegram message formatting failed";
  const text = formatWebsiteTelegramMessage(job.order_id, order, job.posting_number);
  const tooLong = [...text].length > 4096;
  log.info({ event: "website_telegram_formatted", ...trace, tooLong });
  async function save(values) {
    context.stage = "update";
    context.state = values.state;
    context.message = "Telegram queue update failed";
    const { data, error: saveError } = await db.from("website_telegram_notifications")
      .update(values).eq("order_id", job.order_id).eq("lease_token", token)
      .select("order_id").maybeSingle().abortSignal(AbortSignal.timeout(requestTimeoutMs));
    if (saveError) throw saveError;
    if (!data) {
      context.message = "No matching notification lease returned";
      throw new Error(context.message);
    }
    log.info({
      event: "website_telegram_updated", ...trace, state: values.state, reason: values.failure_reason,
    });
  }

  let outcome;
  if (tooLong) {
    outcome = { reason: "MESSAGE_TOO_LONG" };
  } else {
    // Telegram has no send idempotency key. A crash or lost response after this
    // write leaves the initial send for reconciliation instead of replaying it.
    if (!editing) await save({ state: "sending", failure_reason: "SEND_OUTCOME_UNKNOWN" });
    delete context.state;
    context.stage = "telegram";
    context.message = "Telegram delivery failed";
    outcome = await deliver(fetchTelegram, config, job, text, log, trace);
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
    log.warn({ event: "website_telegram_notification_blocked", ...trace, reason: outcome.reason });
  }
}

export default async function websiteTelegramWorker(fastify, { db }) {
  const config = {
    token: process.env.WEBSITE_TELEGRAM_BOT_TOKEN?.trim(),
    chatId: process.env.WEBSITE_TELEGRAM_CHAT_ID?.trim(),
    relayUrl: process.env.WEBSITE_TELEGRAM_RELAY_URL?.trim(),
    relaySecret: process.env.WEBSITE_TELEGRAM_RELAY_SECRET?.trim(),
  };
  const availability = { tokenConfigured: Boolean(config.token), chatConfigured: Boolean(config.chatId) };
  if (config.relayUrl || config.relaySecret) {
    const url = URL.canParse(config.relayUrl) && new URL(config.relayUrl);
    if (!url || url.username || url.password || url.search || url.hash || url.pathname !== "/notifications" ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
        !config.relaySecret || !config.chatId) {
      fastify.log.warn({ event: "website_telegram_worker_disabled", reason: "INVALID_RELAY_CONFIG" });
      return;
    }
  } else if (!config.token || !config.chatId) {
    fastify.log.warn({ event: "website_telegram_worker_disabled", ...availability });
    return;
  }

  let stopped = false;
  let timer;
  let running;

  function schedule(delay) {
    if (stopped) return;
    timer = setTimeout(() => {
      running = processWebsiteTelegramNotification(db, fastify.log, config)
        .catch(() => {}) // The processor already logged the sanitized failure.
        .finally(() => schedule(pollIntervalMs));
    }, delay);
    timer.unref();
  }

  fastify.addHook("onListen", async () => {
    fastify.log.info({ event: "website_telegram_worker_started", ...availability });
    schedule(0);
  });
  fastify.addHook("preClose", async () => {
    stopped = true;
    clearTimeout(timer);
  });
  fastify.addHook("onClose", async () => {
    await running;
  });
}
