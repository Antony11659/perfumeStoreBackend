BEGIN;

ALTER TABLE public.website_order_deliveries
  ADD COLUMN checkout_parcel_snapshot jsonb,
  ADD COLUMN quote_snapshot jsonb;

-- Version 3 checks the persisted measurements against the operational rules.
-- Existing version 2 documents keep their original measurements.
CREATE FUNCTION public.website_checkout_parcel_v3_valid_v1(p_parcel jsonb)
RETURNS boolean
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = ''
AS $$
  WITH basket AS (
    SELECT sum((item->>'volumeMl')::bigint * (item->>'quantity')::bigint) AS volume,
           min((item->>'volumeMl')::integer) AS smallest
    FROM jsonb_array_elements(p_parcel->'items') AS entries(item)
  ), packages(max_volume_ml, length_mm, width_mm, height_mm) AS (
    VALUES (90, 100, 50, 20), (400, 200, 60, 80), (1350, 400, 100, 120)
  )
  SELECT coalesce((
    SELECT p_parcel->'dimensions' = jsonb_build_object(
      'length_mm', p.length_mm, 'width_mm', p.width_mm, 'height_mm', p.height_mm,
      'weight_g', 60 + b.volume - b.smallest)
    FROM basket b JOIN packages p ON b.volume BETWEEN 1 AND p.max_volume_ml
    ORDER BY p.max_volume_ml LIMIT 1
  ), false);
$$;

REVOKE ALL ON FUNCTION public.website_checkout_parcel_v3_valid_v1(jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.website_checkout_parcel_v3_valid_v1(jsonb) TO service_role;

CREATE FUNCTION public.check_website_delivery_snapshots_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  parcel jsonb;
  quote jsonb;
  web_order public.website_orders%ROWTYPE;
  quoted_at timestamptz;
  cutoff_at timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.checkout_parcel_snapshot IS NOT NULL THEN
      RAISE SQLSTATE '22023' USING MESSAGE = 'Website delivery snapshots are immutable';
    END IF;
    RETURN OLD;
  END IF;

  parcel := NEW.checkout_parcel_snapshot;
  quote := NEW.quote_snapshot;

  IF TG_OP = 'UPDATE' THEN
    IF parcel IS DISTINCT FROM OLD.checkout_parcel_snapshot OR quote IS DISTINCT FROM OLD.quote_snapshot
       OR (parcel IS NOT NULL AND NEW.order_id IS DISTINCT FROM OLD.order_id) THEN
      RAISE SQLSTATE '22023' USING MESSAGE = 'Website delivery snapshots are immutable';
    END IF;
    RETURN NEW;
  END IF;

  IF parcel IS NULL AND quote IS NULL THEN RETURN NEW; END IF;

  IF jsonb_typeof(parcel) IS DISTINCT FROM 'object'
     OR NOT coalesce(parcel->'version' IN ('2'::jsonb, '3'::jsonb), false)
     OR jsonb_typeof(parcel->'items') IS DISTINCT FROM 'array'
     OR jsonb_typeof(parcel->'dimensions') IS DISTINCT FROM 'object'
     OR jsonb_typeof(quote) IS DISTINCT FROM 'object'
     OR (quote->'version') IS DISTINCT FROM '1'::jsonb THEN
    RAISE SQLSTATE '22023' USING MESSAGE = 'Invalid website delivery snapshot format';
  END IF;

  IF jsonb_array_length(parcel->'items') NOT BETWEEN 1 AND 1000 OR EXISTS (
    SELECT 1
    FROM jsonb_array_elements(parcel->'items') AS item(value)
    WHERE jsonb_typeof(value->'variantId') IS DISTINCT FROM 'number'
       OR (value->>'variantId') !~ '^[1-9][0-9]{0,15}$'
       OR jsonb_typeof(value->'quantity') IS DISTINCT FROM 'number'
       OR (value->>'quantity') !~ '^[1-9][0-9]{0,3}$'
       OR (value->'volumeMl') IS NULL
       OR (value->'volumeMl') NOT IN ('3'::jsonb, '10'::jsonb, '20'::jsonb, '30'::jsonb, '50'::jsonb)
  ) OR EXISTS (
    SELECT 1 FROM unnest(ARRAY['length_mm', 'width_mm', 'height_mm', 'weight_g']) AS fields(field)
    WHERE jsonb_typeof(parcel->'dimensions'->field) IS DISTINCT FROM 'number'
       OR (parcel->'dimensions'->>field) !~ '^[1-9][0-9]{0,8}$'
  ) THEN
    RAISE SQLSTATE '22023' USING MESSAGE = 'Invalid website parcel snapshot';
  END IF;

  IF (SELECT sum((value->>'quantity')::integer)
      FROM jsonb_array_elements(parcel->'items') AS item(value)) > 1000 THEN
    RAISE SQLSTATE '22023' USING MESSAGE = 'Invalid website parcel snapshot quantity';
  END IF;

  IF parcel->'version' = '3'::jsonb AND NOT public.website_checkout_parcel_v3_valid_v1(parcel) THEN
    RAISE SQLSTATE '22023' USING MESSAGE = 'Invalid version 3 website parcel measurements';
  END IF;

  -- Compare the allocation to actual persisted lines, allowing duplicate order
  -- lines while requiring one aggregated allocation per variant.
  IF EXISTS (
    WITH allocation AS (
      SELECT (value->>'variantId')::bigint AS variant_id,
             sum((value->>'quantity')::integer) AS quantity, count(*) AS entries
      FROM jsonb_array_elements(parcel->'items') AS item(value)
      GROUP BY 1
    ), order_items AS (
      SELECT i.variant_id, sum(i.quantity) AS quantity
      FROM public.website_order_items AS i WHERE i.order_id = NEW.order_id GROUP BY 1
    )
    SELECT 1 FROM allocation AS a FULL JOIN order_items AS i USING (variant_id)
    WHERE a.quantity IS DISTINCT FROM i.quantity OR a.entries IS DISTINCT FROM 1
  ) THEN
    RAISE SQLSTATE '22023' USING MESSAGE = 'Website parcel allocation does not match order items';
  END IF;

  IF quote->>'currencyCode' IS DISTINCT FROM 'RUB'
     OR coalesce(quote->>'shipmentMethodId', '') !~ '^[1-9][0-9]{0,15}$'
     OR coalesce(quote->>'pickupPointId', '') !~ '^[1-9][0-9]{0,15}$'
     OR quote->>'pickupPointId' IS DISTINCT FROM NEW.delivery_point_id::text
     OR NEW.provider IS DISTINCT FROM 'ozon' OR NEW.delivery_type IS DISTINCT FROM 'pvz'
     OR jsonb_typeof(quote->'estimatedDeliveryDays') IS DISTINCT FROM 'number'
     OR quote->>'estimatedDeliveryDays' IS DISTINCT FROM NEW.estimated_delivery_days::text
     OR NEW.estimated_delivery_days < 0
     OR EXISTS (
       SELECT 1 FROM unnest(ARRAY['declaredValue', 'deliveryCost', 'insuranceCost', 'customerDeliveryPrice']) AS fields(field)
       WHERE jsonb_typeof(quote->field) IS DISTINCT FROM 'string'
          OR (quote->>field) !~ '^[0-9]+[.][0-9]{2}$'
     )
     OR jsonb_typeof(quote->'quotedAt') IS DISTINCT FROM 'string'
     OR jsonb_typeof(quote->'cutoffAt') IS DISTINCT FROM 'string'
     OR (quote->>'quotedAt') !~ 'T.*(Z|[+-][0-9]{2}:[0-9]{2})$'
     OR (quote->>'cutoffAt') !~ 'T.*(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
    RAISE SQLSTATE '22023' USING MESSAGE = 'Invalid website delivery quote snapshot';
  END IF;

  quoted_at := (quote->>'quotedAt')::timestamptz;
  cutoff_at := (quote->>'cutoffAt')::timestamptz;
  SELECT * INTO STRICT web_order FROM public.website_orders WHERE id = NEW.order_id;
  IF NOT isfinite(quoted_at) OR NOT isfinite(cutoff_at) OR cutoff_at <= quoted_at
     OR cutoff_at IS DISTINCT FROM NEW.cutoff_at::timestamptz
     OR (quote->>'declaredValue')::numeric IS DISTINCT FROM web_order.subtotal
     OR web_order.subtotal <= 0
     OR (quote->>'deliveryCost')::numeric IS DISTINCT FROM NEW.delivery_cost
     OR (quote->>'insuranceCost')::numeric IS DISTINCT FROM NEW.insurance_cost
     OR (quote->>'customerDeliveryPrice')::numeric IS DISTINCT FROM NEW.customer_delivery_price
     OR NEW.customer_delivery_price IS DISTINCT FROM web_order.delivery_price
     OR web_order.total IS DISTINCT FROM web_order.subtotal + web_order.delivery_price
     OR web_order.subtotal IS DISTINCT FROM (
       SELECT sum(i.line_total) FROM public.website_order_items AS i WHERE i.order_id = NEW.order_id
     )
     OR EXISTS (
       SELECT 1 FROM public.website_order_items AS i WHERE i.order_id = NEW.order_id
         AND (i.quantity IS NULL OR i.quantity <= 0 OR i.unit_price IS NULL OR i.unit_price < 0
           OR i.unit_price <> trunc(i.unit_price, 2)
           OR i.line_total IS DISTINCT FROM i.unit_price * i.quantity)
     ) THEN
    RAISE SQLSTATE '22023' USING MESSAGE = 'Website delivery quote does not match order pricing or delivery';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.check_website_delivery_snapshots_v1() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER check_website_delivery_snapshots_v1
  BEFORE INSERT OR UPDATE OF checkout_parcel_snapshot, quote_snapshot, order_id OR DELETE
  ON public.website_order_deliveries
  FOR EACH ROW EXECUTE FUNCTION public.check_website_delivery_snapshots_v1();

-- Both RPC versions share the same reservation, row lock, and stored response.
-- The snapshots argument is supplied only by the internal backend snapshot path.
CREATE FUNCTION public.persist_website_order_v2(
  p_key uuid,
  p_hash text,
  p_prepared jsonb,
  p_snapshots jsonb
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
      idempotency_key, request_hash
    )
    VALUES (p_key, p_hash)
    ON CONFLICT (idempotency_key) DO NOTHING;

    SELECT * INTO STRICT r
    FROM public.website_order_requests
    WHERE idempotency_key = p_key;
  END IF;

  IF r.request_hash <> p_hash THEN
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
  IF r.request_hash <> p_hash THEN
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
    p_prepared->'order'
  );
  d := jsonb_populate_record(
    NULL::public.website_order_deliveries,
    p_prepared->'delivery'
  );

  INSERT INTO public.website_orders (
    order_number, customer_name, phone, messenger, city,
    address, comment, promo_code, pricing_mode,
    subtotal, delivery_price, total, status
  )
  VALUES (
    o.order_number, o.customer_name, o.phone, o.messenger, o.city,
    o.address, o.comment, o.promo_code, o.pricing_mode,
    o.subtotal, o.delivery_price, o.total, 'new'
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

CREATE OR REPLACE FUNCTION public.persist_website_order_v1(
  p_key uuid,
  p_hash text,
  p_prepared jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
  SELECT public.persist_website_order_v2(p_key, p_hash, p_prepared, NULL);
$$;

REVOKE ALL ON FUNCTION public.persist_website_order_v2(uuid, text, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.persist_website_order_v2(uuid, text, jsonb, jsonb)
  TO service_role;

-- Explicit column grants also support deployments using column-level INSERT.
GRANT SELECT (checkout_parcel_snapshot, quote_snapshot), INSERT (checkout_parcel_snapshot, quote_snapshot)
  ON public.website_order_deliveries TO service_role;

COMMIT;
