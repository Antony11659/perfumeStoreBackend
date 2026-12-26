import { hasDesigner } from "./descriptionPolicy.js";
import { motiveV1 as template } from "./motiveTemplate.js";
import { readBrandNames, compareProducts, fetchNonArchivedProducts, fragranceWorkspace, readComparisonCatalog, targetVolumes } from "./skuMatchingService.js";

export function supportsDrafts(shop) {
  return shop.code === template.shopCode && shop.marketplace.toLowerCase() === "ozon" && shop.is_active;
}

export function freshSnapshot(entry, now = Date.now()) {
  const age = now - Date.parse(entry?.lastSync);
  return entry?.state === "ready" && age >= 0 && age < 86400000;
}

// Existing Ozon values include 50.1. Reject quantities beyond the largest whole ml.
export function standardVolume(raw) {
  if (!["string", "number"].includes(typeof raw) || !/^\d+([.,]\d+)?$/.test(String(raw).trim())) return null;
  const n = Number(String(raw).replace(",", "."));
  if (Math.floor(n) > targetVolumes.at(-1)) return null;
  return targetVolumes.findLast(v => v <= n) ?? null;
}

const normalize = value => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
export function offerKey(value) {
  const name = value.normalize("NFKC").trim().toLowerCase().replace(/[_ -]+deleted$/u, "");
  const match = /^(.*?)(\d+(?:[.,]\d+)?)\s*(?:mll?|млл?)\.?$/u.exec(name);
  if (!match) return normalize(name);
  return normalize(match[1]) + ":" + (standardVolume(match[2]) ?? match[2]);
}

async function readGrouping(client, rows) {
  if (!rows.length || rows.some(r => !r.approved || r.status !== "matched")) return null;
  const { result } = await client.post("/v4/product/info/attributes", {
    filter: { product_id: rows.map(r => r.productId), visibility: "ALL" }, limit: rows.length,
  }, { signal: AbortSignal.timeout(10000), redirect: "error" });
  if (!Array.isArray(result) || result.length !== rows.length) return null;
  const groups = new Set();
  for (const row of rows) {
    const card = result.find(p => String(p.id) === row.productId);
    if (!card || card.description_category_id !== template.categoryId || card.type_id !== template.typeId) return null;
    const values = id => card.attributes.filter(a => a.id === id).flatMap(a => a.values.map(v => v.value));
    const group = values(9048);
    const volume = values(8163);
    if (group.length !== 1 || !group[0]?.trim() || volume.length !== 1 ||
        standardVolume(volume[0]) !== row.mapping.volumeMl) return null;
    groups.add(group[0]);
  }
  return groups.size === 1 ? [...groups][0] : null;
}

const failure = (category, message) => ({ drafts: [], issues: [{ category, message }] });
const schemaBlockers = [
  "Confirm the no-VAT import representation and whether barcode omission permits automatic assignment.",
  "Confirm whether type attribute 8229 is required separately from type_id.",
];

function buildDraft(shop, perfume, brand, grouping, volumeMl, offerId, schema) {
  const config = template.volumes[volumeMl];
  const title = `Духи ${perfume.name}, ${brand.label}, ${volumeMl} мл`;
  const attributes = [
    { id: 85, dictionaryId: brand.dictionaryId, value: brand.name },
    { id: 9048, value: grouping },
    { id: 8163, value: String(volumeMl) },
    { id: 8205, value: String(template.shelfLifeDays) },
    { id: 22232, dictionaryId: template.customs.dictionaryId, value: template.customs.code + " — " + template.customs.name },
    { id: 23536, value: String(template.marking) },
  ];
  const blockers = [
    { category: "Image required", message: "Add approved marketplace images." },
    { category: "Description required", message: "Add an approved product description." },
    { category: "Compliance unverified", message: "Verify shelf life, customs classification, marking and tax treatment." },
    ...schema.map(message => ({ category: "Import schema unresolved", message })),
  ];
  if (!perfume.brand?.name) blockers.push({ category: "Missing information", message: "Original brand unavailable." });
  return {
    templateVersion: template.version, shop: { id: shop.id, name: shop.name, code: shop.code },
    perfume: { id: perfume.id, name: perfume.name, gender: perfume.gender, originalBrand: perfume.brand?.name ?? null },
    volumeMl, offerId, title, categoryId: template.categoryId, typeId: template.typeId,
    ozonBrand: brand.name, grouping, ...config, currency: template.currency,
    dimensionUnit: template.dimensionUnit, weightUnit: template.weightUnit,
    shelfLifeDays: template.shelfLifeDays, customs: template.customs, marking: template.marking,
    vatPolicy: template.vat, barcodePolicy: template.barcodePolicy, attributes,
    description: null, images: [], validation: { publishable: false, blockers },
  };
}

export async function prepareDrafts(db, shop, entry, perfumeId, volumes) {
  if (!supportsDrafts(shop)) return failure("Unsupported shop", "Preparation is available for active Motive only.");
  if (!freshSnapshot(entry)) return failure("Stale coverage", "Refresh marketplace coverage before preparing cards.");
  const [catalog, brands] = await Promise.all([readComparisonCatalog(db), readBrandNames(db)]);
  const perfume = catalog[1].find(p => p.id === perfumeId);
  if (!perfume?.name?.trim()) return failure("Missing information", "An active master fragrance with a name is required.");
  if (!["U", "M", "W"].includes(perfume.gender)) return failure("Missing information", "Master gender must be U, M or W.");
  const brand = template.genders?.[perfume.gender];
  if (!brand?.label || !brand.name || !brand.dictionaryId || !template.categoryId || !template.typeId ||
      !template.currency || !template.dimensionUnit || !template.weightUnit || !template.shelfLifeDays ||
      !template.customs?.dictionaryId || !template.customs.code || !template.customs.name ||
      typeof template.marking !== "boolean" || !template.vat || !template.barcodePolicy || !template.version) {
    return failure("Missing configuration", "The Motive template or brand mapping is incomplete.");
  }
  if (catalog[1].some(p => p.id !== perfumeId && normalize(p.name) === normalize(perfume.name))) {
    return failure("Naming conflict", "Another active master has the same normalized name.");
  }
  function inspect(products) {
    const { rows } = compareProducts(shop.id, products, ...catalog, null);
    const item = fragranceWorkspace(catalog[1], rows).items.find(p => p.perfumeId === perfumeId);
    return { item, rows: rows.filter(r => !r.ignored && !r.removedFromSale && r.mapping?.perfumeId === perfumeId) };
  }
  const prior = inspect(entry.products).item;
  if (!volumes.some(v => prior.eligible.includes(v))) return failure("Mapping conflict", "No selected volume is confirmed missing.");
  const offers = new Map();
  const products = await fetchNonArchivedProducts(entry.client, undefined, shop.code, offers);
  const { item, rows } = inspect(products);
  if (item.status === "unknown" || !volumes.some(v => item.eligible.includes(v) && prior.eligible.includes(v))) {
    return failure("Mapping conflict", "Live coverage no longer confirms these volumes. Refresh and review SKU matching.");
  }
  const grouping = item.status === "missing" ? perfume.name : await readGrouping(entry.client, rows);
  if (!grouping) return failure("Mapping conflict", "Existing grouping, approval or declared volume is missing or inconsistent.");
  if (!perfume.brand?.name || [perfume.name, grouping].some(value => hasDesigner(value, [...brands, perfume.brand.name]))) {
    return failure("Identity review", "Check the master brand, name and existing grouping for designer references. Resolve manually.");
  }
  const { result } = await entry.client.post("/v1/description-category/attribute", {
    description_category_id: template.categoryId, type_id: template.typeId, language: "DEFAULT",
  }, { signal: AbortSignal.timeout(10000), redirect: "error" });
  if (!Array.isArray(result) || !result.length) return failure("Missing information", "Category definitions unavailable.");
  const schema = [...schemaBlockers];
  const ids = [85, 9048, 8163, 8205, 22232, 23536];
  for (const id of ids) if (!result.some(a => a.id === id)) schema.push(`Configured attribute ${id} is unavailable.`);
  for (const attr of result) {
    if (attr.is_required && attr.id !== 8229 && !ids.includes(attr.id)) schema.push(`Required attribute ${attr.id} is missing.`);
  }
  const keys = new Map();
  for (const [offer, source] of offers) keys.set(offerKey(offer), source);
  const drafts = [], issues = [];
  for (const v of volumes) {
    const offerId = `${perfume.name} ${v}ml`;
    const collision = keys.get(offerKey(offerId));
    if (!prior.eligible.includes(v) || !item.eligible.includes(v)) {
      issues.push({ category: "Mapping conflict", message: `${v} ml is unregistered, listed or unresolved.` });
    } else if (collision) {
      issues.push({ category: "Duplicate Offer ID", message: `${v} ml conflicts with an ${collision} offer.` });
    } else if (!["price", "width", "height", "depth", "weight"].every(k => template.volumes?.[v]?.[k] > 0)) {
      issues.push({ category: "Missing configuration", message: `Incomplete template for ${v} ml.` });
    } else {
      drafts.push(buildDraft(shop, perfume, brand, grouping, v, offerId, schema));
    }
  }
  return { drafts, issues };
}
