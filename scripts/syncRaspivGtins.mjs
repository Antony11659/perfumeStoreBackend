// Stage 7.1 registry reconciliation. Read-only unless explicitly run with --insert.
import { supabase as db } from "../src/lib/supabase.js";
import { registeredVolumeMl } from "../src/modules/erp/motiveTemplate.js";
import { createOzonClient } from "../src/modules/ozon/ozonClient.js";

const shop = "4f67992a-480f-4e95-947e-8f981fbae9db";
const client = createOzonClient("raspiv");
const read = (path, body) => client.post(path, body, { redirect: "error", signal: AbortSignal.timeout(30000) });
async function all(table, columns) {
  const rows = [];
  for (;;) {
    let query = db.from(table).select(columns).order("id").range(rows.length, rows.length + 499);
    if (table === "shop_products") query = query.eq("shop_id", shop).eq("is_archived", false).eq("is_active", true);
    const { data, error } = await query;
    if (error) throw Error(error.message);
    if (!data.length) return rows;
    rows.push(...data);
  }
}

const mappings = await all("shop_products", "sku,perfume_id,volume_ml");
const variants = await all("perfume_variants", "id,perfume_id,volume_ml");
const existing = await all("product_gtins", "gtin,perfume_variant_id,source_shop_id,source_sku");
const products = new Map(), marks = new Map(), attrs = new Map();
for (const visibility of ["ALL", "ARCHIVED"]) {
  let last_id = "", count = 0;
  for (;;) {
    const { result } = await read("/v3/product/list", { filter: { visibility }, limit: 1000, last_id });
    for (const p of result.items) products.set(p.product_id, p);
    count += result.items.length;
    if (count === result.total) break;
    if (!result.items.length || !result.last_id || result.last_id === last_id || count > result.total)
      throw Error("Incomplete Ozon listing");
    last_id = result.last_id;
  }
}
function record(row) {
  const codes = row.gtins.map(g => g.gtin).sort();
  if (marks.has(row.sku) && JSON.stringify(marks.get(row.sku)) !== JSON.stringify(codes))
    throw Error("Marking data changed during reconciliation");
  marks.set(row.sku, codes);
}
const rows = [...products.values()];
for (let i = 0; i < rows.length; i += 100) {
  const batch = rows.slice(i, i + 100);
  const filter = { product_id: batch.map(p => String(p.product_id)), visibility: "ALL" };
  const attributes = await read("/v4/product/info/attributes", { filter, limit: 100 });
  for (const item of attributes.result) attrs.set(item.id, item);
  const skus = batch.map(p => p.sku).filter(Boolean);
  if (skus.length) (await read("/v1/product/marking/info/list", { skus, limit: 300 })).response.forEach(record);
}
let cursor = "";
const cursors = new Set();
do {
  if (cursors.has(cursor)) throw Error("Repeated marking cursor");
  cursors.add(cursor);
  const page = await read("/v1/product/marking/info/list", { cursor, limit: 300 });
  page.response.forEach(record);
  cursor = page.cursor;
} while (cursor);

const seen = new Map(), byVariant = new Map();
for (const codes of marks.values()) {
  for (const g of codes) seen.set(g, (seen.get(g) || 0) + 1);
}
for (const p of rows) {
  const a = attrs.get(p.product_id);
  const volumes = a?.attributes.filter(x => x.id === 8163).flatMap(x => x.values.map(y => y.value)) ?? [];
  const volume = volumes.length === 1 ? registeredVolumeMl(volumes[0]) : null;
  const matches = mappings.filter(x => x.sku === String(p.sku));
  if (matches.length !== 1) continue;
  const [m] = matches;
  const vs = variants.filter(x => x.perfume_id === m.perfume_id && x.volume_ml === m.volume_ml);
  if (vs.length !== 1) continue;
  p.variant = vs[0].id;
  p.matchesSource = a?.sku === p.sku && a.offer_id === p.offer_id && volume !== null && volume === m.volume_ml;
  const values = byVariant.get(p.variant) ?? new Set();
  for (const code of marks.get(p.sku) ?? []) values.add(code);
  byVariant.set(p.variant, values);
}

function classify(p) {
  const codes = marks.get(p.sku);
  if (!codes) return "no marking record";
  if (!codes.length) return "missing";
  if (codes.length !== 1) return "multiple";
  const [g] = codes;
  if (typeof g !== "string" || !/^\d{14}$/.test(g) ||
      [...g].reduce((sum, digit, i) => sum + digit * (i % 2 ? 1 : 3), 0) % 10) return "invalid";
  if (seen.get(g) > 1) return "duplicate";
  if (!p.matchesSource) return "mapping or volume";
  if (byVariant.get(p.variant).size !== 1) return "variant conflict";
  const prior = existing.filter(x => x.gtin === g || x.perfume_variant_id === p.variant ||
    (x.source_shop_id === shop && x.source_sku === String(p.sku)));
  if (!prior.length) return "new";
  return prior.length === 1 && prior[0].gtin === g && prior[0].perfume_variant_id === p.variant
    ? "registered" : "registry conflict";
}

const insert = [], counts = {};
for (const p of rows) {
  const status = classify(p);
  counts[status] = (counts[status] || 0) + 1;
  if (status === "new") insert.push({
    perfume_variant_id: p.variant, gtin: marks.get(p.sku)[0], source_shop_id: shop,
    source_sku: String(p.sku), source_offer_id: p.offer_id, verification_status: "source_matched",
  });
  else if (status !== "registered") console.log(status, p.sku, p.variant);
}
console.log(counts);
if (process.argv.length === 3 && process.argv[2] === "--insert" && insert.length) {
  const { error, count } = await db.from("product_gtins").insert(insert, { count: "exact" });
  if (error) throw Error(error.message);
  console.log("Inserted", count);
}
