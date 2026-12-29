import { reconciliationItem } from "./ozonReconciliation.js";
import { buildImportPreview, blocks } from "./ozonImportPreview.js";
import { hasDesigner, validateDescription } from "./descriptionPolicy.js";
import { motiveV1 as template, marketplaceVolumeMl, motiveTitle, sampleExempt } from "./motiveTemplate.js";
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

// The journal loader checks the authorized payload digest on every read. A task
// reserves its offer even before Ozon returns a product ID. It never proves a SKU.
function accepted(job, shopId) {
  return job.shopId === shopId && job.taskId && !job.rejected && job.identity?.offer === job.offerId &&
    !["completed", "failed", "submission_uncertain", "preflight_failed"].includes(job.state);
}

export function awaitingPublicationSku(shopId, jobs = []) {
  return (id, offer) => jobs.filter(j => accepted(j, shopId) && !j.sku && j.offerId === offer &&
    j.payload?.items?.[0]?.offer_id === offer && (!j.productId || j.productId === id)).length === 1;
}

function processingJob(job, shopId, perfume) {
  return accepted(job, shopId) && job.perfumeId === perfume.id &&
    job.offerId === perfume.name + " " + job.volume + "ml" &&
    perfume.variants.some(v => v.id === job.identity.variantId && v.volume_ml === job.volume);
}

// This projection is for coverage only. Never turn a journal into a catalog mapping
// or override a conflicting, detached or ambiguous marketplace record.
export function publicationCoverage(shopId, rows, [mappings, perfumes, detached = []], jobs = []) {
  if (!jobs.length) return rows;
  return rows.map(row => {
    if (row.ignored || row.catalogCollision || !["matched","unmatched"].includes(row.status)) return row;
    const matches = jobs.filter(j => accepted(j, shopId) && j.offerId === row.offerId && (!j.sku || j.sku === row.sku) &&
      (j.productId ? j.productId === row.productId : ["submitted", "processing"].includes(j.state) &&
        j.payload?.items?.[0]?.offer_id === row.offerId));
    if (matches.length !== 1) return row;
    const job = matches[0];
    const perfume = perfumes.find(p => p.id === job.perfumeId);
    if (!perfume || !processingJob(job, shopId, perfume)) return row;
    // A task can identify the exact product before the SKU and attributes agree.
    // Reserve only this variant in coverage; never claim it is mapped or listed.
    if (!job.identityVerified || !job.created || !job.sku) {
      if (row.status !== "unmatched" || (!["submitted", "processing"].includes(job.state) &&
          (job.taskStatus !== "imported" || !["imported","verifying"].includes(job.state))) || detached.some(d => d.sku === row.sku) ||
          rows.some(other => other !== row && other.offerId && offerKey(other.offerId) === offerKey(row.offerId)) ||
          mappings.some(m => m.shop_id === shopId && m.perfume_id === job.perfumeId &&
            m.volume_ml === job.volume && m.is_active && !m.is_archived)) return row;
      return { ...row, status: "publicationPending", mapping: { perfumeId: job.perfumeId, volumeMl: job.volume } };
    }
    if (row.status === "matched") {
      return row.mapping.perfumeId === job.perfumeId && row.mapping.volumeMl === job.volume
        ? { ...row, verifiedPublication: true } : row;
    }
    if (job.mapping !== "pending" || detached.some(d => d.sku === row.sku) ||
        mappings.some(m => m.shop_id === shopId && m.perfume_id === job.perfumeId &&
          m.volume_ml === job.volume && m.is_active && !m.is_archived)) return row;
    return { ...row, verifiedPublication: true, status: "matched",
      mapping: { perfumeId: job.perfumeId, volumeMl: job.volume } };
  });
}

function attribute(card, id) {
  return (card.attributes ?? []).filter(a => a.id === id).flatMap(a => a.values ?? []);
}

async function readGrouping(client, rows, brand, jobs, defaultGroup) {
  // All authorized siblings must agree, including tasks not visible in listings yet.
  const groups = new Set();
  for (const job of jobs) {
    const item = reconciliationItem(job);
    const volume = attribute(item, 8163);
    const group = attribute(item, 9048);
    const brands = attribute(item, 85);
    if (item.offer_id !== job.offerId || volume.length !== 1 || volume[0].value !== marketplaceVolumeMl(job.volume) ||
        item.description_category_id !== template.categoryId || item.type_id !== template.typeId ||
        brands.length !== 1 || brands[0].dictionary_value_id !== brand.dictionaryId ||
        group.length !== 1 || !group[0].value?.trim()) return null;
    groups.add(group[0].value);
  }
  if (!rows.length) return groups.size > 1 ? null : [...groups][0] ?? defaultGroup;
  const { result } = await client.post("/v4/product/info/attributes", {
    filter: { product_id: rows.map(r => r.productId), visibility: "ALL" }, limit: rows.length,
  }, { signal: AbortSignal.timeout(10000), redirect: "error" });
  if (!Array.isArray(result) || new Set(result.map(p => String(p.id))).size !== result.length ||
      result.some(p => !rows.some(r => r.productId === String(p.id)))) return null;
  for (const row of rows) {
    const reserved = row.status === "publicationPending";
    if ((!reserved && row.status !== "matched") || row.publicationRejected) return null;
    const job = jobs.find(j => j.offerId === row.offerId && j.volume === row.mapping.volumeMl &&
      (!j.productId || j.productId === row.productId) && (!j.sku || j.sku === row.sku));
    const pending = job && (reserved || row.verifiedPublication);
    if (!pending && !row.approved && !(row.verifiedPublication && row.pendingModeration)) return null;
    const card = result.find(p => String(p.id) === row.productId);
    if (!card && pending) continue;
    const agrees = (value, expected) => value === expected || (pending && (value == null || value === 0));
    if (!card || (card.offer_id && card.offer_id !== row.offerId) ||
        !agrees(card.description_category_id, template.categoryId) || !agrees(card.type_id, template.typeId)) return null;
    const brands = attribute(card, 85);
    const group = attribute(card, 9048);
    const volume = attribute(card, 8163);
    if ([brands, group, volume].some(values => values.length > 1)) return null;
    const declared = volume[0]?.value;
    if (!agrees(brands[0]?.dictionary_value_id, brand.dictionaryId)) return null;
    if (group[0]?.value?.trim()) groups.add(group[0].value);
    else if (!pending) return null;
    if (String(declared ?? "").trim()) {
      if (job ? Number(String(declared).replace(",", ".")) !== Number(marketplaceVolumeMl(job.volume))
        : standardVolume(declared) !== row.mapping.volumeMl) return null;
    } else if (!pending) return null;
  }
  return groups.size === 1 ? [...groups][0] : null;
}

const failure = (category, message) => ({ drafts: [], issues: [{ category, message }] });
function buildDraft(shop, perfume, brand, grouping, volumeMl, offerId, description, variantId) {
  const declaredMl = marketplaceVolumeMl(volumeMl);
  const config = template.volumes[volumeMl];
  const marking = !sampleExempt(volumeMl) && template.marking;
  const title = motiveTitle(perfume.name, brand.label, volumeMl);
  const attributes = [
    { id: 85, dictionaryId: brand.dictionaryId, value: brand.name },
    { id: 9048, value: grouping },
    { id: 8163, value: declaredMl },
    { id: 8205, value: String(template.shelfLifeDays) },
    { id: 22232, dictionaryId: template.customs.dictionaryId, value: template.customs.code + " — " + template.customs.name },
    { id: 23536, value: String(marking) },
  ];
  if (description) attributes.push({ id: 4191, value: description });
  const blockers = description ? [] : [{ category: "Description required", message: "Add a valid product description." }];
  return {
    templateVersion: template.version, shop: { id: shop.id, name: shop.name, code: shop.code },
    perfume: { id: perfume.id, name: perfume.name, gender: perfume.gender, originalBrand: perfume.brand?.name ?? null },
    volumeMl, variantId, marketplaceVolumeMl: declaredMl, offerId, title, categoryId: template.categoryId, typeId: template.typeId,
    ozonBrand: brand.name, grouping, ...config, currency: template.currency,
    dimensionUnit: template.dimensionUnit, weightUnit: template.weightUnit,
    shelfLifeDays: template.shelfLifeDays, customs: template.customs, marking,
    vatPolicy: template.vat, barcodePolicy: template.barcodePolicy, attributes,
    description: description || null, images: [], validation: { publishable: false, blockers },
  };
}

export async function prepareDrafts(db, shop, entry, perfumeId, volumes, description = "", staff) {
  if (!supportsDrafts(shop)) return failure("Unsupported shop", "Preparation is available for active Motive only.");
  if (!freshSnapshot(entry)) return failure("Stale coverage", "Refresh marketplace coverage before preparing cards.");
  const [initialCatalog, brands] = await Promise.all([readComparisonCatalog(db), readBrandNames(db)]);
  let catalog = initialCatalog;
  const perfume = catalog[1].find(p => p.id === perfumeId);
  if (!perfume?.name?.trim()) return failure("Missing information", "An active master fragrance with a name is required.");
  if (!["U", "M", "W"].includes(perfume.gender)) return failure("Missing information", "Master gender must be U, M or W.");
  const brand = template.genders?.[perfume.gender];
  if (!brand?.label || !brand.name || !brand.dictionaryId || !template.categoryId || !template.typeId ||
      !template.currency || !template.dimensionUnit || !template.weightUnit || !template.shelfLifeDays ||
      !template.customs?.dictionaryId || !template.customs.code || !template.customs.name ||
      template.marking !== true || !template.vat || !template.barcodePolicy || !template.version) {
    return failure("Missing configuration", "The Motive template or brand mapping is incomplete.");
  }
  if (catalog[1].some(p => p.id !== perfumeId && normalize(p.name) === normalize(perfume.name))) {
    return failure("Naming conflict", "Another active master has the same normalized name.");
  }
  let jobs = await entry.publications?.();
  const siblings = () => (jobs ?? []).filter(j => j.payload && processingJob(j, shop.id, perfume));
  function inspect(products) {
    const rows = publicationCoverage(shop.id, compareProducts(shop.id, products, ...catalog, null).rows, catalog, jobs);
    const item = fragranceWorkspace(catalog[1], rows).items.find(p => p.perfumeId === perfumeId);
    return { item, rows: rows.filter(r => !r.ignored && !r.removedFromSale && r.mapping?.perfumeId === perfumeId) };
  }
  const prior = inspect(entry.products).item;
  if (!volumes.some(v => prior.eligible.includes(v))) return failure("Mapping conflict", "No selected volume is confirmed missing.");
  const offers = new Map();
  const products = await fetchNonArchivedProducts(entry.client, undefined, shop.code, offers,
    awaitingPublicationSku(shop.id, jobs));
  // A SKU may first appear between the last shop sync and this fresh listing check.
  if (entry.reconcile) {
    const changed = await entry.reconcile(products, catalog, jobs, staff);
    jobs = await entry.publications();
    // The independent poller can finish a mapping during the marketplace read.
    const mappedDuringRead = jobs.some(j => j.shopId === shop.id && j.mapping === "verified" &&
      products.some(p => p.sku === j.sku && p.productId === j.productId) &&
      !catalog[0].some(m => m.shop_id === shop.id && m.sku === j.sku));
    if (changed || mappedDuringRead) {
      catalog = await readComparisonCatalog(db);
      entry.products = products;
      entry.comparison = compareProducts(shop.id, products, ...catalog, null);
      entry.lastSync = new Date().toISOString();
    }
  }
  const { item, rows } = inspect(products);
  if (item.status === "unknown" || !volumes.some(v => item.eligible.includes(v) && prior.eligible.includes(v))) {
    return failure("Mapping conflict", "Live coverage no longer confirms these volumes. Refresh and review SKU matching.");
  }
  const grouping = await readGrouping(entry.client, rows, brand, siblings(), item.status === "missing" ? perfume.name : null);
  if (!grouping) return failure("Mapping conflict", "Existing grouping, approval or declared volume is missing or inconsistent.");
  if (!perfume.brand?.name || [perfume.name, grouping].some(value => hasDesigner(value, [...brands, perfume.brand.name]))) {
    return failure("Identity review", "Check the master brand, name and existing grouping for designer references. Resolve manually.");
  }
  if (description) {
    const errors = validateDescription(description, perfume, [...brands, perfume.brand.name]);
    if (errors.length) return failure("Invalid description", errors.join(" "));
  }
  const keys = new Map();
  for (const [offer, source] of offers) keys.set(offerKey(offer), source);
  for (const job of siblings()) keys.set(offerKey(job.offerId), "accepted publication");
  const drafts = [], issues = [];
  for (const v of volumes) {
    const offerId = `${perfume.name} ${v}ml`;
    const variants = perfume.variants.filter(row => row.volume_ml === v);
    const collision = keys.get(offerKey(offerId));
    if (!prior.eligible.includes(v) || !item.eligible.includes(v)) {
      issues.push({ category: "Mapping conflict", message: `${v} ml is unregistered, listed or unresolved.` });
    } else if (collision) {
      issues.push({ category: "Duplicate Offer ID", message: `${v} ml conflicts with an ${collision} offer.` });
    } else if (!["price", "width", "height", "depth", "weight"].every(k => template.volumes?.[v]?.[k] > 0)) {
      issues.push({ category: "Missing configuration", message: `Incomplete template for ${v} ml.` });
    } else if (variants.length !== 1 || !marketplaceVolumeMl(v)) {
      issues.push({ category: "Mapping conflict", message: `${v} ml requires one variant with a valid declared quantity.` });
    } else {
      drafts.push(buildDraft(shop, perfume, brand, grouping, v, offerId, description, variants[0].id));
    }
  }
  if (!drafts.length) return { drafts, issues };
  const importPreview = await buildImportPreview(entry.client, drafts);
  drafts.forEach((draft, i) => {
    for (const check of [...importPreview.shared, ...importPreview.volumes[i].checks].filter(blocks))
      draft.validation.blockers.push({ category: check.status, message: check.message });
  });
  return { drafts, issues, importPreview };
}
