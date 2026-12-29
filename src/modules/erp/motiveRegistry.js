import { sampleExempt } from "./motiveTemplate.js";
import { createSku, skuFailure } from "./erpSkuRoutes.js";

export const raspiv = "4f67992a-480f-4e95-947e-8f981fbae9db";

export async function registryEntry(db, perfumeId, volume) {
  const variant = await db.from("perfume_variants").select("id:id::text")
    .eq("perfume_id", perfumeId).eq("volume_ml", volume).maybeSingle();
  if (variant.error || !variant.data) throw Error("Missing or ambiguous registered variant.");
  const variantId = variant.data.id;
  if (!variantId) throw Error("Missing registered variant ID.");
  const { data, error } = await db.from("product_gtins")
    .select("gtin,source_sku,source_shop_id,source_offer_id,verification_status")
    .eq("perfume_variant_id", variantId).maybeSingle();
  if (error) throw Error("Registry unavailable or ambiguous.");
  if (data === null) return sampleExempt(volume)
    ? { variantId, gtin: null, markingExempt: true }
    : { variantId, gtin: null, gtinPending: true };
  const { gtin, source_sku: sourceSku, source_offer_id: sourceOffer } = data;
  // Offer IDs are shop-local. Verify the source against its own SKU and
  // registered variant here, then against the live Raspiv card in checkDocumentation.
  if (data.source_shop_id !== raspiv) throw Error("Registry source shop is not Raspiv.");
  if (!["source_matched","verified"].includes(data.verification_status))
    throw Error("Registry GTIN status is " + (data.verification_status || "missing") + ".");
  if (typeof gtin !== "string" || !/^\d{14}$/.test(gtin)) throw Error("Registry GTIN must contain 14 digits.");
  if ([...gtin].reduce((sum, digit, i) => sum + digit * (i % 2 ? 1 : 3), 0) % 10)
    throw Error("Registry GTIN checksum is invalid.");
  if (!/^[1-9]\d*$/.test(sourceSku)) throw Error("Registry Raspiv SKU is invalid.");
  if (!sourceOffer?.trim()) throw Error("Registry Raspiv Offer ID is missing.");
  const mapping = await db.from("shop_products").select("perfume_id:perfume_id::text,volume_ml")
    .eq("shop_id", raspiv).eq("sku", sourceSku).eq("is_active", true).eq("is_archived", false).maybeSingle();
  if (mapping.error) throw Error("Raspiv SKU mapping unavailable or ambiguous.");
  if (!mapping.data) throw Error("Raspiv SKU " + sourceSku + " has no active mapping.");
  if (mapping.data.perfume_id !== perfumeId) throw Error("Raspiv SKU " + sourceSku + " maps to a different perfume.");
  if (mapping.data.volume_ml !== volume) throw Error("Raspiv SKU " + sourceSku + " maps to a different internal volume.");
  return { variantId, gtin, sourceSku, sourceOffer, ...(sampleExempt(volume) && { markingExempt: true }) };
}

// A later registry entry may verify a manual assignment, never replace an authorized code.
export function sameRegisteredVariant(identity, current) {
  return current.variantId === identity.variantId && current.markingExempt === identity.markingExempt &&
    (current.gtin === identity.gtin || (identity.gtinPending === true && identity.gtin === null && !!current.gtin));
}

export async function mapPublishedSku(db, job) {
  const { perfumeId, volume, sku, shopId, identity } = job;
  const current = await registryEntry(db, perfumeId, volume);
  if (!sameRegisteredVariant(identity, current)) throw Error("Variant or GTIN changed.");
  const read = async () => {
    const { data, error } = await db.from("shop_products")
      .select("perfume_id:perfume_id::text,volume_ml,is_active,is_archived")
      .eq("shop_id", shopId).eq("sku", sku).maybeSingle();
    if (error) throw Error("SKU readback failed.");
    if (data && (data.perfume_id !== perfumeId || data.volume_ml !== volume || !data.is_active || data.is_archived))
      throw Error("Conflicting SKU mapping.");
    return data;
  };
  if (await read()) return;
  if (job.mapping === "verified" || job.mapping === "review_required")
    throw Error("Previously verified mapping missing. Check SKU matching before continuing.");
  const existing = await db.from("shop_products").select("sku").eq("shop_id", shopId)
    .eq("perfume_id", perfumeId).eq("volume_ml", volume).eq("is_active", true).eq("is_archived", false).maybeSingle();
  if (existing.error || existing.data) throw Error("Another mapping exists or coverage is ambiguous.");
  const { error } = await createSku(db, perfumeId, { shop_id: shopId, volume_ml: volume, sku }, true);
  if (!await read()) throw Error(error ? skuFailure(error)[2] : "SKU mapping was not returned.");
}
