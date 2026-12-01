BEGIN;

ALTER TABLE public.website_delivery_jobs
  ADD COLUMN shipment_mode text NOT NULL DEFAULT 'pilot'
    CHECK (shipment_mode IN ('pilot', 'snapshot'));

-- A malformed business snapshot is ineligible. Unexpected database failures
-- still propagate so settlement and registration cannot commit separately.
CREATE FUNCTION public.website_delivery_snapshot_matches_v1(p_order_id bigint)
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
  IF NOT FOUND OR o.status IS DISTINCT FROM 'paid'
     OR o.payment_state IS DISTINCT FROM 'confirmed'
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

CREATE FUNCTION public.website_delivery_auto_eligible_v2(
  p_order_id bigint, p_start_at timestamptz, p_approved_profiles jsonb
)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  parcel jsonb;
  profile jsonb;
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

  IF parcel->'version' = '3'::jsonb THEN RETURN true; END IF;
  IF jsonb_typeof(p_approved_profiles) IS DISTINCT FROM 'array' THEN RETURN false; END IF;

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

CREATE OR REPLACE FUNCTION public.website_delivery_auto_eligible_v1(p_order_id bigint, p_start_at timestamptz)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $$
  SELECT p_order_id NOT IN (12, 15)
    AND p_start_at IS NOT NULL AND pg_catalog.isfinite(p_start_at)
    AND EXISTS (
      SELECT 1 FROM public.website_orders AS o
      JOIN public.website_order_deliveries AS d ON d.order_id = o.id
      WHERE o.id = p_order_id AND o.status = 'paid' AND o.payment_state = 'confirmed'
        AND o.created_at >= p_start_at
        AND d.checkout_parcel_snapshot IS NULL AND d.quote_snapshot IS NULL
        AND d.provider = 'ozon' AND d.delivery_type = 'pvz' AND d.status = 'calculated'
    )
    AND (
      SELECT count(*) = 1 AND bool_and(coalesce(i.variant_id::text = '422' AND i.quantity = 1, false))
      FROM public.website_order_items AS i WHERE i.order_id = p_order_id
    );
$$;

-- Record a durable review row on a fresh snapshot payment even when snapshot
-- automation is disabled. The v2 settlement promotes it in the same transaction
-- only when the delivered snapshot is eligible. Historical paid rows are untouched.
CREATE FUNCTION public.record_website_snapshot_payment_review_v1()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
BEGIN
  IF OLD.status = 'new' AND OLD.payment_state = 'ready'
     AND NEW.status = 'paid' AND NEW.payment_state = 'confirmed'
     AND NEW.id NOT IN (12, 15) THEN
    INSERT INTO public.website_delivery_jobs (order_id, shipment_mode, state, failure_reason)
    SELECT NEW.id, 'snapshot', 'blocked',
           CASE WHEN d.cutoff_at::timestamptz <= clock_timestamp()
             THEN 'CUTOFF_EXPIRED' ELSE 'SNAPSHOT_PAYMENT_REVIEW' END
    FROM public.website_order_deliveries d
    WHERE d.order_id = NEW.id
      AND (d.checkout_parcel_snapshot IS NOT NULL OR d.quote_snapshot IS NOT NULL)
    ON CONFLICT (order_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.record_website_snapshot_payment_review_v1()
  FROM PUBLIC, anon, authenticated;

CREATE TRIGGER record_website_snapshot_payment_review_v1
  AFTER UPDATE OF payment_state ON public.website_orders
  FOR EACH ROW EXECUTE FUNCTION public.record_website_snapshot_payment_review_v1();

CREATE FUNCTION public.confirm_website_order_payment_and_queue_delivery_v2(
  p_order_id bigint, p_ozon_payment_id text, p_order_number text,
  p_amount_kopecks bigint, p_pilot_start_at timestamptz,
  p_snapshot_start_at timestamptz, p_approved_profiles jsonb
)
RETURNS TABLE (
  id bigint, order_number text, total numeric, status text,
  payment_state text, ozon_payment_id text
)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  confirmed record;
BEGIN
  SELECT * INTO confirmed FROM public.confirm_website_order_payment_v1(
    p_order_id, p_ozon_payment_id, p_order_number, p_amount_kopecks
  );
  IF NOT FOUND THEN RETURN; END IF;

  IF public.website_delivery_auto_eligible_v2(p_order_id, p_snapshot_start_at, p_approved_profiles) THEN
    INSERT INTO public.website_delivery_jobs AS j (order_id, shipment_mode) VALUES (p_order_id, 'snapshot')
      ON CONFLICT (order_id) DO UPDATE SET state = 'pending', failure_reason = NULL, updated_at = now()
      WHERE j.shipment_mode = 'snapshot' AND j.state = 'blocked'
        AND j.failure_reason = 'SNAPSHOT_PAYMENT_REVIEW' AND j.attempts = 0 AND j.shipment_key IS NULL;
  ELSIF public.website_delivery_auto_eligible_v1(p_order_id, p_pilot_start_at) AND EXISTS (
    SELECT 1 FROM public.website_order_deliveries AS d WHERE d.order_id = p_order_id
      AND d.creation_state IS NULL AND d.external_order_number IS NULL AND d.external_posting_number IS NULL
  ) THEN
    INSERT INTO public.website_delivery_jobs (order_id) VALUES (p_order_id)
      ON CONFLICT (order_id) DO NOTHING;
  END IF;

  RETURN QUERY SELECT confirmed.id, confirmed.order_number, confirmed.total, confirmed.status,
                      confirmed.payment_state, confirmed.ozon_payment_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.finish_website_delivery_job_v1(
  p_order_id bigint, p_lease_token uuid, p_reason text
)
RETURNS text
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' SET lock_timeout = '2s'
AS $$
DECLARE
  job public.website_delivery_jobs%ROWTYPE;
  delivery public.website_order_deliveries%ROWTYPE;
  final_state text := 'failed';
  reason text := p_reason;
BEGIN
  SELECT j.* INTO job FROM public.website_delivery_jobs AS j
    WHERE j.order_id = p_order_id AND j.order_id NOT IN (12, 15)
      AND j.state = 'processing' AND j.lease_token = p_lease_token
    FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT d.* INTO delivery FROM public.website_order_deliveries AS d
    WHERE d.order_id = p_order_id FOR UPDATE;

  IF delivery.creation_state = 'created'
    AND nullif(btrim(delivery.external_order_number), '') IS NOT NULL
    AND nullif(btrim(delivery.external_posting_number), '') IS NOT NULL THEN
    final_state := 'completed';
    reason := NULL;
  ELSIF delivery.creation_state = 'creating' AND job.shipment_key = delivery.creation_key
    AND job.shipment_claimed_at = delivery.creation_updated_at THEN
    UPDATE public.website_order_deliveries
      SET creation_state = 'unknown', creation_error = 'CREATE_OUTCOME_UNKNOWN', creation_updated_at = now()
      WHERE order_id = p_order_id;
    final_state := 'blocked';
    reason := 'CREATE_OUTCOME_UNKNOWN';
  ELSIF delivery.creation_state = 'unknown' THEN
    final_state := 'blocked';
    reason := 'CREATE_OUTCOME_UNKNOWN';
  ELSIF delivery.creation_state = 'creating' THEN
    final_state := 'blocked';
    reason := 'EXISTING_SHIPMENT_CLAIM';
  ELSIF job.shipment_mode = 'snapshot' AND
    (reason = 'MERCHANT_QUOTE_CHANGED' OR delivery.creation_error = 'MERCHANT_QUOTE_CHANGED') THEN
    final_state := 'blocked';
    reason := 'MERCHANT_QUOTE_CHANGED';
  ELSIF reason IN ('FULFILLMENT_BLOCKED', 'SHIPMENT_CONFLICT', 'ORDER_NOT_FOUND', 'CUTOFF_EXPIRED') THEN
    final_state := 'blocked';
  ELSE
    reason := CASE WHEN reason IN ('CHECKOUT_FAILED', 'CREATE_NOT_SENT', 'DELIVERY_UNAVAILABLE',
      'LEASE_EXHAUSTED') THEN reason ELSE 'SHIPMENT_NOT_RECORDED' END;
  END IF;

  UPDATE public.website_delivery_jobs
    SET state = final_state, failure_reason = reason, updated_at = now(), lease_token = NULL, lease_until = NULL
    WHERE order_id = p_order_id;
  RETURN final_state;
END;
$$;

CREATE FUNCTION public.claim_website_delivery_job_v2(
  p_lease_token uuid, p_pilot_start_at timestamptz, p_snapshot_start_at timestamptz
)
RETURNS TABLE (order_id text, lease_until timestamptz, shipment_mode text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' SET lock_timeout = '2s'
AS $$
DECLARE
  job public.website_delivery_jobs%ROWTYPE;
BEGIN
  IF p_lease_token IS NULL THEN RETURN; END IF;

  SELECT j.* INTO job FROM public.website_delivery_jobs AS j
    JOIN public.website_orders AS o ON o.id = j.order_id
    WHERE j.order_id NOT IN (12, 15)
      AND ((j.shipment_mode = 'pilot' AND isfinite(p_pilot_start_at) AND o.created_at >= p_pilot_start_at)
        OR (j.shipment_mode = 'snapshot' AND isfinite(p_snapshot_start_at) AND o.created_at >= p_snapshot_start_at))
      AND (j.state = 'pending' OR (j.state = 'processing' AND j.lease_until <= clock_timestamp()))
    ORDER BY j.enqueued_at, j.order_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;

  IF job.state = 'processing' AND (job.shipment_key IS NOT NULL OR job.attempts >= 3) THEN
    PERFORM public.finish_website_delivery_job_v1(job.order_id, job.lease_token, 'LEASE_EXHAUSTED');
    RETURN;
  END IF;

  RETURN QUERY UPDATE public.website_delivery_jobs AS j
    SET state = 'processing', lease_token = p_lease_token, lease_until = clock_timestamp() + interval '2 minutes',
        updated_at = now(), attempts = j.attempts + 1
    WHERE j.order_id = job.order_id
    RETURNING j.order_id::text, j.lease_until, j.shipment_mode;
END;
$$;

-- Older workers keep polling pilot rows through the original RPC signature.
CREATE OR REPLACE FUNCTION public.claim_website_delivery_job_v1(p_lease_token uuid, p_start_at timestamptz)
RETURNS TABLE (order_id text, lease_until timestamptz)
LANGUAGE sql SECURITY INVOKER SET search_path = '' SET lock_timeout = '2s'
AS $$
  SELECT c.order_id, c.lease_until
  FROM public.claim_website_delivery_job_v2(p_lease_token, p_start_at, NULL) AS c;
$$;

-- Reject snapshot rows in the original claim, including old manual callers.
CREATE OR REPLACE FUNCTION public.claim_website_delivery_creation_v1(
  p_order_id bigint, p_key uuid, p_body text, p_retry boolean
)
RETURNS TABLE (creation_key uuid, creation_body text, previous_state text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  delivery public.website_order_deliveries%ROWTYPE;
  website_order public.website_orders%ROWTYPE;
  request jsonb;
  posting jsonb;
  parcel_snapshot jsonb;
BEGIN
  SELECT o.* INTO website_order FROM public.website_orders AS o
    WHERE o.id = p_order_id AND o.status = 'paid' AND o.payment_state = 'confirmed'
    FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT d.* INTO delivery FROM public.website_order_deliveries AS d
    WHERE d.order_id = p_order_id AND d.provider = 'ozon' AND d.delivery_type = 'pvz'
      AND d.status = 'calculated'
      AND d.checkout_parcel_snapshot IS NULL AND d.quote_snapshot IS NULL
      AND d.external_order_number IS NULL AND d.external_posting_number IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  IF p_retry THEN
    IF delivery.creation_state IS NULL OR delivery.creation_state NOT IN ('unknown', 'retryable')
      OR delivery.creation_key IS DISTINCT FROM p_key
      OR delivery.creation_body IS DISTINCT FROM p_body
    THEN RETURN; END IF;
    parcel_snapshot := delivery.parcel;
  ELSIF delivery.creation_state IS NOT NULL OR p_key IS NULL OR p_body IS NULL THEN
    RETURN;
  ELSE
    -- Reject a stale request if shipping inputs changed between validation and claim.
    request := p_body::jsonb;
    posting := request #> '{postings,0}';
    IF jsonb_typeof(posting->'dimensions') IS DISTINCT FROM 'object'
      OR jsonb_typeof(posting->'description') IS DISTINCT FROM 'string'
      OR btrim(posting->>'description') = ''
    THEN RETURN; END IF;
    parcel_snapshot := (posting->'dimensions')
      || jsonb_build_object('description', posting->>'description');
    IF request->>'order_external_id' IS DISTINCT FROM website_order.order_number
      OR request #>> '{recipient,full_name}' IS DISTINCT FROM btrim(website_order.customer_name)
      OR request #>> '{recipient,phone_number}' IS DISTINCT FROM
        '+' || regexp_replace(website_order.phone, '[^0-9]', '', 'g')
      OR request #>> '{delivery,delivery_point,delivery_point_id}' IS DISTINCT FROM delivery.delivery_point_id::text
      OR (posting #>> '{declared_value,amount}')::numeric IS DISTINCT FROM website_order.subtotal
      OR (posting->>'cutoff_at')::timestamptz IS DISTINCT FROM delivery.cutoff_at::timestamptz
      OR (delivery.parcel IS NOT NULL AND delivery.parcel IS DISTINCT FROM parcel_snapshot)
    THEN RETURN; END IF;
  END IF;

  RETURN QUERY
    UPDATE public.website_order_deliveries AS d
    SET parcel = parcel_snapshot, creation_key = p_key, creation_body = p_body, creation_state = 'creating',
        creation_updated_at = now(), creation_error = NULL
    WHERE d.order_id = p_order_id
    RETURNING d.creation_key, d.creation_body, delivery.creation_state;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_website_delivery_creation_v2(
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
  shipment_parcel jsonb;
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
  IF NOT public.website_delivery_snapshot_matches_v1(p_order_id)
     OR NOT coalesce((quote->>'cutoffAt')::timestamptz > clock_timestamp(), false)
  THEN RETURN; END IF;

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

  IF p_retry THEN
    IF delivery.creation_state IS NULL OR delivery.creation_state NOT IN ('unknown', 'retryable')
       OR delivery.creation_key IS DISTINCT FROM p_key
       OR delivery.creation_body IS DISTINCT FROM p_body THEN RETURN; END IF;
    shipment_parcel := delivery.parcel;
  ELSE
    IF delivery.creation_state IS NOT NULL OR delivery.creation_key IS NOT NULL
       OR delivery.creation_body IS NOT NULL THEN RETURN; END IF;
    shipment_parcel := (checkout_parcel->'dimensions') || jsonb_build_object('description', 'Perfume');
    IF delivery.parcel IS NOT NULL AND delivery.parcel IS DISTINCT FROM shipment_parcel THEN RETURN; END IF;
  END IF;

  RETURN QUERY UPDATE public.website_order_deliveries AS d
    SET parcel = shipment_parcel, creation_key = p_key, creation_body = p_body, creation_state = 'creating',
        creation_updated_at = now(), creation_error = NULL
    WHERE d.order_id = p_order_id
    RETURNING d.creation_key, d.creation_body, delivery.creation_state;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_website_delivery_for_job_v1(
  p_order_id bigint, p_lease_token uuid, p_start_at timestamptz, p_key uuid, p_body text
)
RETURNS TABLE (creation_key uuid, creation_body text, previous_state text, claimed_at timestamptz)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' SET lock_timeout = '2s'
AS $$
DECLARE
  shipment record;
BEGIN
  PERFORM 1 FROM public.website_delivery_jobs AS j
    WHERE j.order_id = p_order_id AND j.state = 'processing' AND j.lease_token = p_lease_token
      AND j.shipment_mode = 'pilot' AND j.lease_until > clock_timestamp() AND j.shipment_key IS NULL
    FOR UPDATE;
  IF NOT FOUND OR NOT public.website_delivery_auto_eligible_v1(p_order_id, p_start_at) THEN RETURN; END IF;

  SELECT * INTO shipment FROM public.claim_website_delivery_creation_v1(p_order_id, p_key, p_body, false);
  IF NOT FOUND THEN RETURN; END IF;

  UPDATE public.website_delivery_jobs SET shipment_key = p_key, shipment_claimed_at = now(),
    updated_at = now() WHERE order_id = p_order_id;
  RETURN QUERY SELECT shipment.creation_key, shipment.creation_body, shipment.previous_state, now();
END;
$$;

CREATE FUNCTION public.claim_website_delivery_for_job_v2(
  p_order_id bigint, p_lease_token uuid, p_start_at timestamptz, p_key uuid, p_body text, p_approved_profiles jsonb
)
RETURNS TABLE (creation_key uuid, creation_body text, previous_state text, claimed_at timestamptz)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' SET lock_timeout = '2s'
AS $$
DECLARE
  shipment record;
BEGIN
  PERFORM 1 FROM public.website_delivery_jobs AS j
    WHERE j.order_id = p_order_id AND j.state = 'processing' AND j.lease_token = p_lease_token
      AND j.shipment_mode = 'snapshot' AND j.lease_until > clock_timestamp() AND j.shipment_key IS NULL
    FOR UPDATE;
  IF NOT FOUND OR NOT public.website_delivery_auto_eligible_v2(p_order_id, p_start_at, p_approved_profiles) THEN RETURN; END IF;

  SELECT * INTO shipment FROM public.claim_website_delivery_creation_v2(p_order_id, p_key, p_body, false);
  IF NOT FOUND THEN RETURN; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.website_delivery_jobs AS j
    WHERE j.order_id = p_order_id AND j.lease_until > clock_timestamp()
  ) THEN
    RAISE SQLSTATE '55P03' USING MESSAGE = 'Snapshot delivery lease expired during claim';
  END IF;

  UPDATE public.website_delivery_jobs SET shipment_key = p_key, shipment_claimed_at = now(),
    updated_at = now() WHERE order_id = p_order_id;
  RETURN QUERY SELECT shipment.creation_key, shipment.creation_body, shipment.previous_state, now();
END;
$$;

REVOKE ALL ON FUNCTION
  public.website_delivery_snapshot_matches_v1(bigint),
  public.website_delivery_auto_eligible_v2(bigint, timestamptz, jsonb),
  public.confirm_website_order_payment_and_queue_delivery_v2(bigint, text, text, bigint, timestamptz, timestamptz, jsonb),
  public.claim_website_delivery_job_v2(uuid, timestamptz, timestamptz),
  public.claim_website_delivery_creation_v1(bigint, uuid, text, boolean),
  public.claim_website_delivery_for_job_v2(bigint, uuid, timestamptz, uuid, text, jsonb)
FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION
  public.website_delivery_snapshot_matches_v1(bigint),
  public.website_delivery_auto_eligible_v2(bigint, timestamptz, jsonb),
  public.confirm_website_order_payment_and_queue_delivery_v2(bigint, text, text, bigint, timestamptz, timestamptz, jsonb),
  public.claim_website_delivery_job_v2(uuid, timestamptz, timestamptz),
  public.claim_website_delivery_creation_v1(bigint, uuid, text, boolean),
  public.claim_website_delivery_for_job_v2(bigint, uuid, timestamptz, uuid, text, jsonb)
TO service_role;

COMMIT;
