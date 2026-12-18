-- Requires the December 10 production_sessions schema and ozon_session singleton.
-- Pause session creation during cutover. The old daily writer must not run again.
BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(7631, 1);
LOCK TABLE public.ozon_session, public.production_sessions IN ACCESS EXCLUSIVE MODE;

-- Preserve the installed definition and owner for a pre-first-write rollback.
ALTER FUNCTION public.save_ozon_production_session_v1(uuid,date,uuid,jsonb,jsonb)
  RENAME TO save_ozon_production_session_v1_disabled;
REVOKE ALL ON FUNCTION public.save_ozon_production_session_v1_disabled(uuid,date,uuid,jsonb,jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.production_sessions
  DROP CONSTRAINT production_sessions_source_session_date_key,
  ADD COLUMN status text NOT NULL DEFAULT 'closed',
  ADD COLUMN closed_at timestamptz,
  ADD COLUMN legacy_daily boolean NOT NULL DEFAULT true,
  ADD CONSTRAINT production_sessions_write_key UNIQUE (last_write_id);

-- Keep original IDs, creation/update times and payloads, including imported rows
-- with unknown creation times. Do not infer closing times for lost cycles.
DO $$
DECLARE
  latest public.production_sessions%ROWTYPE;
BEGIN
  SELECT * INTO latest FROM public.production_sessions
  WHERE source = 'ozon_fbs' ORDER BY updated_at DESC, session_date DESC LIMIT 1;

  IF FOUND THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.ozon_session
      WHERE id = 1 AND updated_at = latest.updated_at AND shops::jsonb = latest.raw_shops
    ) THEN
      RAISE EXCEPTION 'Latest daily snapshot and Ozon singleton disagree; reconcile before migration';
    END IF;
    UPDATE public.production_sessions SET status = 'active' WHERE id = latest.id;
  ELSIF EXISTS (SELECT 1 FROM public.ozon_session WHERE id = 1) THEN
    RAISE EXCEPTION 'Unrecorded Ozon singleton; reconcile before migration';
  END IF;
END $$;

ALTER TABLE public.production_sessions
  ALTER COLUMN legacy_daily SET DEFAULT false,
  ALTER COLUMN status DROP DEFAULT,
  ADD CONSTRAINT production_sessions_lifecycle CHECK (
    ((status = 'active' AND closed_at IS NULL)
      OR (status = 'closed' AND (closed_at IS NOT NULL OR legacy_daily)))
    AND (closed_at IS NULL OR closed_at >= updated_at)
    AND (legacy_daily OR (
      created_at IS NOT NULL AND created_at = updated_at
      AND session_date = (created_at AT TIME ZONE 'Europe/Moscow')::date
      AND last_write_id IS NOT NULL AND total_orders > 0 AND total_product_units > 0
    ))
  );

CREATE UNIQUE INDEX production_sessions_one_active
  ON public.production_sessions (source) WHERE status = 'active';
CREATE INDEX production_sessions_by_day
  ON public.production_sessions (source, session_date, updated_at DESC);

-- Keep RLS and the existing service_role SELECT/INSERT grants. Retire the v1
-- column grants: the only update needed now is closing a cycle.
REVOKE UPDATE (updated_at, snapshot_version, last_write_id, raw_shops,
  perfume_by_sku, total_orders, total_product_units)
  ON public.production_sessions FROM service_role;
GRANT UPDATE (status, closed_at) ON public.production_sessions TO service_role;

CREATE FUNCTION public.save_ozon_production_session_v2(
  p_write_id uuid, p_session_date date, p_expected_session_id uuid,
  p_raw_shops jsonb, p_perfume_by_sku jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' SET TimeZone = 'UTC'
AS $$
DECLARE
  current_session public.production_sessions%ROWTYPE;
  saved_at timestamptz;
  shop jsonb;
  posting jsonb;
  product jsonb;
  postings bigint := 0;
  units bigint := 0;
BEGIN
  IF p_write_id IS NULL OR p_session_date IS NULL THEN
    RAISE EXCEPTION 'Missing production write token or date' USING ERRCODE = '22023';
  END IF;

  -- Also serialize the first insert when there is no active row to lock.
  PERFORM pg_advisory_xact_lock(7631, 1);
  SELECT * INTO current_session FROM public.production_sessions
  WHERE source = 'ozon_fbs' AND status = 'active' FOR UPDATE;

  -- Replay only the identical, still-current snapshot, even across midnight.
  -- An old retry must never redirect employees to print a different cycle.
  IF current_session.last_write_id = p_write_id THEN
    IF current_session.session_date IS DISTINCT FROM p_session_date
       OR current_session.raw_shops IS DISTINCT FROM p_raw_shops
       OR current_session.perfume_by_sku IS DISTINCT FROM p_perfume_by_sku THEN
      RAISE EXCEPTION 'Production write token reused with different data' USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object('status', 'replayed', 'session', jsonb_build_object(
      'id', 1, 'updated_at', current_session.updated_at, 'shops', current_session.raw_shops));
  END IF;

  IF current_session.id IS DISTINCT FROM p_expected_session_id
     OR EXISTS (SELECT 1 FROM public.production_sessions WHERE last_write_id = p_write_id) THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;

  IF jsonb_typeof(p_raw_shops) IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_perfume_by_sku) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid production snapshot' USING ERRCODE = '22023';
  END IF;

  -- Four distinct required codes in four slots. Never reorder the raw array.
  IF jsonb_array_length(p_raw_shops) <> 4 OR NOT (p_raw_shops @>
      '[{"shop":"raspiv"},{"shop":"motive"},{"shop":"laDeParfum"},{"shop":"dubaiOil"}]'::jsonb) THEN
    RAISE EXCEPTION 'Invalid Ozon shop set' USING ERRCODE = '22023';
  END IF;

  FOR shop IN SELECT value FROM jsonb_array_elements(p_raw_shops) LOOP
    IF jsonb_typeof(shop->'shop') IS DISTINCT FROM 'string'
       OR btrim(shop->>'shop') = ''
       OR jsonb_typeof(shop->'orders') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Invalid shop' USING ERRCODE = '22023';
    END IF;
    FOR posting IN SELECT value FROM jsonb_array_elements(shop->'orders') LOOP
      IF jsonb_typeof(posting->'posting_number') IS DISTINCT FROM 'string'
         OR btrim(posting->>'posting_number') = ''
         OR jsonb_typeof(posting->'status') IS DISTINCT FROM 'string'
         OR jsonb_typeof(posting->'order_number') IS DISTINCT FROM 'string'
         OR coalesce(posting->>'order_id', '') !~ '^[0-9]+$'
         OR jsonb_typeof(posting->'products') IS DISTINCT FROM 'array'
         OR posting->'products' = '[]'::jsonb THEN
        RAISE EXCEPTION 'Invalid posting' USING ERRCODE = '22023';
      END IF;
      postings := postings + 1;
      FOR product IN SELECT value FROM jsonb_array_elements(posting->'products') LOOP
        IF coalesce(jsonb_typeof(product->'sku'), '') NOT IN ('string', 'number')
           OR btrim(product->>'sku') = ''
           OR coalesce(product->>'quantity', '') !~ '^[1-9][0-9]*$' THEN
          RAISE EXCEPTION 'Invalid product' USING ERRCODE = '22023';
        END IF;
        units := units + (product->>'quantity')::bigint;
      END LOOP;
    END LOOP;
  END LOOP;
  IF postings = 0 OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_raw_shops) s
    CROSS JOIN LATERAL jsonb_array_elements(s->'orders') o
    GROUP BY s->>'shop', o->>'posting_number' HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Empty snapshot or duplicate posting within shop' USING ERRCODE = '22023';
  END IF;

  saved_at := clock_timestamp();
  -- Keep the ordering used by daily statistics strict even on a clock rollback.
  IF saved_at <= current_session.updated_at THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;
  IF p_session_date <> (saved_at AT TIME ZONE 'Europe/Moscow')::date THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;

  UPDATE public.production_sessions SET status = 'closed', closed_at = saved_at
  WHERE id = current_session.id;
  INSERT INTO public.production_sessions (
    source, session_date, created_at, updated_at, status, last_write_id,
    raw_shops, perfume_by_sku, total_orders, total_product_units
  ) VALUES (
    'ozon_fbs', p_session_date, saved_at, saved_at, 'active', p_write_id,
    p_raw_shops, p_perfume_by_sku, postings, units
  );

  INSERT INTO public.ozon_session (id, updated_at, shops)
  VALUES (1, saved_at, p_raw_shops)
  ON CONFLICT (id) DO UPDATE SET updated_at = EXCLUDED.updated_at, shops = EXCLUDED.shops;

  RETURN jsonb_build_object('status', 'saved', 'session', jsonb_build_object(
    'id', 1, 'updated_at', saved_at, 'shops', p_raw_shops));
END;
$$;

-- Daily membership is independent of session status and physical delivery.
-- Compare SKU quantities too, so offsetting product changes are visible.
CREATE FUNCTION public.ozon_production_daily_stats(p_session_date date)
RETURNS TABLE (unique_orders bigint, unique_bottles bigint, inconsistent_postings jsonb)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $$
  WITH per_sku AS (
    SELECT ps.id, ps.updated_at, s->>'shop' AS shop, o->>'posting_number' AS posting,
           p->>'sku' AS sku, sum((p->>'quantity')::bigint) AS units
    FROM public.production_sessions ps
    CROSS JOIN LATERAL jsonb_array_elements(ps.raw_shops) s
    CROSS JOIN LATERAL jsonb_array_elements(s->'orders') o
    LEFT JOIN LATERAL jsonb_array_elements(o->'products') p ON true
    WHERE ps.source = 'ozon_fbs' AND ps.session_date = p_session_date
    GROUP BY ps.id, ps.updated_at, s->>'shop', o->>'posting_number', p->>'sku'
  ), occurrences AS (
    SELECT id, updated_at, shop, posting, sum(units) AS bottles,
           jsonb_object_agg(sku, units) FILTER (WHERE sku IS NOT NULL) AS quantities
    FROM per_sku GROUP BY id, updated_at, shop, posting
  ), daily AS (
    SELECT shop, posting, (array_agg(bottles ORDER BY updated_at DESC, id DESC))[1] AS latest,
           count(DISTINCT coalesce(quantities, '{}'::jsonb)) > 1 AS inconsistent
    FROM occurrences GROUP BY shop, posting
  )
  SELECT count(*), coalesce(sum(latest), 0)::bigint,
         coalesce(jsonb_agg(jsonb_build_object('shop', shop, 'posting_number', posting)
                  ORDER BY shop, posting) FILTER (WHERE inconsistent), '[]'::jsonb)
  FROM daily;
$$;

REVOKE ALL ON FUNCTION public.save_ozon_production_session_v2(uuid,date,uuid,jsonb,jsonb),
  public.ozon_production_daily_stats(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_ozon_production_session_v2(uuid,date,uuid,jsonb,jsonb),
  public.ozon_production_daily_stats(date) TO service_role;

-- A table-wide or inherited grant would defeat column-level restrictions.
DO $$
DECLARE
  role_name text;
  history regclass := 'public.production_sessions';
  retired regprocedure := 'public.save_ozon_production_session_v1_disabled(uuid,date,uuid,jsonb,jsonb)';
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF has_function_privilege(role_name, retired, 'EXECUTE') THEN
      RAISE EXCEPTION 'Legacy writer still executable by %', role_name;
    END IF;
    IF role_name <> 'service_role' AND (
        has_function_privilege(role_name, 'public.save_ozon_production_session_v2(uuid,date,uuid,jsonb,jsonb)', 'EXECUTE')
        OR has_function_privilege(role_name, 'public.ozon_production_daily_stats(date)', 'EXECUTE')
        OR has_any_column_privilege(role_name, history, 'SELECT,INSERT,UPDATE,REFERENCES')
        OR has_table_privilege(role_name, history, 'DELETE,TRUNCATE,TRIGGER')) THEN
      RAISE EXCEPTION 'Unexpected production session privileges for %', role_name;
    END IF;
  END LOOP;
  IF has_table_privilege('service_role', history, 'DELETE,TRUNCATE,UPDATE')
     OR EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = history AND attnum > 0
                AND NOT attisdropped AND attname NOT IN ('status','closed_at')
                AND has_column_privilege('service_role', history, attnum, 'UPDATE')) THEN
    RAISE EXCEPTION 'Unexpected service_role access to saved snapshots';
  END IF;
END $$;

COMMIT;
