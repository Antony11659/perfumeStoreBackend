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
      .select("id,order_number,created_at,promo_code,pricing_mode,total,delivery_price,items:website_order_items(quantity,unit_price,line_total,variant:perfume_variants(volume_ml,perfume:perfumes(name,brand:brands(name)))),deliveries:website_order_deliveries(status,creation_state)")
      .eq("status", "paid").eq("payment_state", "confirmed")
      .order("created_at", { ascending: false }).order("id", { ascending: false })
      .range(offset, offset + 25).abortSignal(AbortSignal.timeout(5000));
    if (status === 416 && error?.code === "PGRST103") return { orders: [], hasMore: false };
    if (error) return reply.code(503).send({ message: "Orders unavailable" });
    const orders = data.slice(0, 25).map(({ total, delivery_price, promo_code, pricing_mode, ...order }) => ({
      ...order,
      promo: promoLabel(promo_code, pricing_mode),
      finance: { amountPaid: total, deliveryCharge: delivery_price, discount: null },
    }));
    return { orders, hasMore: data.length > 25 };
  });
}
