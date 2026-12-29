import { publicationHistory } from "./ozonPublicationJournal.js";
import { motiveId } from "./ozonPilot.js";
import { reconcilePublicationSkus } from "./ozonPublication.js";
import { registerPublication } from "./ozonPublicationRoutes.js";
import { registerStaging } from "./ozonStagingRoutes.js";
import { prepareInfographics } from "./prepareInfographics.js";
import { awaitingPublicationSku, freshSnapshot, prepareDrafts, supportsDrafts, publicationCoverage } from "./productDrafts.js";
import { createSkuMatcher } from "./skuSuggestions.js";
import { createOzonClient } from "../ozon/ozonClient.js";
import { bigint, createSku, errorSchema, maxId, object, skuFailure, skuText, standardErrors, text, uuid, volume } from "./erpSkuRoutes.js";
import { fragranceWorkspace, fragranceCoverage, referenceAssortment, readActiveIds, compareProducts, fetchNonArchivedProducts, fetchProductAttributes, fetchProductAttributesBatch, fetchSkuProductEvidence, ignoreTable, readIgnoredSkus, readComparison, readComparisonCatalog, readShops } from "./skuMatchingService.js";

const nullable = schema => ({ ...schema, nullable: true });
const array = items => ({ type: "array", items });
const count = { type: "integer", minimum: 0 };
const flag = { type: "boolean" };
const stamps = nullable({ ...text, format: "date-time" });
const status = { ...text, enum: ["matched", "unmatched", "otherShop", "inactive", "archived", "ambiguous", "catalogConflict"] };
const stats = object({ total: count, matched: count, unmatched: count, conflicts: count, ignored: count, completion: { type: "number" } });
const coverageSchema = object({ total: count, listed: nullable(count), missing: nullable(count),
  unknown: count, unresolvedSkus: nullable(count) });
const conflicts = array(object({ sku: skuText, status: text, volumeMl: nullable(volume) }));
const shopSchema = object({
  id: uuid, name: text, marketplace: text, is_active: flag,
  state: { ...text, enum: ["notSynced", "syncing", "ready", "error", "unsupported"] },
  coverage: nullable(coverageSchema),
  lastSync: stamps, stats: nullable(stats), message: nullable(text),
});
const candidate = { perfumeId: nullable(bigint), perfumeName: nullable(text), brandId: nullable(uuid), brandName: nullable(text) };
const suggestion = object({ ...candidate, extractedPerfumeName: nullable(text), volumeMl: nullable(volume), extractedVolume: nullable({ type: "number" }),
  registeredVariant: nullable(object({ id: bigint, volumeMl: volume })), alternatives: array(object(candidate)),
  confidence: { ...text, enum: ["exact", "possible", "partial", "none"] }, warnings: array(text), evidence: array(text) });
const attributes = object({ brands: array(text), volumesMl: array(text) });
const row = object({
  sku: skuText, name: text, offerId: nullable(text), imageUrl: nullable(text),
  status, suggestion: nullable(suggestion), productStatus: nullable(text), statusDescription: nullable(text),
  removedFromSale: flag, ignored: flag, attributes: nullable(attributes),
  mapping: nullable(object({ perfumeId: bigint, perfumeName: nullable(text), shopName: nullable(text), volumeMl: volume })),
});
const batchRecord = object({ sku: skuText, perfume_id: bigint, volume_ml: volume });
const batchResult = object({ sku: skuText, status: { ...text, enum: ["registered", "alreadyRegistered", "conflict", "error"] },
  code: nullable(text), message: nullable(text), mappingId: nullable(uuid) });

export default async function erpMatchingRoutes(fastify, { db, ozonFactory = createOzonClient, registerRefresh, staging }) {
  const snapshots = new Map();
  let queue = Promise.resolve();
  let comparisonRevision = 0;

  async function refreshComparisons() {
    const revision = ++comparisonRevision;
    const ready = [...snapshots].filter(([, entry]) => entry.state === "ready");
    if (!ready.length) return;
    const catalog = await readComparisonCatalog(db);
    if (revision !== comparisonRevision) return;
    for (const [shopId, entry] of ready) {
      if (snapshots.get(shopId) === entry) {
        entry.comparison = compareProducts(shopId, entry.products, ...catalog, null);
      }
    }
  }

  registerRefresh?.(refreshComparisons);

  function summary(shop, coverage = null, comparison) {
    const data = snapshots.get(shop.id);
    const supported = shop.marketplace.toLowerCase() === "ozon";
    return {
      id: shop.id, name: shop.name, marketplace: shop.marketplace, is_active: shop.is_active,
      state: supported ? data?.state ?? "notSynced" : "unsupported",
      coverage,
      lastSync: data?.lastSync ?? null,
      stats: data?.state === "ready" ? (comparison ?? data.comparison).stats : null,
      message: supported ? data?.message ?? null : "No marketplace reader is configured for this shop.",
    };
  }

  function start(shop, staff) {
    const previous = snapshots.get(shop.id);
    if (shop.marketplace.toLowerCase() !== "ozon" || previous?.state === "syncing") return;
    const entry = { state: "syncing", lastSync: previous?.lastSync ?? null };
    if (shop.id === motiveId) {
      entry.publications = () => publicationHistory().catch(() => []);
      entry.reconcile = async (products, catalog, jobs, actor) => {
        if (snapshots.get(shop.id) !== entry || !jobs.length) return false;
        return reconcilePublicationSkus({ db, log: fastify.log }, shop, actor, entry.client, products, catalog, jobs);
      };
    }
    snapshots.set(shop.id, entry);
    queue = queue.then(async () => {
      try {
        let client;
        try { client = ozonFactory(shop.code); } catch { throw new Error("Marketplace credentials are unavailable for this shop."); }
        const jobs = await entry.publications?.();
        const products = await fetchNonArchivedProducts(client, undefined, shop.code, undefined, awaitingPublicationSku(shop.id, jobs));
        entry.client = client;
        let catalog = await readComparisonCatalog(db);
        if (jobs?.length && await entry.reconcile(products, catalog, jobs, staff))
          catalog = await readComparisonCatalog(db);
        const { stats } = compareProducts(shop.id, products, ...catalog, null);
        Object.assign(entry, { state: "ready", lastSync: new Date().toISOString(), products, comparison: { stats }, client });
      } catch (error) {
        const safe = /^(Marketplace |Internal catalog data )/.test(error.message);
        Object.assign(entry, { state: "error", message: safe ? error.message : "Shop synchronization failed." });
      }
    });
  }

  function route(method, url, summary, schema, handler) {
    fastify.route({
      method, url, schema: {
        tags: ["ERP"], summary, security: [{ erpBearer: [] }], ...schema,
        response: { ...standardErrors, ...schema.response },
      },
      async preValidation(request, reply) {
        if ((url.endsWith("/drafts") || url.endsWith("/infographics")) && (typeof request.body?.perfumeId !== "string" ||
            !Array.isArray(request.body.volumes) || !request.body.volumes.every(Number.isInteger))) {
          return reply.code(400).send({ code: "ERP_INVALID_VOLUMES", message: "Use a string perfume ID and integer volumes." });
        }
        const records = request.body?.records;
        if (Array.isArray(records) && records.some(record => typeof record?.sku !== "string" || typeof record?.perfume_id !== "string")) {
          return reply.code(400).send({ code: "ERP_INVALID_IDENTIFIERS", message: "Send SKUs and perfume identifiers as strings." });
        }
      },
      async handler(request, reply) {
        try { return await handler(request, reply); }
        catch { return reply.code(503).send({ code: "ERP_MATCHING_UNAVAILABLE", message: "Marketplace matching is temporarily unavailable." }); }
      },
    });
  }

  route("GET", "/marketplaces/shops", "List marketplace shop synchronization status", {
    response: { 200: array(shopSchema) },
  }, async () => {
    const shops = await readShops(db);
    const ready = shops.some(shop => snapshots.get(shop.id)?.state === "ready");
    const catalog = ready ? await readComparisonCatalog(db) : null;
    const assortment = referenceAssortment(catalog ? catalog[1] : await readActiveIds(db));
    const jobs = await snapshots.get(motiveId)?.publications?.();
    return shops.map(shop => {
      const entry = snapshots.get(shop.id);
      const comparison = catalog && entry?.state === "ready"
        ? compareProducts(shop.id, entry.products, ...catalog, null) : null;
      const rows = comparison && publicationCoverage(shop.id, comparison.rows, catalog, jobs);
      return summary(shop, fragranceCoverage(assortment, rows), comparison);
    });
  });

  route("POST", "/marketplaces/sync", "Queue marketplace sync and reconcile authorized publication mappings", {
    description: "Queues one shop or all Ozon shops. Poll the shop list for completion. Counts are published only after fetching every product page and checking product archive status.",
    body: object({ shopId: uuid }, []), response: { 202: array(shopSchema) },
  }, async ({ body, erpStaff }, reply) => {
    const shops = await readShops(db);
    const targets = body.shopId ? shops.filter(s => s.id === body.shopId) : shops;
    if (!targets.length && body.shopId) return reply.code(404).send({ code: "ERP_SHOP_NOT_FOUND", message: "Shop not found." });
    for (const shop of targets) start(shop, erpStaff);
    return reply.code(202).send(shops.map(shop => summary(shop)));
  });

  const params = object({ shopId: uuid });
  const issue = object({ category: text, message: text });
  const draft = object({
    templateVersion: count, shop: object({ id: uuid, name: text, code: text }),
    perfume: object({ id: bigint, name: text, gender: text, originalBrand: nullable(text) }),
    volumeMl: volume, offerId: text, title: text, categoryId: count, typeId: count, ozonBrand: text, grouping: text,
    price: count, currency: text, width: count, height: count, depth: count, weight: count,
    dimensionUnit: text, weightUnit: text, shelfLifeDays: count,
    customs: object({ code: text, name: text, dictionaryId: count }), marking: flag,
    vatPolicy: text, barcodePolicy: text, attributes: array(object({ id: count, dictionaryId: count, value: text }, ["id", "value"])),
    description: nullable(text), images: array(text), validation: object({ publishable: flag, blockers: array(issue) }),
  });
  const checks = array(object({ status: text, message: text }));
  const wireItem = object({
    offer_id: text, name: text, description_category_id: count, type_id: count, price: text, vat: text, currency_code: text,
    width: count, height: count, depth: count, dimension_unit: text, weight: count, weight_unit: text,
    primary_image: text, images: array(text),
    attributes: array(object({ complex_id: count, id: count,
      values: array(object({ dictionary_value_id: count, value: text }, ["value"])) })),
  }, ["offer_id", "name", "attributes"]);
  const importPreview = object({ publishable: flag, shared: checks, volumes: array(object({ volumeMl: volume, checks })),
    payload: object({ items: array(wireItem) }) });
  route("POST", "/marketplaces/shops/:shopId/drafts", "Prepare temporary product previews without importing", {
    params, body: object({ perfumeId: bigint, volumes: { ...array(volume), minItems: 1, maxItems: 7, uniqueItems: true },
      description: { ...text, maxLength: 4000 } }, ["perfumeId", "volumes"]),
    response: { 200: object({ drafts: array(draft), issues: array(issue), importPreview }, ["drafts", "issues"]) },
  }, async ({ params, body, erpStaff }, reply) => {
    const shop = (await readShops(db)).find(s => s.id === params.shopId);
    if (!shop) return reply.code(404).send({ code: "ERP_SHOP_NOT_FOUND", message: "Shop not found." });
    const entry = snapshots.get(shop.id);
    const result = await prepareDrafts(db, shop, entry, body.perfumeId, body.volumes, body.description, erpStaff);
    if (result.drafts.length && (entry !== snapshots.get(shop.id) || !freshSnapshot(entry))) {
      return { drafts: [], issues: [{ category: "Stale coverage", message: "Coverage changed. Refresh and try again." }] };
    }
    return result;
  });

  registerPublication(route, { server: fastify, log: fastify.log, db, snapshots, staging, ozonFactory, async refreshCoverage(job, staff) {
    const entry = snapshots.get(job.shopId);
    if (!entry?.client) return false;
    const jobs = await entry.publications?.();
    const products = await fetchNonArchivedProducts(entry.client, undefined, "motive", undefined, awaitingPublicationSku(job.shopId, jobs));
    if (snapshots.get(job.shopId) !== entry || !products.some(p => p.sku === job.sku && p.productId === job.productId))
      return false;
    if (jobs?.length) await entry.reconcile(products, await readComparisonCatalog(db), jobs, staff);
    if (snapshots.get(job.shopId) !== entry) return false;
    entry.products = products;
    entry.lastSync = new Date().toISOString();
    await refreshComparisons();
    return true;
  } });
  if (staging) registerStaging(route, staging);
  let composing = false;
  route("POST", "/marketplaces/shops/:shopId/infographics", "Prepare private Motive review galleries", {
    params, body: object({ perfumeId: bigint, volumes: { ...array(volume), minItems: 1, maxItems: 7, uniqueItems: true },
      previousJobId: uuid, separateVolumes: flag }, ["perfumeId", "volumes"]),
  }, async ({ params, body, erpStaff }, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (composing) return reply.code(409).send({ code: "ERP_IMAGE_BUSY", message: "Image preparation in progress. Retry shortly." });
    composing = true;
    try {
      const shop = (await readShops(db)).find(s => s.id === params.shopId);
      if (!shop) return reply.code(404).send({ code: "ERP_SHOP_NOT_FOUND", message: "Shop not found." });
      const entry = snapshots.get(shop.id);
      const checked = await prepareDrafts(db, shop, entry, body.perfumeId, body.volumes, "", erpStaff);
      const current = () => entry === snapshots.get(shop.id) && freshSnapshot(entry);
      if (checked.drafts.length !== body.volumes.length || !current())
        return { publishable: false, errors: checked.issues.length ? checked.issues.map(i => i.message) : ["Refresh coverage and prepare again."] };
      const result = await prepareInfographics(db, checked.drafts);
      if (!current()) return { publishable: false, errors: ["Coverage changed. Prepare drafts again."] };
      if (staging && result.variants.some(v => v.valid)) {
        try {
          if (body.separateVolumes) {
            for (const variant of result.variants.filter(v => v.valid))
              variant.staging = await staging.generate({ ...result, variants: [variant] }, erpStaff.id);
          } else result.staging = await staging.generate(result, erpStaff.id, body.previousJobId);
        } catch {
          result.warnings.push("Local temporary storage failed. Regenerate before staging.");
        }
      }
      return result;
    } finally { composing = false; }
  });

  route("GET", "/marketplaces/shops/:shopId/coverage", "Inspect fragrance and volume coverage", {
    params,
    response: { 200: object({ canPrepare: flag, lastSync: stamps, coverage: coverageSchema, targetVolumes: array(volume),
      potentialCards: nullable(count), unassigned: conflicts, items: array(object({
        perfumeId: bigint, name: text, brandId: nullable(uuid), brandName: nullable(text), imageUrl: nullable(text),
        existing: array(volume), missing: array(volume), eligible: array(volume), unavailable: array(volume),
        unknownVolumes: array(volume), status: text, conflicts,
      })) }) },
  }, async ({ params }, reply) => {
    const shop = (await readShops(db)).find(s => s.id === params.shopId && s.marketplace.toLowerCase() === "ozon");
    if (!shop) return reply.code(404).send({ code: "ERP_SHOP_NOT_FOUND", message: "Shop not found." });
    const catalog = await readComparisonCatalog(db, true);
    const entry = snapshots.get(shop.id);
    const rows = entry?.state === "ready" ? publicationCoverage(shop.id,
      compareProducts(shop.id, entry.products, ...catalog, null).rows, catalog, await entry.publications?.()) : null;
    return { canPrepare: supportsDrafts(shop), lastSync: entry?.lastSync ?? null, ...fragranceWorkspace(catalog[1], rows) };
  });

  route("GET", "/marketplaces/shops/:shopId/matching", "Get matching results for the last marketplace sync using the current catalog", {
    params,
    description: "Includes non-archived Ozon products, including products without stock.",
    querystring: object({
      page: { type: "integer", minimum: 1, default: 1 },
      pageSize: { type: "integer", minimum: 1, maximum: 100, default: 25 },
      status: { ...status, enum: [...status.enum, "conflicts", "ignored"] },
      sale: { ...text, enum: ["eligible", "removed"], default: "eligible" },
      includeAttributes: flag,
      q: { ...text, maxLength: 100 },
    }, []),
    response: { 200: object({ items: array(row), total: count, stats, ignoreAvailable: flag, lastSync: stamps, page: count, pageSize: count }),
      404: errorSchema("Shop not found") },
  }, async ({ params, query }, reply) => {
    const entry = snapshots.get(params.shopId);
    const ready = entry?.state === "ready";
    if (!ready && !(await readShops(db)).some(shop => shop.id === params.shopId)) {
      return reply.code(404).send({ code: "ERP_SHOP_NOT_FOUND", message: "Shop not found." });
    }
    const term = query.q?.trim().toLowerCase();
    const comparison = await readComparison(db, params.shopId, ready ? entry.products : []);
    const rows = comparison.rows.filter(item => {
      const inStatus = query.status === "ignored" ? item.ignored : !item.ignored &&
        (!query.status || (query.status === "conflicts"
          ? !["matched", "unmatched"].includes(item.status) : item.status === query.status));
      const inSale = query.status === "ignored" || Boolean(item.removedFromSale) === (query.sale === "removed");
      return inStatus && inSale && (!term || [item.name, item.sku, item.offerId].some(value => value?.toLowerCase().includes(term)));
    });
    const offset = (query.page - 1) * query.pageSize;
    const page = rows.slice(offset, offset + query.pageSize);
    const productIds = [...new Set(page.filter(item => !item.catalogCollision).map(item => item.productId))];
    const enrichment = ready && query.includeAttributes && productIds.length
      ? await fetchProductAttributesBatch(entry.client, productIds, AbortSignal.timeout(5000)).catch(() => null)
      : null;
    const suggest = page.some(item => item.status === "unmatched")
      ? createSkuMatcher(comparison.perfumes) : null;
    const items = page.map(item => {
      const attributes = enrichment?.get(item.productId) ?? null;
      return { ...item, attributes, suggestion: item.status === "unmatched" ? suggest({ ...item, attributes }) : null };
    });
    return { items, total: rows.length, stats: comparison.stats, ignoreAvailable: comparison.ignoreAvailable,
      lastSync: ready ? entry.lastSync : null, page: query.page, pageSize: query.pageSize };
  });

  route("GET", "/marketplaces/shops/:shopId/matching/:sku/attributes", "Get Ozon brand and volume attributes", {
    params: object({ shopId: uuid, sku: skuText }),
    response: { 200: object({ brands: array(text), volumesMl: array(text) }) },
  }, async ({ params }, reply) => {
    const entry = snapshots.get(params.shopId);
    const product = entry?.state === "ready" && entry.products.find(row => row.sku === params.sku);
    if (!product || product.catalogCollision) {
      return reply.code(404).send({ code: "ERP_SKU_SCOPE", message: "This SKU is unavailable in the current shop snapshot." });
    }
    return fetchProductAttributes(entry.client, product.productId);
  });

  route("GET", "/marketplaces/shops/:shopId/products/:sku", "Read current Ozon product evidence for a shop SKU", {
    params: object({ shopId: uuid, sku: skuText }),
    response: { 200: object({
      sku: skuText, name: nullable(text), offerId: nullable(text), imageUrl: nullable(text),
      productStatus: nullable(text), statusDescription: nullable(text), isArchived: nullable(flag),
      attributes: nullable(object({ brands: array(text), volumesMl: array(text) })),
    }) },
  }, async ({ params }, reply) => {
    const shop = (await readShops(db)).find(item => item.id === params.shopId);
    if (!shop || shop.marketplace.toLowerCase() !== "ozon") {
      return reply.code(404).send({ code: "ERP_SHOP_NOT_FOUND", message: "Ozon shop not found." });
    }
    const evidence = await fetchSkuProductEvidence(ozonFactory(shop.code), params.sku);
    return evidence ?? reply.code(404).send({ code: "ERP_OZON_PRODUCT_NOT_FOUND", message: "Ozon product unavailable." });
  });

  route("PUT", "/marketplaces/shops/:shopId/ignored/:sku", "Set an ERP queue exclusion", {
    params: object({ shopId: uuid, sku: skuText }),
    body: object({ ignored: flag }),
    response: { 200: object({ ignored: flag }) },
  }, async ({ params, body }, reply) => {
    const entry = snapshots.get(params.shopId);
    if (entry?.state !== "ready" || !entry.products.some(row => row.sku === params.sku)) {
      return reply.code(409).send({ code: "ERP_SYNC_REQUIRED", message: "Refresh this shop to update its queue." });
    }
    const table = db.from(ignoreTable);
    const { error } = await (body.ignored
      ? table.upsert({ shop_id: params.shopId, sku: params.sku }, { onConflict: "shop_id,sku", ignoreDuplicates: true })
      : table.delete().eq("shop_id", params.shopId).eq("sku", params.sku));
    if (error) {
      return reply.code(503).send({ code: "ERP_MATCHING_UNAVAILABLE", message: "Could not save this queue preference." });
    }
    try { await refreshComparisons(); }
    catch { /* The preference is already persisted. The matching read can retry. */ }
    return { ignored: body.ignored };
  });

  route("POST", "/marketplaces/shops/:shopId/mappings/batch", "Register explicitly approved internal mappings", {
    description: "Accepts non-archived SKUs from the current shop snapshot. Each row commits independently and conflicts preserve existing mappings.",
    params, body: object({ records: { ...array(batchRecord), minItems: 1, maxItems: 50 } }),
    response: { 200: object({ results: array(batchResult), comparisonRefreshed: flag }) },
  }, async ({ params, body }, reply) => {
    const entry = snapshots.get(params.shopId);
    if (body.records.some(record => BigInt(record.perfume_id) > maxId) ||
        new Set(body.records.map(record => record.sku.trim())).size !== body.records.length) {
      return reply.code(400).send({ code: "ERP_INVALID_BATCH", message: "Use valid perfume IDs and include each SKU once." });
    }
    const scope = new Map((entry?.state === "ready" ? entry.products : []).map(product => [product.sku, product]));
    const ignored = new Set((await readIgnoredSkus(db) ?? []).filter(row => row.shop_id === params.shopId).map(row => row.sku));
    const results = [];
    for (const record of body.records) {
      const sku = record.sku.trim();
      if (!scope.has(sku) || scope.get(sku).catalogCollision) {
        results.push({ sku, status: "conflict", code: "ERP_SKU_SCOPE", message: "This SKU is outside the shop snapshot or is duplicated in the marketplace.", mappingId: null });
        continue;
      }
      if (ignored.has(sku)) {
        results.push({ sku, status: "conflict", code: "ERP_SKU_IGNORED", message: "Restore this SKU to the queue before linking it.", mappingId: null });
        continue;
      }
      let outcome;
      try { outcome = await createSku(db, record.perfume_id, { ...record, shop_id: params.shopId }, true); }
      catch { outcome = { error: {} }; }
      if (outcome.data && !outcome.error) {
        results.push({ sku, status: outcome.data.replayed ? "alreadyRegistered" : "registered", code: null, message: null, mappingId: outcome.data.id });
      } else {
        const [status, code, message] = skuFailure(outcome.error);
        results.push({ sku, status: status < 500 ? "conflict" : "error", code, message, mappingId: null });
      }
    }
    let comparisonRefreshed = false;
    try {
      await refreshComparisons();
      comparisonRefreshed = true;
    } catch {
      // Keep per-record results authoritative even when the comparison refresh fails.
    }
    return { results, comparisonRefreshed };
  });
}
