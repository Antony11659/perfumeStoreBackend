BEGIN;

ALTER TABLE public.customer_credentials
  ADD COLUMN display_name text CHECK (char_length(display_name) <= 120);

GRANT SELECT (display_name), INSERT (display_name), UPDATE (display_name)
  ON TABLE public.customer_credentials TO service_role;

CREATE OR REPLACE FUNCTION public.enroll_website_customer_v1(p_phone text, p_pin_hash text, p_name text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
  resolved_customer_id uuid;
BEGIN
  IF p_phone IS NULL OR p_phone COLLATE "C" !~ '^[+]7[0-9]{10}$' THEN
    RAISE EXCEPTION 'Invalid canonical phone' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.customers (name, phone)
  VALUES (p_name, p_phone)
  ON CONFLICT (phone) DO NOTHING
  RETURNING id INTO resolved_customer_id;

  IF NOT FOUND THEN
    -- A separate statement sees a concurrent checkout or enrollment's committed row.
    SELECT id INTO STRICT resolved_customer_id
    FROM public.customers
    WHERE phone = p_phone;
  END IF;

  INSERT INTO public.customer_credentials (customer_id, pin_hash, display_name)
  VALUES (resolved_customer_id, p_pin_hash, NULLIF(btrim(p_name), ''))
  ON CONFLICT (customer_id) DO NOTHING;
END;
$$;

COMMIT;
