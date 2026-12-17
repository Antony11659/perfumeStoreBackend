function promoLabel(code, mode) {
  if (mode === "website" && code === null) return "No promo";
  if (mode === "discount" && typeof code === "string" && code.trim()) return code;
  return "Not recorded";
}

export default async function websiteOrders(app, { db }) {
  app.get("/website-orders", {
    schema: {
      tags: ["ERP"],
      security: [{ erpBearer: [] }],
      querystring: { type: "object", properties: { page: { type: "integer", minimum: 1, maximum: 1000000, default: 1 } } },
    },
  }, async (request, reply) => {
    const offset = (request.query.page - 1) * 25;
    reply.header("Cache-Control", "private, no-store");
    const { data, error, status } = await db.from("website_orders")
      .select("id,order_number,created_at,promo_code,pricing_mode,total,delivery_price,items:website_order_items(quantity,unit_price,line_total,variant:perfume_variants(volume_ml,perfume:perfumes(name,brand:brands(name)))),deliveries:website_order_deliveries(status,creation_state,external_posting_number),telegram:website_telegram_notifications(state,attempts,failure_reason,lease_until,message_id)")
      .eq("status", "paid").eq("payment_state", "confirmed")
      .order("created_at", { ascending: false }).order("id", { ascending: false })
      .range(offset, offset + 25).abortSignal(AbortSignal.timeout(5000));
    if (status === 416 && error?.code === "PGRST103") return { orders: [], hasMore: false };
    if (error) return reply.code(503).send({ message: "Orders unavailable" });
    const orders = data.slice(0, 25).map(({ total, delivery_price, promo_code, pricing_mode, telegram, ...order }) => ({
      ...order,
      telegram: telegram && {
        state: telegram.state, attempts: telegram.attempts, failure_reason: telegram.failure_reason,
        lease_until: telegram.lease_until, hasMessage: telegram.message_id != null,
      },
      promo: promoLabel(promo_code, pricing_mode),
      finance: { amountPaid: total, deliveryCharge: delivery_price, discount: null },
    }));
    return { orders, hasMore: data.length > 25 };
  });

  app.post("/website-orders/:id/telegram/retry", {
    schema: {
      tags: ["ERP"],
      security: [{ erpBearer: [] }],
      params: { type: "object", properties: { id: { type: "string", pattern: "^[1-9][0-9]{0,18}$" } } },
      body: {
        type: "object", required: ["attempts", "state", "checkedChat"],
        properties: {
          attempts: { type: "integer", minimum: 1 },
          state: { enum: ["blocked", "sending"] },
          checkedChat: { const: true },
          hasMessage: { type: "boolean" },
        },
      },
    },
  }, async (request, reply) => {
    const { state, attempts, hasMessage } = request.body;
    const nextState = hasMessage ? "sent" : "pending";
    const now = new Date().toISOString();
    // Keep the attempt count as a version so stale confirmations cannot replay a later failure.
    const query = db.from("website_telegram_notifications")
      .update({ state: nextState, next_attempt_at: now, failure_reason: null, lease_token: null, lease_until: null })
      .eq("order_id", request.params.id).eq("state", state).eq("attempts", attempts)
      .is("posting_number", null);
    if (hasMessage) query.not("message_id", "is", null);
    else query.is("message_id", null);
    if (state === "sending") query.lt("lease_until", now);
    else query.is("lease_token", null);
    const { data, error } = await query.select("order_id").maybeSingle().abortSignal(AbortSignal.timeout(5000));
    if (error) return reply.code(503).send({ message: "Could not verify retry" });
    if (!data) return reply.code(409).send({ message: "Refresh the order before retrying" });
    request.log.info({ event: "website_telegram_requeued", orderId: request.params.id, attempts });
    return { state: nextState };
  });
}
