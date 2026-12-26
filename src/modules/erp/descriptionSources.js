import { compareProducts, readIgnoredSkus } from "./skuMatchingService.js";

// Never pass free-form seller text to a model. Reduce references to a closed
// vocabulary of stylistic cues. This drops instructions, names, notes and claims.
const cues = ["игривый", "бархатистый", "мягкий", "элегантный", "лёгкий", "свежий", "нежный",
  "яркий", "утончённый", "выразительный", "чувственный", "тёплый", "спокойный", "воздушный"];
const normalize = value => value.replace(/<[^>]*>/g, " ").replace(/&\w+;/g, " ")
  .replace(/\d+(?:[.,]\d+)?\s*(?:мл|mll?|миллилитр[а-я]*)/giu, " ").replace(/\s+/gu, " ").trim().toLowerCase();

async function shopSources(client, shop, perfume, mappings, ignored) {
  const candidates = mappings.filter(m => m.shop_id === shop.id && m.perfume_id === perfume.id);
  const { rows } = compareProducts(shop.id, candidates.map(m => ({ sku: m.sku })), mappings, [perfume], [], ignored, null);
  const skus = rows.filter(r => r.status === "matched" && !r.ignored && r.mapping.perfumeId === perfume.id &&
    perfume.variants.some(v => v.volume_ml === r.mapping.volumeMl) &&
    mappings.filter(m => m.sku === r.sku).length === 1).map(r => r.sku);
  if (!skus.length) return [];
  const signal = AbortSignal.timeout(9000);
  const post = (path, body) => client.post(path, body, { signal, redirect: "error" });
  const { items } = await post("/v3/product/info/list", { sku: skus });
  const approved = items.filter(p => skus.includes(String(p.sku)) && p.is_archived === false && !p.is_autoarchived &&
    p.statuses?.moderate_status === "approved" && p.statuses.validation_status === "success" &&
    p.statuses.is_created && !p.errors?.length && items.filter(x => x.sku === p.sku).length === 1)
    .sort((a, b) => Number(b.visibility_details?.has_stock) - Number(a.visibility_details?.has_stock));
  if (!approved.length) return [];
  const { result } = await post("/v4/product/info/attributes", {
    filter: { product_id: approved.map(p => String(p.id)), visibility: "ALL" }, limit: approved.length,
  });
  const sources = [];
  for (const product of approved) {
    const card = result.find(x => String(x.id) === String(product.id) && String(x.sku) === String(product.sku));
    const text = card?.attributes?.find(a => a.id === 4191)?.values?.[0]?.value;
    if (typeof text !== "string" || text.trim().length < 40) continue;
    const normalized = normalize(text);
    if (/обязательн[а-я]* (?:указ|раскры|предупрежд)|необходимо указать|обязательная информация/iu.test(normalized)) {
      throw new Error("Disclosure review");
    }
    const words = new Set(normalized.match(/[а-яё]+/gu));
    const style = cues.filter(word => words.has(word));
    if (style.length) sources.push({ normalized, style, shop: shop.name, productId: String(product.id) });
  }
  return sources;
}

export async function collectSources({ db, shops, perfume, ozonFactory, preference }) {
  const warnings = [];
  if (preference === "master") return { references: [], warnings };
  const codes = preference === "laDeParfum" ? ["laDeParfum", "raspiv"] : ["raspiv", "laDeParfum"];
  const { data: mappings, error } = await db.from("shop_products")
    .select("sku,shop_id,perfume_id:perfume_id::text,volume_ml,is_active,is_archived").eq("perfume_id", perfume.id);
  if (error || !Array.isArray(mappings) || mappings.length >= 1000) throw new Error("Mapping read failed");
  const ignored = await readIgnoredSkus(db);
  const results = await Promise.allSettled(codes.map(async code => {
    const shop = shops.find(s => s.code === code && s.is_active && s.marketplace.toLowerCase() === "ozon");
    return shop ? shopSources(ozonFactory(code), shop, perfume, mappings, ignored) : [];
  }));
  const unique = new Map();
  for (const [index, response] of results.entries()) {
    if (response.status === "rejected") {
      if (response.reason?.message === "Disclosure review") {
        warnings.push("Review possible required product disclosures before any marketplace use.");
      } else {
        warnings.push(`Reference lookup unavailable for ${codes[index]}.`);
      }
      continue;
    }
    for (const { normalized, style, shop, productId } of response.value) {
      if (!unique.has(normalized)) unique.set(normalized, { id: "reference-" + (unique.size + 1), style, origins: [] });
      unique.get(normalized).origins.push({ shop, productId });
    }
  }
  return { references: [...unique.values()].slice(0, 4), warnings };
}
