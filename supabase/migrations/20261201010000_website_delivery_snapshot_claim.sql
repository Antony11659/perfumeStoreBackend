BEGIN;

-- This claim is used only by the staged internal snapshot path. Keep the
-- existing manual and job RPCs on v1 and delegate the state transition to v1.
CREATE FUNCTION public.claim_website_delivery_creation_v2(
  p_order_id bigint, p_key uuid, p_body text, p_retry boolean
)
RETURNS TABLE (creation_key uuid, creation_body text, previous_state text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
  web_order public.website_orders%ROWTYPE;
  delivery public.website_order_deliveries%ROWTYPE;
  checkout_parcel jsonb;
  quote jsonb;
  expected_body jsonb;
BEGIN
  IF p_key IS NULL OR p_body IS NULL OR p_retry IS NULL THEN RETURN; END IF;

  SELECT o.* INTO web_order FROM public.website_orders AS o
    WHERE o.id = p_order_id AND o.status = 'paid' AND o.payment_state = 'confirmed'
    FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT d.* INTO delivery FROM public.website_order_deliveries AS d
    WHERE d.order_id = p_order_id AND d.provider = 'ozon' AND d.delivery_type = 'pvz'
      AND d.status = 'calculated'
      AND d.external_order_number IS NULL AND d.external_posting_number IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  checkout_parcel := delivery.checkout_parcel_snapshot;
  quote := delivery.quote_snapshot;
  IF NOT coalesce(checkout_parcel->'version' IN ('2'::jsonb, '3'::jsonb), false)
     OR quote->'version' IS DISTINCT FROM '1'::jsonb
     OR quote->>'currencyCode' IS DISTINCT FROM 'RUB'
     OR quote->>'pickupPointId' IS DISTINCT FROM delivery.delivery_point_id::text
     OR (quote->>'cutoffAt')::timestamptz IS DISTINCT FROM delivery.cutoff_at::timestamptz
     OR NOT coalesce((quote->>'cutoffAt')::timestamptz > clock_timestamp(), false)
     OR (quote->>'declaredValue')::numeric IS DISTINCT FROM web_order.subtotal
     OR (quote->>'deliveryCost')::numeric IS DISTINCT FROM delivery.delivery_cost
     OR (quote->>'insuranceCost')::numeric IS DISTINCT FROM delivery.insurance_cost
     OR (quote->>'customerDeliveryPrice')::numeric IS DISTINCT FROM delivery.customer_delivery_price
     OR delivery.customer_delivery_price IS DISTINCT FROM web_order.delivery_price
     OR web_order.total IS DISTINCT FROM web_order.subtotal + web_order.delivery_price
     OR (quote->>'estimatedDeliveryDays')::integer IS DISTINCT FROM delivery.estimated_delivery_days
  THEN RETURN; END IF;

  IF checkout_parcel->'version' = '3'::jsonb
     AND NOT public.website_checkout_parcel_v3_valid_v1(checkout_parcel) THEN RETURN; END IF;

  -- The insert-time trigger already validates snapshot structure. Recheck
  -- allocation and pricing against the persisted lines before binding the body.
  IF EXISTS (
    WITH allocation AS (
      SELECT (item->>'variantId')::bigint AS variant_id, (item->>'quantity')::bigint AS quantity
      FROM jsonb_array_elements(checkout_parcel->'items') AS entries(item)
    ), actual AS (
      SELECT i.variant_id, sum(i.quantity) AS quantity
      FROM public.website_order_items AS i WHERE i.order_id = p_order_id GROUP BY 1
    )
    SELECT 1 FROM allocation AS a FULL JOIN actual AS i USING (variant_id)
    WHERE a.quantity IS DISTINCT FROM i.quantity
  ) OR EXISTS (
    SELECT 1 FROM public.website_order_items AS i WHERE i.order_id = p_order_id
      AND (i.quantity IS NULL OR i.quantity <= 0 OR i.unit_price IS NULL OR i.unit_price < 0
        OR i.unit_price <> trunc(i.unit_price, 2)
        OR i.line_total IS DISTINCT FROM i.unit_price * i.quantity)
  ) OR web_order.subtotal IS DISTINCT FROM (
    SELECT sum(i.line_total) FROM public.website_order_items AS i WHERE i.order_id = p_order_id
  ) THEN RETURN; END IF;

  -- Compare the entire request, including the original cutoff string and the
  -- single posting. v1 also requires byte-identical body and key on retry.
  expected_body := jsonb_build_object(
    'order_external_id', web_order.order_number,
    'recipient', jsonb_build_object(
      'phone_number', '+' || regexp_replace(web_order.phone, '[^0-9]', '', 'g'),
      'full_name', btrim(web_order.customer_name)
    ),
    'delivery', jsonb_build_object('delivery_point', jsonb_build_object(
      'delivery_point_id', (quote->>'pickupPointId')::bigint
    )),
    'postings', jsonb_build_array(jsonb_build_object(
      'request_id', 1,
      'posting_external_id', web_order.order_number || '-1',
      'shipment_method_id', (quote->>'shipmentMethodId')::bigint,
      'description', 'Perfume',
      'declared_value', jsonb_build_object('amount', quote->>'declaredValue', 'currency_code', 'RUB'),
      'cutoff_at', quote->>'cutoffAt',
      'dimensions', checkout_parcel->'dimensions'
    ))
  );
  IF p_body::jsonb IS DISTINCT FROM expected_body THEN RETURN; END IF;

  RETURN QUERY SELECT claimed.creation_key, claimed.creation_body, claimed.previous_state
    FROM public.claim_website_delivery_creation_v1(p_order_id, p_key, p_body, p_retry) AS claimed;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_website_delivery_creation_v2(bigint, uuid, text, boolean)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_website_delivery_creation_v2(bigint, uuid, text, boolean)
  TO service_role;

COMMIT;
