const PAGE_SIZE = 1000;
const INFO_SIZE = 100;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function marketplaceId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === "string" && /^[1-9][0-9]*$/.test(value) ? value : null;
}

const missingSku = value => value == null || value === 0 || value === "0";

export async function fetchNonArchivedProducts(client, wait = sleep, shopCode) {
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
      if (typeof info?.is_archived !== "boolean") {
        throw new Error("Marketplace archive status is incomplete. Refresh again.");
      }
      if (info.is_archived || info.is_autoarchived === true) continue;
      // Use the marketplace primary SKU, falling back to product info when absent.
      const source = missingSku(listing.sku) ? info.sku : listing.sku;
      const sku = marketplaceId(source);
      const offerId = marketplaceText(info.offer_id) ?? marketplaceText(listing.offer_id);
      if (!sku) {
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

export const readShops = db => readPages(db, "shops", "id,name,code,marketplace,is_active");
const eligible = mapping => mapping.is_active && !mapping.is_archived;
const groupKey = m => JSON.stringify([m.shop_id, m.perfume_id, m.volume_ml]);
const normalize = value => value.trim().toLowerCase();

export function suggestMatch(productName, perfumes) {
  const normalized = normalize(productName);
  const amounts = [...new Set([...normalized.matchAll(/(?:^|[^\d.,])(\d+)\s*(?:мл|ml)(?=$|[^\p{L}])/giu)].map(match => Number(match[1])))];
  const words = value => normalize(value).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const title = " " + words(normalized) + " ";
  const candidates = perfumes.flatMap(perfume => {
    const name = words(perfume.name);
    if (name.length < 2 || !title.includes(" " + name + " ")) return [];
    const brand = perfume.brand?.name ? words(perfume.brand.name) : "";
    return [{ perfume, score: name.length + (brand && title.includes(" " + brand + " ") ? 1000 : 0) }];
  }).sort((a, b) => b.score - a.score);
  const best = candidates[0]?.score !== candidates[1]?.score ? candidates[0]?.perfume : undefined;
  const extractedVolume = amounts.length === 1 ? amounts[0] : null;
  const volumeMl = best?.variants?.some(row => row.volume_ml === extractedVolume) ? extractedVolume : null;
  return { perfumeId: best?.id ?? null, perfumeName: best?.name ?? null, brandName: best?.brand?.name ?? null, volumeMl, extractedVolume };
}

export function compareProducts(shopId, products, mappings, perfumes, detached = [], ignored = []) {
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
      suggestion: status === "unmatched" ? suggestMatch(product.name, perfumes) : null };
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

export function readComparisonCatalog(db) {
  return Promise.all([
    readPages(db, "shop_products", "id,sku,shop_id,perfume_id:perfume_id::text,volume_ml,is_active,is_archived,shops(name),perfume_variants(perfumes(name))"),
    readPages(db, "perfumes", "id:id::text,name,brand:brands(name),variants:perfume_variants(volume_ml)", true),
    readDetachedSkus(db),
    readIgnoredSkus(db),
  ]);
}

export async function readComparison(db, shopId, products) {
  const catalog = await readComparisonCatalog(db);
  return { ...compareProducts(shopId, products, ...catalog), ignoreAvailable: catalog[3] !== null };
}

export const readDetachedSkus = db => readPages(db, "erp_unmatched_skus", "id,sku,shop_id");

export const readIgnoredSkus = db => readPages(db, ignoreTable, "id,shop_id,sku");
