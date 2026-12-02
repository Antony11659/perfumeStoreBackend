BEGIN;

CREATE TABLE public.customer_credentials (
  customer_id uuid PRIMARY KEY REFERENCES public.customers(id) ON DELETE RESTRICT,
  pin_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_credentials_pin_hash_check
    CHECK (btrim(pin_hash) <> '' AND pin_hash COLLATE "C" !~ '^[[:space:]]*[0-9]{6}[[:space:]]*$')
);

CREATE TABLE public.customer_sessions (
  token_hash bytea PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES public.customer_credentials(customer_id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CONSTRAINT customer_sessions_token_hash_length_check CHECK (octet_length(token_hash) = 32)
);

CREATE INDEX customer_sessions_customer_id_idx ON public.customer_sessions (customer_id);
CREATE INDEX customer_sessions_expires_at_idx ON public.customer_sessions (expires_at);

CREATE TABLE public.customer_auth_rate_limits (
  bucket_key bytea PRIMARY KEY,
  attempts integer NOT NULL CHECK (attempts > 0),
  expires_at timestamptz NOT NULL
);

CREATE INDEX customer_auth_rate_limits_expires_at_idx ON public.customer_auth_rate_limits (expires_at);

ALTER TABLE public.customer_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_auth_rate_limits ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.customer_credentials, public.customer_sessions, public.customer_auth_rate_limits
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT (customer_id, pin_hash), INSERT (customer_id, pin_hash)
  ON TABLE public.customer_credentials TO service_role;
GRANT SELECT (token_hash, customer_id, expires_at, revoked_at),
  INSERT (token_hash, customer_id, expires_at), UPDATE (expires_at, revoked_at)
  ON TABLE public.customer_sessions TO service_role;
GRANT SELECT, INSERT, UPDATE (attempts, expires_at)
  ON TABLE public.customer_auth_rate_limits TO service_role;

CREATE FUNCTION public.enroll_website_customer_v1(p_phone text, p_pin_hash text, p_name text DEFAULT NULL)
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

  INSERT INTO public.customer_credentials (customer_id, pin_hash)
  VALUES (resolved_customer_id, p_pin_hash)
  ON CONFLICT (customer_id) DO NOTHING;
END;
$$;

CREATE FUNCTION public.consume_website_auth_rate_limit_v1(
  p_bucket_key bytea,
  p_limit integer,
  p_window_seconds integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
SET lock_timeout = '2s'
AS $$
DECLARE
  bucket_window interval;
  checked_at timestamptz := statement_timestamp();
BEGIN
  IF p_bucket_key IS NULL OR octet_length(p_bucket_key) <> 32
     OR p_limit IS NULL OR p_limit < 1
     OR p_window_seconds IS NULL OR p_window_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'Invalid authentication rate limit arguments' USING ERRCODE = '22023';
  END IF;

  bucket_window := make_interval(secs => p_window_seconds);

  -- The unique key serializes consumers. A denied attempt leaves the window unchanged.
  INSERT INTO public.customer_auth_rate_limits AS bucket (bucket_key, attempts, expires_at)
  VALUES (p_bucket_key, 1, checked_at + bucket_window)
  ON CONFLICT (bucket_key) DO UPDATE
  SET attempts = CASE WHEN bucket.expires_at <= checked_at THEN 1 ELSE bucket.attempts + 1 END,
      expires_at = CASE WHEN bucket.expires_at <= checked_at
                        THEN checked_at + bucket_window ELSE bucket.expires_at END
  WHERE bucket.expires_at <= checked_at OR bucket.attempts < p_limit;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.enroll_website_customer_v1(text, text, text),
  public.consume_website_auth_rate_limit_v1(bytea, integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.enroll_website_customer_v1(text, text, text),
  public.consume_website_auth_rate_limit_v1(bytea, integer, integer)
  TO service_role;

COMMIT;
