BEGIN;

CREATE TABLE public.customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text,
  phone text NOT NULL UNIQUE,
  phone_verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customers_phone_canonical_check
    CHECK (phone COLLATE "C" ~ '^[+]7[0-9]{10}$')
);

ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customers FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT (id, phone), INSERT (name, phone) ON TABLE public.customers TO service_role;

ALTER TABLE public.website_orders
  ADD COLUMN customer_id uuid REFERENCES public.customers(id) ON DELETE RESTRICT;

CREATE INDEX website_orders_customer_id_idx ON public.website_orders (customer_id);

COMMIT;
