import { createSkuMatcher } from "./skuSuggestions.js";
const PAGE_SIZE = 1000;
const INFO_SIZE = 100;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function marketplaceId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === "string" && /^[1-9][0-9]*$/.test(value) ? value : null;
}

const missingSku = value => value == null || value === 0 || value === "0";

export async function fetchNonArchivedProducts(client, wait = sleep, shopCode, offers, awaitingSku) {
  async function post(path, payload) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await client.post(path, payload, { signal: AbortSignal.timeout(10000), redirect: "error" });
      } catch (error) {
        // The shared client includes the upstream status in its error text.
        const limited = /^Ozon API error for shop .* 429:/.test(error.message);
        if (!limited || attempt === 2) throw new Error(limited ? "Marketplace rate limit reached. Try again later." : "Marketplace retrieval failed.");
        await wait(1000 * 2 ** attempt);
      }
    }
  }
  async function readListings(visibility) {
    const listings = new Map();
    const cursors = new Set();
    let cursor = "";
    let total;
    for (;;) {
      const { result } = await post("/v3/product/list", { filter: { visibility }, last_id: cursor, limit: PAGE_SIZE });
      if (!Array.isArray(result?.items) || !Number.isSafeInteger(result.total) || result.total < 0 ||
          (total !== undefined && total !== result.total)) {
        throw new Error("Marketplace returned an incomplete or changing product list. Refresh again.");
      }
      total = result.total;
      for (const row of result.items) {
        const id = marketplaceId(row.product_id);
        if (!id || listings.has(id)) throw new Error("Marketplace pagination returned invalid or repeated products.");
        listings.set(id, row);
      }
      if (listings.size === total) break;
      const next = result.last_id;
      if (!result.items.length || listings.size > total || typeof next !== "string" || !next || cursors.has(next)) {
        throw new Error("Marketplace pagination ended before the reported total.");
      }
      cursors.add(next);
      cursor = next;
    }
    return listings;
  }

  const listings = await readListings("ALL");
  const removed = await readListings("REMOVED_FROM_SALE");

  if (offers) {
    // Include archived cards and offers without an assigned primary SKU.
    for (const [source, list] of [["active", listings], ["archived", await readListings("ARCHIVED")]]) {
      for (const row of list.values()) {
        const offer = marketplaceText(row.offer_id);
        if (!offer) throw new Error("Marketplace offer identity unavailable.");
        offers.set(offer, source);
      }
    }
  }
  const products = new Map();
  const ids = [...listings.keys()];
  for (let offset = 0; offset < ids.length; offset += INFO_SIZE) {
    const batch = ids.slice(offset, offset + INFO_SIZE);
    const { items } = await post("/v3/product/info/list", { product_id: batch });
    if (!Array.isArray(items)) throw new Error("Marketplace product details are unavailable.");
    const byId = new Map(items.map(item => [marketplaceId(item.id), item]));
    for (const id of batch) {
      const listing = listings.get(id);
      const info = byId.get(id);
      if (!info && awaitingSku?.(id, listing.offer_id)) continue;
      if (typeof info?.is_archived !== "boolean") {
        throw new Error("Marketplace archive status is incomplete. Refresh again.");
      }
      if (info.is_archived || info.is_autoarchived === true) continue;
      // Use the marketplace primary SKU, falling back to product info when absent.
      const source = missingSku(listing.sku) ? info.sku : listing.sku;
      const sku = marketplaceId(source);
      const offerId = marketplaceText(info.offer_id) ?? marketplaceText(listing.offer_id);
      if (offers && offerId && !offers.has(offerId)) offers.set(offerId, "active");
      const publicationRejected = !!info.statuses?.status_failed ||
        [info.statuses?.moderate_status, info.statuses?.validation_status].some(s => /fail|declin|reject|error|denied/i.test(s)) ||
        !!info.errors?.some(e => /^(error_level_)?error$/i.test(e.level));
      if (!sku) {
        if (!publicationRejected && missingSku(listing.sku) && missingSku(info.sku) &&
            listing.offer_id === offerId && awaitingSku?.(id, offerId)) continue;
        if (info.statuses?.is_created === false && missingSku(listing.sku) && missingSku(info.sku)
          && Array.isArray(info.sources) && info.sources.length === 0) {
          console.warn("Skipping uncreated Ozon product without a SKU", { shopCode, productId: id, offerId });
          continue;
        }
        throw new Error("Marketplace returned a missing or unsafe primary SKU.");
      }
      if (products.has(sku)) {
        products.get(sku).catalogCollision = true;
        continue;
      }
      products.set(sku, {
        ...productMetadata(info),
        ...(offers && { publicationRejected, pendingModeration: info.statuses?.is_created === true && !info.statuses.status_failed &&
          !!info.statuses.moderate_status && !/fail|declin|reject|error|denied/i.test(info.statuses.moderate_status) &&
          info.statuses.validation_status === "success" && !info.errors?.length,
          approved: info.statuses?.moderate_status === "approved" &&
          info.statuses.validation_status === "success" && !info.errors?.length }),
        sku, productId: id, name: marketplaceText(info.name) ?? "Product title unavailable",
        offerId,
        removedFromSale: removed.has(id),
        catalogCollision: false,
      });
    }
  }
  return [...products.values()];
}

const marketplaceText = value => typeof value === "string" ? value.trim() || null : null;

const httpsImage = value => typeof value === "string" && /^https:\/\//i.test(value) ? value : null;
const primaryImage = info => httpsImage(Array.isArray(info.primary_image) ? info.primary_image[0] : info.primary_image);

function productMetadata(info) {
  return {
    name: marketplaceText(info.name),
    offerId: marketplaceText(info.offer_id),
    imageUrl: primaryImage(info),
    productStatus: marketplaceText(info.statuses?.status_name) ?? marketplaceText(info.statuses?.status),
    statusDescription: marketplaceText(info.statuses?.status_description),
    isArchived: info.is_autoarchived === true ? true : typeof info.is_archived === "boolean" ? info.is_archived : null,
  };
}

export async function fetchSkuProductEvidence(client, sku) {
  if (!marketplaceId(sku)) return null;
  const { items } = await client.post("/v3/product/info/list", { sku: [sku] },
    { signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!Array.isArray(items)) throw new Error("Marketplace product details are unavailable.");
  const matches = items.filter(item => marketplaceId(item.sku) === sku
    || item.sources?.some(source => marketplaceId(source.sku) === sku));
  if (matches.length !== 1) return null;
  const product = matches[0];
  const productId = marketplaceId(product.id);
  const attributes = productId
    ? await fetchProductAttributes(client, productId, AbortSignal.timeout(5000)).catch(() => null)
    : null;
  return { ...productMetadata(product), sku, attributes };
}

// Ozon's perfume category defines 85 as Brand and 8163 as Volume (ml).
const brandAttribute = 85;
const volumeAttribute = 8163;

export async function fetchProductAttributesBatch(client, productIds, signal = AbortSignal.timeout(10000)) {
  const { result } = await client.post("/v4/product/info/attributes", {
    filter: { product_id: productIds, visibility: "ALL" }, limit: productIds.length,
  }, { signal, redirect: "error" });
  if (!Array.isArray(result)) throw new Error("Marketplace attributes are unavailable.");
  return new Map(result.map(item => {
    const values = attributeId => [...new Set((item.attributes?.find(row => row.id === attributeId)?.values ?? [])
      .map(row => marketplaceText(row.value)).filter(Boolean))];
    return [marketplaceId(item.id), { brands: values(brandAttribute), volumesMl: values(volumeAttribute) }];
  }));
}

export async function fetchProductAttributes(client, productId, signal) {
  const items = await fetchProductAttributesBatch(client, [productId], signal);
  return items.get(productId) ?? { brands: [], volumesMl: [] };
}

export const ignoreTable = "erp_ignored_marketplace_skus";

async function readPages(db, table, projection, activePerfumesOnly = false) {
  const rows = [];
  for (let start = 0; ; start += PAGE_SIZE) {
    const query = db.from(table).select(projection).order("id");
    const { data, error } = await (activePerfumesOnly ? query.eq("is_archived", false) : query)
      .range(start, start + PAGE_SIZE - 1);
    if (table === ignoreTable && ["42P01", "PGRST205"].includes(error?.code)) return null;
    if (error || !Array.isArray(data)) throw new Error("Internal catalog data is unavailable.");
    rows.push(...data);
    if (data.length < PAGE_SIZE) return rows;
  }
}

export async function readBrandNames(db) {
  return (await readPages(db, "brands", "id,name")).map(row => row.name);
}

export const readShops = db => readPages(db, "shops", "id,name,code,marketplace,is_active");
const eligible = mapping => mapping.is_active && !mapping.is_archived;
const groupKey = m => JSON.stringify([m.shop_id, m.perfume_id, m.volume_ml]);

export function suggestMatch(productName, perfumes) {
  return createSkuMatcher(perfumes)({ name: productName });
}

export function compareProducts(shopId, products, mappings, perfumes, detached = [], ignored = [], suggest = createSkuMatcher(perfumes)) {
  const bySku = new Map(mappings.map(row => [row.sku, row]));
  const groups = new Map();
  for (const mapping of mappings.filter(eligible)) {
    const key = groupKey(mapping);
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const reserved = new Map(detached.map(row => [row.sku, row]));
  const ignoredSkus = new Set((ignored ?? []).filter(row => row.shop_id === shopId).map(row => row.sku));
  const rows = products.map(product => {
    const found = bySku.get(product.sku);
    const reservation = reserved.get(product.sku);
    let status = "unmatched";
    if (product.catalogCollision) status = "catalogConflict";
    else if ((found ?? reservation) && (found ?? reservation).shop_id !== shopId) status = "otherShop";
    else if (found?.is_archived) status = "archived";
    else if (found && !found.is_active) status = "inactive";
    else if (found) status = groups.get(groupKey(found)) > 1 ? "ambiguous" : "matched";
    const mapping = found ? {
      perfumeId: found.perfume_id, perfumeName: found.perfume_variants?.perfumes?.name ?? null,
      shopName: found.shops?.name ?? null, volumeMl: found.volume_ml,
    } : null;
    return { ...product, status, mapping, ignored: ignoredSkus.has(product.sku),
      suggestion: status === "unmatched" ? suggest?.(product) ?? null : null };
  });
  const eligibleRows = rows.filter(row => !row.ignored && !row.removedFromSale);
  const matched = eligibleRows.filter(row => row.status === "matched").length;
  const unmatched = eligibleRows.filter(row => row.status === "unmatched").length;
  return {
    rows,
    stats: { total: eligibleRows.length, matched, unmatched, conflicts: eligibleRows.length - matched - unmatched,
      ignored: rows.filter(row => row.ignored).length,
      completion: eligibleRows.length ? Math.round(matched / eligibleRows.length * 10000) / 100 : 0 },
  };
}

// The initial reference assortment is shared by every Ozon shop.
export function referenceAssortment(perfumes) {
  return new Map(perfumes.filter(p => !p.is_archived).map(p => [p.id, p.variants]));
}

export const targetVolumes = [1, 3, 5, 10, 20, 30, 50];

function coverageEvidence(assortment, rows) {
  const evidence = new Map(Array.from(assortment.keys(), id => [id, { volumes: new Set(), conflicts: [] }]));
  const unassigned = [];
  let unresolvedSkus = 0;
  for (const row of rows ?? []) {
    if (row.removedFromSale || row.ignored) continue;
    const mapping = row.mapping;
    const item = evidence.get(mapping?.perfumeId);
    if (row.status === "matched" && mapping && !item) continue;
    if (row.status === "matched" && item && assortment.get(mapping.perfumeId).some(v => v.volume_ml === mapping.volumeMl)) {
      item.volumes.add(mapping.volumeMl);
      continue;
    }
    unresolvedSkus++;
    const conflict = { sku: row.sku, status: row.status === "matched" ? "invalidVariant" : row.status,
      volumeMl: mapping?.volumeMl ?? null };
    if (mapping && ["matched", "ambiguous", "inactive", "archived", "publicationPending"].includes(row.status)) {
      item?.conflicts.push(conflict);
    } else {
      unassigned.push(conflict);
    }
  }
  let listed = 0;
  let unknown = 0;
  for (const item of evidence.values()) {
    if (item.volumes.size || item.conflicts.some(c => c.status === "publicationPending")) {
      item.status = targetVolumes.every(v => item.volumes.has(v)) ? "complete" : "partial";
      listed++;
    } else if (!rows || unassigned.length || item.conflicts.length) {
      item.status = "unknown";
      unknown++;
    } else {
      item.status = "missing";
    }
  }
  const total = assortment.size;
  const coverage = { total, listed: rows ? listed : null, missing: rows ? total - listed - unknown : null,
    unknown, unresolvedSkus: rows ? unresolvedSkus : null };
  return { evidence, coverage, unassigned };
}

export function fragranceCoverage(assortment, rows) {
  return coverageEvidence(assortment, rows).coverage;
}

export function fragranceWorkspace(perfumes, rows) {
  const assortment = referenceAssortment(perfumes);
  const { evidence, coverage, unassigned } = coverageEvidence(assortment, rows);
  let potentialCards = 0;
  const items = perfumes.filter(p => evidence.has(p.id)).map(p => {
    const { volumes, conflicts, status } = evidence.get(p.id);
    const existing = [...volumes].sort((a, b) => a - b);
    const absent = targetVolumes.filter(v => !volumes.has(v));
    const unavailable = absent.filter(v => !p.variants.some(variant => variant.volume_ml === v));
    const unknownVolumes = absent.filter(v => status === "unknown" || unassigned.length || conflicts.some(c => c.volumeMl === v));
    const missing = absent.filter(v => !unknownVolumes.includes(v));
    const eligible = missing.filter(v => !unavailable.includes(v));
    potentialCards += eligible.length;
    const masters = (p.images ?? []).filter(i => i.image_type === "master" && i.image_url);
    return { perfumeId: p.id, name: p.name, brandId: p.brand?.id ?? null, brandName: p.brand?.name ?? null,
      imageUrl: (masters.find(i => i.is_primary) ?? masters[0])?.image_url ?? null,
      existing, missing, eligible, unavailable, unknownVolumes, status, conflicts };
  });
  return { coverage, targetVolumes, potentialCards: rows ? potentialCards : null, unassigned, items };
}

export const readActiveIds = db => readPages(db, "perfumes", "id:id::text", true);

export function readComparisonCatalog(db, includeImages = false) {
  return Promise.all([
    readPages(db, "shop_products", "id,sku,shop_id,perfume_id:perfume_id::text,volume_ml,is_active,is_archived,shops(name),perfume_variants(perfumes(name))"),
    readPages(db, "perfumes", "id:id::text,name,gender,fragrance_family,brand:brands(id,name),variants:perfume_variants(id:id::text,volume_ml)" +
      (includeImages ? ",images:perfume_images(image_type,image_url,is_primary)" : ""), true),
    readDetachedSkus(db),
    readIgnoredSkus(db),
  ]);
}

export async function readComparison(db, shopId, products) {
  const catalog = await readComparisonCatalog(db);
  return { ...compareProducts(shopId, products, ...catalog, null), perfumes: catalog[1], ignoreAvailable: catalog[3] !== null };
}

export const readDetachedSkus = db => readPages(db, "erp_unmatched_skus", "id,sku,shop_id");

export const readIgnoredSkus = db => readPages(db, ignoreTable, "id,shop_id,sku");
