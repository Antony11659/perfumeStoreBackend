-- Manual emergency reversal ONLY before the first v2 write. Freeze and drain
-- all session writers first. Check preflight checksums and the release runbook.
-- Assumes the verified December 10 service_role grants. Never run as a migration.
BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(7631, 1);
LOCK TABLE public.ozon_session, public.production_sessions IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.production_sessions WHERE NOT legacy_daily OR closed_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.production_sessions GROUP BY source, session_date HAVING count(*) > 1)
  THEN
    RAISE EXCEPTION 'Cannot reverse after a new cycle or lifecycle change; keep v2 and recover forward';
  END IF;
  IF EXISTS (SELECT 1 FROM public.production_sessions) OR EXISTS (SELECT 1 FROM public.ozon_session) THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.production_sessions p JOIN public.ozon_session o
        ON o.id = 1 AND o.updated_at = p.updated_at AND o.shops::jsonb = p.raw_shops
      WHERE p.source = 'ozon_fbs' AND p.status = 'active'
    ) THEN
      RAISE EXCEPTION 'Active session and singleton must agree before reversal';
    END IF;
  END IF;
END $$;

DROP FUNCTION public.save_ozon_production_session_v2(uuid,date,uuid,jsonb,jsonb);
DROP FUNCTION public.ozon_production_daily_stats(date);
DROP INDEX public.production_sessions_one_active;
DROP INDEX public.production_sessions_by_day;
ALTER TABLE public.production_sessions
  DROP CONSTRAINT production_sessions_lifecycle,
  DROP CONSTRAINT production_sessions_write_key,
  DROP COLUMN status, DROP COLUMN closed_at, DROP COLUMN legacy_daily,
  ADD CONSTRAINT production_sessions_source_session_date_key UNIQUE (source, session_date);

GRANT UPDATE (updated_at, snapshot_version, last_write_id, raw_shops,
  perfume_by_sku, total_orders, total_product_units)
  ON public.production_sessions TO service_role;
ALTER FUNCTION public.save_ozon_production_session_v1_disabled(uuid,date,uuid,jsonb,jsonb)
  RENAME TO save_ozon_production_session_v1;
GRANT EXECUTE ON FUNCTION public.save_ozon_production_session_v1(uuid,date,uuid,jsonb,jsonb)
  TO service_role;
COMMIT;
