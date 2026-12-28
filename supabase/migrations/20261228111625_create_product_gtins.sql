create table public.product_gtins (
 id bigint generated always as identity primary key,
 perfume_variant_id bigint not null unique references public.perfume_variants(id) on delete restrict,
 gtin text not null unique check (gtin ~ '^([0-9]{8}|[0-9]{12,14})$'),
 source_shop_id uuid not null references public.shops(id) on delete restrict,
 source_sku text not null check (source_sku ~ '^[0-9]+$'),
 source_offer_id text not null check (btrim(source_offer_id) <> ''),
 verification_status text not null check (verification_status in ('source_matched','verified','disputed')),
 verified_at timestamptz not null default now(),
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 unique(source_shop_id,source_sku)
);
alter table public.product_gtins enable row level security;
revoke all on public.product_gtins from public, anon, authenticated, service_role;
grant select,insert on public.product_gtins to service_role;
comment on column public.product_gtins.verification_status is 'source_matched indicates checked Seller marking GTIN, checksum, shop SKU and master variant. Does not imply regulatory approval.';
