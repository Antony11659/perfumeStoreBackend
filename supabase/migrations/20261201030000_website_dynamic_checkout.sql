BEGIN;

-- Reuse the same persisted snapshot and packing approval checks before
-- payment reservation and after independently verified payment settlement.
CREATE FUNCTION public.website_delivery_snapshot_matches_v2(p_order_id bigint, p_paid boolean)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  o public.website_orders%ROWTYPE;
  d public.website_order_deliveries%ROWTYPE;
  parcel jsonb;
  quote jsonb;
BEGIN
  SELECT * INTO o FROM public.website_orders WHERE id = p_order_id;
  SELECT * INTO d FROM public.website_order_deliveries WHERE order_id = p_order_id;
  IF NOT FOUND OR p_paid IS NULL
     OR (p_paid AND (o.status IS DISTINCT FROM 'paid' OR o.payment_state IS DISTINCT FROM 'confirmed'))
     OR (NOT p_paid AND (o.status IS DISTINCT FROM 'new' OR o.payment_state IS NOT NULL))
     OR d.provider IS DISTINCT FROM 'ozon' OR d.delivery_type IS DISTINCT FROM 'pvz'
     OR d.status IS DISTINCT FROM 'calculated' THEN RETURN false; END IF;

  parcel := d.checkout_parcel_snapshot;
  quote := d.quote_snapshot;
  IF jsonb_typeof(parcel) IS DISTINCT FROM 'object'
     OR NOT coalesce(parcel->'version' IN ('2'::jsonb, '3'::jsonb), false)
     OR jsonb_typeof(parcel->'items') IS DISTINCT FROM 'array'
     OR jsonb_typeof(parcel->'dimensions') IS DISTINCT FROM 'object'
     OR jsonb_typeof(quote) IS DISTINCT FROM 'object'
     OR quote->'version' IS DISTINCT FROM '1'::jsonb
     OR quote->>'currencyCode' IS DISTINCT FROM 'RUB'
     OR quote->>'shipmentMethodId' IS DISTINCT FROM '1020005033142790'
     OR coalesce(quote->>'pickupPointId', '') !~ '^[1-9][0-9]{0,15}$'
     OR quote->>'pickupPointId' IS DISTINCT FROM d.delivery_point_id::text
     OR (quote->>'pickupPointId')::numeric > 9007199254740991
     OR NOT coalesce(isfinite((quote->>'cutoffAt')::timestamptz), false)
     OR NOT coalesce(isfinite((quote->>'quotedAt')::timestamptz), false)
     OR NOT coalesce((quote->>'cutoffAt')::timestamptz > statement_timestamp(), false)
     OR (quote->>'cutoffAt')::timestamptz IS DISTINCT FROM d.cutoff_at::timestamptz
     OR NOT coalesce((quote->>'quotedAt')::timestamptz < (quote->>'cutoffAt')::timestamptz, false)
     OR NOT coalesce(o.subtotal > 0, false)
     OR (quote->>'declaredValue')::numeric IS DISTINCT FROM o.subtotal
     OR (quote->>'deliveryCost')::numeric IS DISTINCT FROM d.delivery_cost
     OR (quote->>'insuranceCost')::numeric IS DISTINCT FROM d.insurance_cost
     OR (quote->>'customerDeliveryPrice')::numeric IS DISTINCT FROM d.customer_delivery_price
     OR d.customer_delivery_price IS DISTINCT FROM o.delivery_price
     OR o.total IS DISTINCT FROM o.subtotal + o.delivery_price
     OR jsonb_typeof(quote->'estimatedDeliveryDays') IS DISTINCT FROM 'number'
     OR quote->>'estimatedDeliveryDays' IS DISTINCT FROM d.estimated_delivery_days::text
     OR d.estimated_delivery_days < 0
     OR EXISTS (
       SELECT 1 FROM unnest(ARRAY['declaredValue', 'deliveryCost', 'insuranceCost', 'customerDeliveryPrice']) AS fields(field)
       WHERE jsonb_typeof(quote->field) IS DISTINCT FROM 'string'
          OR (quote->>field) !~ '^[0-9]+[.][0-9]{2}$'
     ) THEN RETURN false; END IF;

  IF jsonb_array_length(parcel->'items') NOT BETWEEN 1 AND 1000 OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(parcel->'items') AS entries(item)
    WHERE jsonb_typeof(item->'variantId') IS DISTINCT FROM 'number'
       OR (item->>'variantId') !~ '^[1-9][0-9]{0,15}$'
       OR (item->>'variantId')::numeric > 9007199254740991
       OR jsonb_typeof(item->'quantity') IS DISTINCT FROM 'number'
       OR (item->>'quantity') !~ '^[1-9][0-9]{0,3}$'
       OR NOT coalesce(item->'volumeMl' IN ('3'::jsonb, '10'::jsonb, '20'::jsonb, '30'::jsonb, '50'::jsonb), false)
  ) OR EXISTS (
    SELECT 1 FROM unnest(ARRAY['length_mm', 'width_mm', 'height_mm', 'weight_g']) AS fields(field)
    WHERE jsonb_typeof(parcel->'dimensions'->field) IS DISTINCT FROM 'number'
       OR (parcel->'dimensions'->>field) !~ '^[1-9][0-9]{0,8}$'
  ) THEN RETURN false; END IF;

  IF parcel->'version' = '3'::jsonb AND NOT public.website_checkout_parcel_v3_valid_v1(parcel) THEN
    RETURN false;
  END IF;

  RETURN NOT EXISTS (
    WITH allocation AS (
      SELECT (item->>'variantId')::bigint AS variant_id,
             sum((item->>'quantity')::integer) AS quantity, count(*) AS entries
      FROM jsonb_array_elements(parcel->'items') AS entries(item) GROUP BY 1
    ), actual AS (
      SELECT i.variant_id, sum(i.quantity) AS quantity
      FROM public.website_order_items AS i WHERE i.order_id = p_order_id GROUP BY 1
    )
    SELECT 1 FROM allocation AS a FULL JOIN actual AS i USING (variant_id)
    WHERE a.quantity IS DISTINCT FROM i.quantity OR a.entries IS DISTINCT FROM 1
  ) AND NOT EXISTS (
    SELECT 1 FROM public.website_order_items AS i WHERE i.order_id = p_order_id
      AND (i.quantity IS NULL OR i.quantity <= 0 OR i.unit_price IS NULL OR i.unit_price < 0
        OR i.unit_price <> trunc(i.unit_price, 2)
        OR i.line_total IS DISTINCT FROM i.unit_price * i.quantity)
  ) AND o.subtotal IS NOT DISTINCT FROM (
    SELECT sum(i.line_total) FROM public.website_order_items AS i WHERE i.order_id = p_order_id
  );
EXCEPTION WHEN data_exception THEN
  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.website_delivery_snapshot_matches_v1(p_order_id bigint)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $$
  SELECT public.website_delivery_snapshot_matches_v2(p_order_id, true);
$$;

CREATE FUNCTION public.website_checkout_profile_approved_v1(parcel jsonb, p_approved_profiles jsonb)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  profile jsonb;
BEGIN
  IF parcel->'version' = '3'::jsonb THEN
    RETURN public.website_checkout_parcel_v3_valid_v1(parcel);
  END IF;

  IF jsonb_typeof(p_approved_profiles) IS DISTINCT FROM 'array'
     OR jsonb_typeof(parcel->'items') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  -- Approval is for the exact saved composition and measurements. Array
  -- equality matters because the five count positions represent distinct volumes.
  SELECT jsonb_build_object('counts', jsonb_build_array(
      coalesce(sum(quantity) FILTER (WHERE volume = 3), 0),
      coalesce(sum(quantity) FILTER (WHERE volume = 10), 0),
      coalesce(sum(quantity) FILTER (WHERE volume = 20), 0),
      coalesce(sum(quantity) FILTER (WHERE volume = 30), 0),
      coalesce(sum(quantity) FILTER (WHERE volume = 50), 0)
    ), 'dimensions', parcel->'dimensions') INTO profile
  FROM (
    SELECT (item->>'quantity')::integer AS quantity, (item->>'volumeMl')::integer AS volume
    FROM jsonb_array_elements(parcel->'items') AS entries(item)
  ) AS counts;
  RETURN EXISTS (SELECT 1 FROM jsonb_array_elements(p_approved_profiles) AS approved(value) WHERE value = profile);
END;
$$;

CREATE OR REPLACE FUNCTION public.website_delivery_auto_eligible_v2(
  p_order_id bigint, p_start_at timestamptz, p_approved_profiles jsonb
)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  parcel jsonb;
BEGIN
  IF p_order_id IS NULL OR p_order_id IN (12, 15) OR p_start_at IS NULL
     OR NOT isfinite(p_start_at)
     OR NOT public.website_delivery_snapshot_matches_v1(p_order_id) THEN RETURN false; END IF;

  SELECT d.checkout_parcel_snapshot INTO parcel
  FROM public.website_orders AS o JOIN public.website_order_deliveries AS d ON d.order_id = o.id
  WHERE o.id = p_order_id AND o.created_at >= p_start_at
    AND d.creation_state IS NULL AND d.creation_key IS NULL AND d.creation_body IS NULL
    AND d.external_order_number IS NULL AND d.external_posting_number IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;

  RETURN public.website_checkout_profile_approved_v1(parcel, p_approved_profiles);
END;
$$;

-- A legacy client can reserve payment for legacy orders. After this migration,
-- any snapshot order must use the gated v2 reservation, including after disable.
CREATE OR REPLACE FUNCTION public.reserve_website_order_payment_v1(p_order_id bigint)
RETURNS TABLE (id bigint, order_number text, total numeric, payment_state text)
LANGUAGE sql SECURITY INVOKER SET search_path = ''
AS $$
  UPDATE public.website_orders AS o SET payment_state = 'reserved'
  WHERE o.id = p_order_id AND o.status = 'new' AND o.payment_state IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.website_order_deliveries AS d WHERE d.order_id = o.id
        AND (d.checkout_parcel_snapshot IS NOT NULL OR d.quote_snapshot IS NOT NULL)
    )
  RETURNING o.id, o.order_number, o.total, o.payment_state;
$$;

CREATE FUNCTION public.reserve_website_order_payment_v2(
  p_order_id bigint, p_snapshot_start_at timestamptz, p_approved_profiles jsonb
)
RETURNS TABLE (id bigint, order_number text, total numeric, payment_state text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  d public.website_order_deliveries%ROWTYPE;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.website_order_deliveries AS delivery WHERE delivery.order_id = p_order_id
      AND (delivery.checkout_parcel_snapshot IS NOT NULL OR delivery.quote_snapshot IS NOT NULL)
  ) THEN
    RETURN QUERY SELECT r.id, r.order_number, r.total, r.payment_state
    FROM public.reserve_website_order_payment_v1(p_order_id) AS r;
    RETURN;
  END IF;

  IF p_order_id IN (12, 15) OR p_snapshot_start_at IS NULL OR NOT isfinite(p_snapshot_start_at) THEN RETURN; END IF;
  PERFORM 1 FROM public.website_orders AS o WHERE o.id = p_order_id
    AND o.status = 'new' AND o.payment_state IS NULL AND o.created_at >= p_snapshot_start_at FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT * INTO d FROM public.website_order_deliveries WHERE order_id = p_order_id FOR UPDATE;
  IF NOT FOUND OR d.creation_state IS NOT NULL OR d.creation_key IS NOT NULL OR d.creation_body IS NOT NULL
     OR d.external_order_number IS NOT NULL OR d.external_posting_number IS NOT NULL
     OR d.cutoff_at::timestamptz < clock_timestamp() + interval '60 minutes'
     OR NOT public.website_delivery_snapshot_matches_v2(p_order_id, false)
     OR NOT public.website_checkout_profile_approved_v1(d.checkout_parcel_snapshot, p_approved_profiles)
  THEN RETURN; END IF;

  RETURN QUERY UPDATE public.website_orders AS o SET payment_state = 'reserved'
    WHERE o.id = p_order_id AND o.status = 'new' AND o.payment_state IS NULL
    RETURNING o.id, o.order_number, o.total, o.payment_state;
END;
$$;

-- Read-only prerequisite probe. This RPC cannot be installed in the fixture
-- ahead of the snapshot schema. Check the stage-specific RPCs and grants too.
CREATE FUNCTION public.website_dynamic_checkout_ready_v1(p_snapshot_start_at timestamptz)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $$
  SELECT coalesce(isfinite(p_snapshot_start_at) AND p_snapshot_start_at <= statement_timestamp(), false)
    AND NOT EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        'public.persist_website_order_v2(uuid,text,jsonb,jsonb)',
        'public.reserve_website_order_payment_v2(bigint,timestamptz,jsonb)',
        'public.confirm_website_order_payment_and_queue_delivery_v2(bigint,text,text,bigint,timestamptz,timestamptz,jsonb)',
        'public.claim_website_delivery_job_v2(uuid,timestamptz,timestamptz)',
        'public.claim_website_delivery_for_job_v2(bigint,uuid,timestamptz,uuid,text,jsonb)'
      ]) AS signatures(signature)
      WHERE NOT coalesce(has_function_privilege(current_user, to_regprocedure(signature), 'EXECUTE'), false)
    );
$$;

REVOKE ALL ON FUNCTION
  public.website_delivery_snapshot_matches_v2(bigint, boolean),
  public.website_checkout_profile_approved_v1(jsonb, jsonb),
  public.reserve_website_order_payment_v2(bigint, timestamptz, jsonb),
  public.website_dynamic_checkout_ready_v1(timestamptz)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.website_delivery_snapshot_matches_v2(bigint, boolean),
  public.website_checkout_profile_approved_v1(jsonb, jsonb),
  public.reserve_website_order_payment_v2(bigint, timestamptz, jsonb),
  public.website_dynamic_checkout_ready_v1(timestamptz)
TO service_role;

COMMIT;
