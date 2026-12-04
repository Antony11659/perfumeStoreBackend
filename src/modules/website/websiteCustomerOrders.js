const projection = `
  id,order_number,created_at,status,payment_state,subtotal,delivery_price,total,
  items:website_order_items(
    variant_id,quantity,unit_price,line_total,
    variant:perfume_variants(
      volume_ml,perfume:perfumes(name,brand:brands(name),images:perfume_images(image_url))
    )
  ),
  deliveries:website_order_deliveries(
    provider,delivery_type,status,creation_state,delivery_point_name,delivery_point_address,estimated_delivery_days
  )
`;

const imageRelation = "items.variant.perfume.images";
export const websiteCustomerOrderMaxPage = 1000;

function ownedOrders(db, ownerId) {
  return db.from("website_orders").select(projection).eq("owner_customer_id", ownerId)
    .order("is_primary", { referencedTable: imageRelation, ascending: false, nullsFirst: false })
    .order("sort_order", { referencedTable: imageRelation, nullsFirst: false })
    .order("id", { referencedTable: imageRelation })
    .limit(1, { referencedTable: imageRelation });
}

function customerOrder(row) {
  const deliveries = Array.isArray(row.deliveries) ? row.deliveries : [row.deliveries].filter(Boolean);
  return {
    id: row.id,
    orderNumber: row.order_number,
    createdAt: row.created_at,
    status: row.status,
    paymentState: row.payment_state,
    subtotal: row.subtotal,
    deliveryPrice: row.delivery_price,
    total: row.total,
    items: row.items.map((item) => ({
      variantId: item.variant_id,
      name: item.variant?.perfume?.name ?? null,
      brand: item.variant?.perfume?.brand?.name ?? null,
      imageUrl: item.variant?.perfume?.images?.[0]?.image_url ?? null,
      volumeMl: item.variant?.volume_ml ?? null,
      quantity: item.quantity,
      unitPrice: item.unit_price,
      lineTotal: item.line_total,
    })),
    deliveries: deliveries.map((delivery) => ({
      provider: delivery.provider,
      type: delivery.delivery_type,
      status: delivery.status,
      shipmentRegistered: delivery.provider === "ozon" && delivery.creation_state === "created",
      pickupPointName: delivery.delivery_point_name,
      pickupPointAddress: delivery.delivery_point_address,
      estimatedDeliveryDays: delivery.estimated_delivery_days,
    })),
  };
}

export async function listWebsiteCustomerOrders(db, ownerId, { page, pageSize }) {
  const first = (page - 1) * pageSize;
  const { data, error, status } = await ownedOrders(db, ownerId)
    .order("created_at", { ascending: false, nullsFirst: false })
    .order("id", { ascending: false })
    .range(first, first + pageSize)
    .abortSignal(AbortSignal.timeout(5000));
  if (status === 416 && error?.code === "PGRST103") return { orders: [], page, pageSize, hasMore: false };
  if (error) throw new Error("Customer order history unavailable");
  return {
    orders: data.slice(0, pageSize).map(customerOrder),
    page,
    pageSize,
    hasMore: page < websiteCustomerOrderMaxPage && data.length > pageSize,
  };
}

export async function getWebsiteCustomerOrder(db, ownerId, orderId) {
  const { data, error } = await ownedOrders(db, ownerId).eq("id", orderId)
    .maybeSingle().abortSignal(AbortSignal.timeout(5000));
  if (error) throw new Error("Customer order history unavailable");
  return data ? customerOrder(data) : null;
}
