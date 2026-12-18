-- Read-only. Run before cutover, after migration and after any recovery.
-- One result set. Save all rows locally for comparison. No raw order payloads.
WITH tables AS (
  SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public' AND c.relname IN ('production_sessions','ozon_session','shops')
), roles AS (
  SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role')
), functions AS (
  SELECT p.* FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname='public' AND (p.proname LIKE 'save_ozon_production_session%'
        OR p.proname='ozon_production_daily_stats')
), history AS (
  SELECT ps.*, to_jsonb(ps)->>'status' AS lifecycle, to_jsonb(ps)->>'legacy_daily' AS legacy,
         to_jsonb(ps)->>'closed_at' AS closure
  FROM public.production_sessions ps WHERE source='ozon_fbs'
), latest AS (
  SELECT * FROM history ORDER BY updated_at DESC, session_date DESC LIMIT 1
), postings AS (
  SELECT h.id, s->>'shop' AS shop, o->>'posting_number' AS number, o AS posting
  FROM history h CROSS JOIN LATERAL jsonb_array_elements(h.raw_shops) s
  CROSS JOIN LATERAL jsonb_array_elements(s->'orders') o
), totals AS (
  SELECT id, count(*) AS orders, count(*)-count(DISTINCT (shop,number)) AS duplicates,
         count(*) FILTER (WHERE nullif(btrim(number),'') IS NULL OR
           jsonb_typeof(posting->'products') IS DISTINCT FROM 'array' OR posting->'products'='[]'::jsonb) AS malformed
  FROM postings GROUP BY id
), products AS (
  SELECT id, sum(CASE WHEN p->>'quantity' ~ '^[1-9][0-9]*$' THEN (p->>'quantity')::numeric ELSE 0 END) AS bottles,
         count(*) FILTER (WHERE nullif(btrim(p->>'sku'),'') IS NULL OR
             coalesce(p->>'quantity','') !~ '^[1-9][0-9]*$') AS invalid
  FROM postings CROSS JOIN LATERAL jsonb_array_elements(posting->'products') p GROUP BY id
)
SELECT '01 table' AS section, t.relname::text AS item,
  jsonb_build_object('owner',pg_get_userbyid(t.relowner),'rls',t.relrowsecurity,'forced',t.relforcerowsecurity,
    'columns',(SELECT jsonb_agg(jsonb_build_array(column_name,udt_name,is_nullable,column_default)
      ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema='public' AND table_name=t.relname),
    'constraints',(SELECT jsonb_object_agg(conname,pg_get_constraintdef(oid)) FROM pg_constraint WHERE conrelid=t.oid),
    'indexes',(SELECT jsonb_agg(jsonb_build_array(indisvalid,pg_get_indexdef(indexrelid)))
      FROM pg_index WHERE indrelid=t.oid),
    'triggers',(SELECT jsonb_agg(pg_get_triggerdef(oid)) FROM pg_trigger WHERE tgrelid=t.oid AND NOT tgisinternal),
    'policies',(SELECT jsonb_agg(to_jsonb(pol)) FROM pg_policies pol WHERE schemaname='public' AND tablename=t.relname)
  ) AS details
FROM tables t
UNION ALL
SELECT '02 permissions', t.relname||' / '||r.rolname,
  jsonb_build_object('bypass_rls',r.rolbypassrls,'schema_usage',has_schema_privilege(r.rolname,'public','USAGE'),
    'table_privileges',ARRAY(SELECT v FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) v
      WHERE has_table_privilege(r.rolname,t.oid,v)),
    'column_privileges',(SELECT jsonb_object_agg(v,ARRAY(
       SELECT attname FROM pg_attribute WHERE attrelid=t.oid AND attnum>0 AND NOT attisdropped
       AND has_column_privilege(r.rolname,t.oid,attnum,v) ORDER BY attnum))
       FROM unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) v))
FROM tables t CROSS JOIN roles r
UNION ALL
SELECT '03 functions', f.oid::regprocedure::text,
  jsonb_build_object('owner',pg_get_userbyid(f.proowner),'definer',f.prosecdef,'settings',f.proconfig,
    'acl',f.proacl,'definition',pg_get_functiondef(f.oid),
    'execute',(SELECT jsonb_object_agg(rolname,has_function_privilege(rolname,f.oid,'EXECUTE')) FROM roles),
    'dependents',(SELECT jsonb_agg(pg_describe_object(classid,objid,objsubid))
       FROM pg_depend WHERE refclassid='pg_proc'::regclass AND refobjid=f.oid))
FROM functions f
UNION ALL
SELECT '04 active shops','expected exactly four',
  jsonb_build_object('codes',array_agg(code::text ORDER BY code),
    'ok',count(*)=4 AND count(DISTINCT code)=4 AND count(*) FILTER (
      WHERE code IN ('raspiv','motive','laDeParfum','dubaiOil'))=4)
FROM public.shops WHERE marketplace='ozon' AND is_active
UNION ALL
SELECT '05 consistency','singleton and history',
  jsonb_build_object('history_count',(SELECT count(*) FROM history),
    'singleton_count',(SELECT count(*) FROM public.ozon_session),
    'latest_id',(SELECT id FROM latest),
    'matches_latest',EXISTS(SELECT 1 FROM latest l JOIN public.ozon_session o
      ON o.id=1 AND o.updated_at=l.updated_at AND o.shops::jsonb=l.raw_shops),
    'duplicate_tokens',(SELECT count(last_write_id)-count(DISTINCT last_write_id) FROM history),
    'active_count',(SELECT count(*) FROM history WHERE lifecycle='active'),
    'active_is_latest',(SELECT lifecycle='active' FROM latest),
    'new_cycles',(SELECT count(*) FROM history WHERE legacy='false'),
    'duplicate_days',(SELECT count(*) FROM (SELECT session_date FROM history GROUP BY session_date HAVING count(*)>1) days))
UNION ALL
SELECT '06 snapshots', h.id::text,
  jsonb_build_object('date',h.session_date,'updated_msk',h.updated_at AT TIME ZONE 'Europe/Moscow',
    'legacy',h.legacy,'status',h.lifecycle,'closed_at',h.closure,
    'checksum',md5(jsonb_build_array(h.id,h.source,h.session_date,extract(epoch FROM h.created_at),
       extract(epoch FROM h.updated_at),h.last_write_id,h.snapshot_version,h.raw_shops,h.perfume_by_sku,
       h.total_orders,h.total_product_units)::text),
    'shops',(SELECT jsonb_agg(s->>'shop' ORDER BY ord) FROM jsonb_array_elements(h.raw_shops) WITH ORDINALITY a(s,ord)),
    'postings',h.total_orders,'bottles',h.total_product_units,
    'totals_ok',h.total_orders=coalesce(t.orders,0) AND h.total_product_units=coalesce(p.bottles,0),
    'duplicates',coalesce(t.duplicates,0),'invalid_postings',coalesce(t.malformed,0),'invalid_products',coalesce(p.invalid,0))
FROM history h LEFT JOIN totals t USING(id) LEFT JOIN products p USING(id)
ORDER BY 1,2;
