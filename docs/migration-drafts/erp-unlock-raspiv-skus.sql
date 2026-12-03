-- Run manually after verifying the Stage 4 catalog SQL is installed.
-- Abort if either writer differs from the reviewed Stage 4 or an accepted unlock version.
BEGIN;

DO $$
BEGIN
  IF pg_catalog.to_regprocedure('public.erp_unmatch_sku_v1(bigint,uuid,timestamptz)') IS NULL
     OR pg_catalog.to_regclass('public.erp_unmatched_skus') IS NULL THEN
    RAISE EXCEPTION 'Stage 4 SKU unlinking must already be installed';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc
    WHERE oid = pg_catalog.to_regprocedure('public.erp_create_sku_v1(bigint,uuid,integer,text,boolean,boolean,boolean)')
      AND pg_catalog.md5(prosrc) IN ('db21e408240373fba5e59b916d717b14', 'f73066cee6f23818b5ca4a27968a7031')
  ) THEN
    RAISE EXCEPTION 'Unexpected definition for public.erp_create_sku_v1(bigint,uuid,integer,text,boolean,boolean,boolean)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc
    WHERE oid = pg_catalog.to_regprocedure('public.erp_update_sku_v1(bigint,uuid,timestamptz,jsonb)')
      AND pg_catalog.md5(prosrc) IN ('cf04234930b12cc5aa714d113f89c50c', 'dee5a12a73dcd9171b213a4462f6eaba', '1a7a1f4806b125d90b771ce146c03eb9')
  ) THEN
    RAISE EXCEPTION 'Unexpected definition for public.erp_update_sku_v1(bigint,uuid,timestamptz,jsonb)';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.erp_create_sku_v1(
  p_perfume_id bigint, p_shop_id uuid, p_volume_ml integer, p_sku text,
  p_active boolean, p_archived boolean, p_allow_replay boolean
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  mapping public.shop_products%ROWTYPE;
  registered boolean;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'SKU changes require READ COMMITTED isolation';
  END IF;

  PERFORM id FROM public.shops WHERE id = p_shop_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'PT404', MESSAGE = 'Shop not found';
  END IF;

  PERFORM id FROM public.perfume_variants
  WHERE perfume_id = p_perfume_id AND volume_ml = p_volume_ml FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Target perfume and volume do not form a registered variant';
  END IF;

  IF p_sku IS NULL OR length(p_sku) NOT BETWEEN 1 AND 200 OR p_sku <> btrim(p_sku) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid SKU';
  END IF;

  SELECT * INTO mapping FROM public.shop_products WHERE sku = p_sku FOR KEY SHARE;
  IF NOT FOUND THEN
    INSERT INTO public.shop_products (perfume_id, shop_id, volume_ml, sku, is_active, is_archived, updated_at)
    VALUES (p_perfume_id, p_shop_id, p_volume_ml,
            p_sku, p_active, p_archived, clock_timestamp())
    ON CONFLICT (sku) DO NOTHING RETURNING * INTO mapping;
    registered := FOUND;
    IF NOT registered THEN
      SELECT * INTO mapping FROM public.shop_products WHERE sku = p_sku FOR KEY SHARE;
    END IF;
  ELSE
    registered := false;
  END IF;

  IF NOT registered AND NOT (
    COALESCE(p_allow_replay, false) AND mapping.id IS NOT NULL AND mapping.perfume_id = p_perfume_id
      AND mapping.shop_id = p_shop_id AND mapping.volume_ml = p_volume_ml
      AND mapping.is_active = p_active AND mapping.is_archived = p_archived
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'SKU already registered';
  END IF;

  RETURN to_jsonb(mapping) || jsonb_build_object('perfume_id', mapping.perfume_id::text, 'replayed', NOT registered);
END;
$$;

CREATE OR REPLACE FUNCTION public.erp_update_sku_v1(
  p_perfume_id bigint, p_sku_id uuid, p_expected_updated_at timestamptz, p_patch jsonb
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  mapping public.shop_products%ROWTYPE;
  marketplace_name text;
  target_perfume bigint;
  target_shop uuid;
  target_volume integer;
  target_sku text;
  active boolean;
  archived boolean;
BEGIN
  SELECT * INTO mapping FROM public.shop_products
  WHERE id = p_sku_id AND perfume_id = p_perfume_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'PT404', MESSAGE = 'Mapping not found for this perfume';
  END IF;
  IF mapping.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'Mapping changed since it was loaded';
  END IF;

  target_perfume := coalesce((p_patch->>'perfume_id')::bigint, mapping.perfume_id);
  target_shop := coalesce((p_patch->>'shop_id')::uuid, mapping.shop_id);
  target_volume := coalesce((p_patch->>'volume_ml')::integer, mapping.volume_ml);
  target_sku := coalesce(p_patch->>'sku', mapping.sku);
  active := coalesce((p_patch->>'is_active')::boolean, mapping.is_active);
  archived := coalesce((p_patch->>'is_archived')::boolean, mapping.is_archived);

  IF target_shop IS DISTINCT FROM mapping.shop_id OR target_sku IS DISTINCT FROM mapping.sku THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'SKU and shop identity cannot be changed';
  END IF;

  SELECT marketplace INTO marketplace_name FROM public.shops WHERE id = mapping.shop_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'PT404', MESSAGE = 'Shop not found';
  END IF;
  IF (active, archived) IS DISTINCT FROM (mapping.is_active, mapping.is_archived)
     AND lower(marketplace_name) <> 'ozon' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'This shop does not support status corrections';
  END IF;

  PERFORM id FROM public.perfume_variants
  WHERE perfume_id = target_perfume AND volume_ml = target_volume FOR UPDATE;
  IF NOT FOUND OR length(target_sku) NOT BETWEEN 1 AND 200 OR target_sku <> btrim(target_sku) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid variant or SKU';
  END IF;

  UPDATE public.shop_products
  SET perfume_id = target_perfume, volume_ml = target_volume,
      is_active = active, is_archived = archived,
      updated_at = greatest(clock_timestamp(), mapping.updated_at + interval '1 microsecond')
  WHERE id = mapping.id RETURNING * INTO mapping;
  RETURN to_jsonb(mapping) || jsonb_build_object('perfume_id', mapping.perfume_id::text);
END;
$$;

-- CREATE OR REPLACE preserves the existing grants. Abort if they are too broad.
DO $$
DECLARE
  writer regprocedure;
BEGIN
  FOREACH writer IN ARRAY ARRAY[
    'public.erp_create_sku_v1(bigint,uuid,integer,text,boolean,boolean,boolean)'::regprocedure,
    'public.erp_update_sku_v1(bigint,uuid,timestamptz,jsonb)'::regprocedure,
    'public.erp_unmatch_sku_v1(bigint,uuid,timestamptz)'::regprocedure
  ]
  LOOP
    IF NOT pg_catalog.has_function_privilege('service_role', writer, 'EXECUTE')
       OR pg_catalog.has_function_privilege('anon', writer, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', writer, 'EXECUTE')
       OR EXISTS (
         SELECT 1
         FROM pg_catalog.pg_proc AS fn
         CROSS JOIN LATERAL pg_catalog.aclexplode(
           coalesce(fn.proacl, pg_catalog.acldefault('f', fn.proowner))
         ) AS acl
         WHERE fn.oid = writer AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
       ) THEN
      RAISE EXCEPTION 'Unexpected EXECUTE privileges for %', writer;
    END IF;
  END LOOP;
END;
$$;

COMMIT;
