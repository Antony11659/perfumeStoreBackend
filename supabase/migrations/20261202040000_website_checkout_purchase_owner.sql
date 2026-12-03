BEGIN;

ALTER TABLE public.website_orders ADD COLUMN owner_customer_id uuid REFERENCES public.customers(id);
ALTER TABLE public.website_order_requests ADD COLUMN owner_customer_id uuid REFERENCES public.customers(id);

CREATE INDEX website_orders_owner_customer_id_idx
  ON public.website_orders (owner_customer_id)
  WHERE owner_customer_id IS NOT NULL;

GRANT SELECT (owner_customer_id), INSERT (owner_customer_id) ON public.website_orders, public.website_order_requests TO service_role;

CREATE OR REPLACE FUNCTION public.persist_website_order_v3(
  p_key uuid,
  p_hash text,
  p_prepared jsonb,
  p_snapshots jsonb,
  p_owner_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
  r public.website_order_requests%ROWTYPE;
  o public.website_orders%ROWTYPE;
  d public.website_order_deliveries%ROWTYPE;
  saved public.website_orders%ROWTYPE;
  result jsonb;
  customer_phone text;
  resolved_customer_id uuid;
BEGIN
  IF p_key IS NULL OR p_hash IS NULL
     OR p_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid idempotency arguments'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO r
  FROM public.website_order_requests
  WHERE idempotency_key = p_key;

  IF NOT FOUND THEN
    -- The primary key resolves concurrent first reservations. Under the default
    -- READ COMMITTED isolation, the next statement sees the winning reservation.
    -- Contention may raise a lock timeout: retry the same key/hash, never a new key.
    INSERT INTO public.website_order_requests (
      idempotency_key, request_hash, owner_customer_id
    )
    VALUES (p_key, p_hash, p_owner_id)
    ON CONFLICT (idempotency_key) DO NOTHING;

    SELECT * INTO STRICT r
    FROM public.website_order_requests
    WHERE idempotency_key = p_key;
  END IF;

  IF r.request_hash <> p_hash OR r.owner_customer_id IS DISTINCT FROM p_owner_id THEN
    RETURN jsonb_build_object('outcome', 'conflict');
  END IF;

  IF r.state = 'completed' THEN
    RETURN jsonb_build_object(
      'outcome', 'completed',
      'response', r.response_body
    );
  END IF;

  IF p_prepared IS NULL THEN
    RETURN jsonb_build_object('outcome', 'ready');
  END IF;

  BEGIN
    SELECT * INTO STRICT r
    FROM public.website_order_requests
    WHERE idempotency_key = p_key
    FOR UPDATE NOWAIT;
  EXCEPTION
    WHEN lock_not_available THEN
      RETURN jsonb_build_object('outcome', 'in_progress');
  END;

  -- Another finalizer may have committed between the first read and this lock.
  IF r.request_hash <> p_hash OR r.owner_customer_id IS DISTINCT FROM p_owner_id THEN
    RETURN jsonb_build_object('outcome', 'conflict');
  END IF;

  IF r.state = 'completed' THEN
    RETURN jsonb_build_object(
      'outcome', 'completed',
      'response', r.response_body
    );
  END IF;

  IF jsonb_typeof(p_prepared->'order') IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_prepared->'delivery') IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_prepared->'items') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Invalid prepared order'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_array_length(p_prepared->'items') = 0 THEN
    RAISE EXCEPTION 'Order items required'
      USING ERRCODE = '22023';
  END IF;

  -- Use actual table composite types rather than assuming monetary, PVZ or
  -- cutoff column types. Explicit INSERT columns preserve identity/defaults.
  IF p_snapshots IS NOT NULL AND (
    jsonb_typeof(p_snapshots->'checkout_parcel_snapshot') IS DISTINCT FROM 'object'
    OR jsonb_typeof(p_snapshots->'quote_snapshot') IS DISTINCT FROM 'object'
  ) THEN
    RAISE SQLSTATE '22023' USING MESSAGE = 'Both delivery snapshots are required';
  END IF;

  o := jsonb_populate_record(
    NULL::public.website_orders,
    (p_prepared->'order') - 'customer_id'
  );
  d := jsonb_populate_record(
    NULL::public.website_order_deliveries,
    p_prepared->'delivery'
  );

  -- Match the Ozon checkout digit extraction without changing the order phone.
  customer_phone := regexp_replace(o.phone COLLATE "C", '[^0-9]', '', 'g');
  IF customer_phone COLLATE "C" ~ '^7[0-9]{10}$' THEN
    customer_phone := '+' || customer_phone;
    INSERT INTO public.customers (name, phone)
    VALUES (o.customer_name, customer_phone)
    ON CONFLICT (phone) DO NOTHING
    RETURNING id INTO resolved_customer_id;

    IF NOT FOUND THEN
      -- A separate statement sees the committed winner under READ COMMITTED.
      SELECT id INTO STRICT resolved_customer_id
      FROM public.customers
      WHERE phone = customer_phone;
    END IF;
  END IF;

  INSERT INTO public.website_orders (
    order_number, customer_name, phone, messenger, city,
    address, comment, promo_code, pricing_mode,
    subtotal, delivery_price, total, status, customer_id, owner_customer_id
  )
  VALUES (
    o.order_number, o.customer_name, o.phone, o.messenger, o.city,
    o.address, o.comment, o.promo_code, o.pricing_mode,
    o.subtotal, o.delivery_price, o.total, 'new', resolved_customer_id, r.owner_customer_id
  )
  RETURNING * INTO saved;

  INSERT INTO public.website_order_items (
    order_id, variant_id, quantity, unit_price, line_total
  )
  SELECT
    saved.id, i.variant_id, i.quantity, i.unit_price, i.line_total
  FROM jsonb_populate_recordset(
    NULL::public.website_order_items,
    p_prepared->'items'
  ) AS i;

  INSERT INTO public.website_order_deliveries (
    order_id, provider, delivery_type, delivery_point_id,
    delivery_point_name, delivery_point_address,
    estimated_delivery_days, delivery_cost, insurance_cost,
    customer_delivery_price, cutoff_at,
    external_order_number, external_posting_number, status, checkout_parcel_snapshot, quote_snapshot
  )
  VALUES (
    saved.id, d.provider, d.delivery_type, d.delivery_point_id,
    d.delivery_point_name, d.delivery_point_address,
    d.estimated_delivery_days, d.delivery_cost, d.insurance_cost,
    d.customer_delivery_price, d.cutoff_at,
    NULL, NULL, 'calculated', p_snapshots->'checkout_parcel_snapshot', p_snapshots->'quote_snapshot'
  );

  result := jsonb_build_object(
    'success', true,
    'order', jsonb_build_object(
      'id', saved.id,
      'orderNumber', saved.order_number,
      'pricingMode', saved.pricing_mode,
      'subtotal', saved.subtotal,
      'deliveryPrice', saved.delivery_price,
      'total', saved.total,
      'status', saved.status
    )
  );

  UPDATE public.website_order_requests
  SET state = 'completed',
      order_id = saved.id,
      response_body = result,
      completed_at = now()
  WHERE idempotency_key = p_key;

  RETURN jsonb_build_object(
    'outcome', 'created',
    'response', result
  );
  -- Do not catch persistence errors: all order writes and completion must roll
  -- back together. A reservation from an earlier committed RPC remains usable.
  -- Identity sequences may have gaps after rollback; that is expected.
  -- A lost/timeout response does NOT prove rollback: resolve using the same key.
END;
$$;

REVOKE ALL ON FUNCTION public.persist_website_order_v3(uuid,text,jsonb,jsonb,uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.persist_website_order_v3(uuid,text,jsonb,jsonb,uuid) TO service_role;

-- Existing v1 and v2 callers always represent guest checkout.
CREATE OR REPLACE FUNCTION public.persist_website_order_v2(p_key uuid, p_hash text, p_prepared jsonb, p_snapshots jsonb)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT public.persist_website_order_v3(p_key, p_hash, p_prepared, p_snapshots, NULL);
$$;

COMMIT;
