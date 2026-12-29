import { registeredVolumeMl, sampleExempt } from "./motiveTemplate.js";
import { raspiv } from "./motiveRegistry.js";
export const fiveOffer = "Fruits of the Musk 5ml";
export const fiveDescription = "Fruits of the Musk — цветочно-фруктовый аромат унисекс. Сочная фруктовая сладость здесь сочетается с мягкостью цветов. Вместе они создают ощущение свежести и оставляют на коже нежное, чуть бархатистое звучание. Для повседневного ношения начните с одного распыления на запястье и дайте аромату раскрыться в тепле кожи.";
export const fiveGtin = "04620613293376";
export const certificateId = 6350944;
export const registration = "ЕАЭС N RU Д-RU.РА10.В.22610/26";
const raspivCertificateId = 6329510;
const sourceSku = "3169689806";
export const extraMethods = ["/v1/product/marking/info/list", "/v1/product/marking/gtin/add",
  "/v1/product/certificate/info", "/v1/product/certificate/bind", "/v2/product/certificate/products/list", "/v3/product/list"];

async function marking(post, sku, allowPending = false) {
  const { response } = await post(extraMethods[0], { skus: [sku], limit: 1 });
  if (allowPending && Array.isArray(response) && !response.length) return null;
  if (response?.length !== 1 || String(response[0].sku) !== sku || !Array.isArray(response[0].gtins))
    throw Error("Marking record unavailable");
  return response[0].gtins;
}

export async function declaration(post, expectedId = certificateId) {
  const { result: cert } = await post(extraMethods[2], { certificate_number: registration });
  if (cert?.certificate_id !== expectedId || cert.certificate_number !== registration ||
      cert.type_code !== "declaration" || cert.status_code !== "approved" ||
      !(Date.parse(cert.issue_date) <= Date.now() && Date.parse(cert.expire_date) > Date.now()))
    throw Error("Declaration unavailable");
  return cert.expire_date;
}

async function certificateProducts(post, id) {
  const seen = new Set(), products = [];
  let total, last;
  do {
    const page = await post(extraMethods[4], { certificate_id: id, limit: 1000, ...(last ? { last_id: last } : {}) });
    total ??= page.total;
    if (!Number.isSafeInteger(total) || total < 0 || total !== page.total || !Array.isArray(page.products) ||
        (!page.products.length && products.length < total)) throw Error("Incomplete certificate list");
    for (const row of page.products) {
      const sku = Number(row.sku);
      if (!Number.isSafeInteger(sku) || sku <= 0 || seen.has(sku)) throw Error("Invalid certificate SKU");
      seen.add(sku);
      products.push(row);
      last = sku;
    }
  } while (products.length < total);
  if (products.length !== total) throw Error("Inconsistent certificate list");
  return products;
}

export async function fiveChecks(db, snapshots, post) {
  const source = snapshots.get(raspiv)?.client;
  if (!source) throw Error("Refresh Raspiv");
  const { data, error } = await db.from("product_gtins")
    .select("gtin,source_sku,source_shop_id,source_offer_id,verification_status,perfume_variants(perfume_id,volume_ml)")
    .eq("perfume_variant_id", 185).maybeSingle();
  if (error || data?.gtin !== fiveGtin || data.source_shop_id !== raspiv || data.source_sku !== sourceSku ||
      data.source_offer_id !== "Fruits Of The Musk 5ml" || data.perfume_variants?.perfume_id !== 27 ||
      data.perfume_variants.volume_ml !== 5 || !["source_matched","verified"].includes(data.verification_status))
    throw Error("Registry mismatch");
  const mapping = await db.from("shop_products").select("perfume_id,volume_ml")
    .eq("shop_id", raspiv).eq("sku", sourceSku).eq("is_active", true).eq("is_archived", false).maybeSingle();
  if (mapping.error || mapping.data?.perfume_id !== 27 || mapping.data.volume_ml !== 5) throw Error("Source mapping changed");
  return checkDocumentation({ sourceSku, sourceOffer: data.source_offer_id, gtin: fiveGtin },
    5, fiveOffer, source, post, true);
}

export async function checkDocumentation(entry, volume, offer, source, post, historical = false) {
  const { sourceSku, sourceOffer, gtin } = entry;
  for (const visibility of ["ALL","ARCHIVED"]) {
    const { result } = await post("/v3/product/list", { filter: { visibility, offer_id: [offer] }, limit: 1 });
    if (result?.total !== 0 || result.items?.length !== 0) throw Error("Offer collision.");
  }
  const expires = await declaration(post);
  if (!historical && expires.slice(0,10) !== "2031-10-29") throw Error("Declaration expiry mismatch.");
  if (!historical && entry.gtinPending === true && gtin === null && !sampleExempt(volume))
    return { ...entry, certificateId, registration, expires, sourceAssociation: "unavailable" };
  if (sampleExempt(volume) && entry.markingExempt && gtin === null)
    return { ...entry, certificateId, registration, expires, sourceAssociation: "not applicable" };
  if (!source) throw Error("Refresh Raspiv.");
  const read = (path, body) => source.post(path, body, { signal: AbortSignal.timeout(15000), redirect: "error" });
  const { result } = await read("/v4/product/info/attributes", { filter: { sku: [sourceSku], visibility: "ALL" }, limit: 1 });
  const values = result?.[0]?.attributes?.filter(a => a.id === 8163).flatMap(a => a.values);
  if (result?.length !== 1 || String(result[0].sku) !== sourceSku)
    throw Error("Raspiv did not return the exact registered SKU.");
  if (result[0].offer_id !== sourceOffer) throw Error("Raspiv Offer ID differs from the registry for SKU " + sourceSku + ".");
  if (values?.length !== 1 || registeredVolumeMl(values[0].value) !== volume)
    throw Error("Raspiv attribute 8163 does not match the registered " + volume + " ml variant.");
  const codes = await marking(read, sourceSku);
  if (codes.length !== 1 || codes[0].gtin !== gtin) throw Error("Raspiv SKU " + sourceSku + " does not have the single registered GTIN.");
  if (!historical && !await clearIndex(post, gtin, undefined, true)) throw Error("Motive marking index scan was incomplete.");
  if (await declaration(read, raspivCertificateId) !== expires)
    throw Error("Declaration expiry mismatch.");
  const rows = (await certificateProducts(read, raspivCertificateId))
    .filter(p => String(p.sku) === sourceSku || p.offer_id === sourceOffer);
  if ((historical || rows.length) && (rows.length !== 1 || String(rows[0].sku) !== sourceSku ||
      rows[0].offer_id !== sourceOffer || rows[0].status !== "approved")) throw Error("Conflicting Raspiv declaration.");
  return { ...entry, raspivCertificateId, certificateId, registration, expires, sourceAssociation: rows[0]?.status ?? "unavailable" };
}

// A newly created SKU may be absent from the marking index. Before an
// add-only request, require a complete scan plus the approved SKU binding.
async function absentFromMarkingIndex(post, job) {
  if (job.bindingStatus !== "approved" || job.certificateId !== certificateId ||
      job.moderation !== "approved" || job.barcode !== "verified" || !job.taskId || !job.created) return false;
  return clearIndex(post, job.identity ? job.identity.gtin : fiveGtin, job.sku);
}

async function clearIndex(post, gtin, excludedSku, preflight = false) {
  const seen = new Set();
  let cursor = "";
  do {
    const page = await post(extraMethods[0], { cursor, limit: 300 });
    if (!Array.isArray(page.response) || (!page.response.length && page.cursor) || typeof page.cursor !== "string") return false;
    for (const row of page.response) {
      const sku = String(row.sku);
      if (!/^[1-9]\d*$/.test(sku) || sku === excludedSku || seen.has(sku) || !Array.isArray(row.gtins)) return false;
      if (row.gtins.some(g => g.gtin === gtin)) {
        if (preflight) throw Error("Motive SKU " + sku + " already has this GTIN. Reconcile the existing product.");
        return false;
      }
      seen.add(sku);
    }
    cursor = page.cursor;
  } while (cursor && seen.size < 10000);
  return !cursor && seen.size > 0;
}

// Persist attempts before transmission. Recovery only reads back an uncertain write.
export async function reconcileDeclaration(job, post, persist) {
  const offer = job.identity?.offer ?? fiveOffer;
  if (job.offerId !== offer || (!job.identity && job.volume !== 5) || !Number.isSafeInteger(Number(job.sku)) || Number(job.sku) <= 0 ||
      job.sku === "6805728412" || job.productId === "7507437754")
    throw Error("Unexpected SKU");
  const expires = await declaration(post);
  if (job.identity && (job.identity.expires !== expires || job.identity.certificateId !== certificateId))
    throw Error("Declaration changed.");
  job.certificateId = certificateId;
  async function association() {
    const products = await certificateProducts(post, certificateId);
    const rows = products.filter(p => String(p.sku) === job.sku || p.offer_id === offer);
    if (!rows.length) return null;
    if (rows.length !== 1 || rows[0].offer_id !== offer || String(rows[0].sku) !== job.sku || !rows[0].status)
      throw Error("Certificate SKU mismatch");
    return rows[0].status;
  }
  let status = await association();
  if (!status && !job.bindingAttempted && !job.bindingStatus) {
    if (job.retryAt > Date.now()) return false;
    job.bindingAttempted = true;
    job.bindingAttemptedAt = new Date().toISOString();
    await persist();
    try {
      const result = await post(extraMethods[3], { certificate_id: certificateId, skus: [job.sku] });
      if (result?.errors?.length || result?.error) throw Error(JSON.stringify(result.errors ?? result.error));
      if (result?.result === false) throw Error("Ozon declined the certificate binding request.");
      if (result?.result === true) job.bindingAcceptedAt = new Date().toISOString();
    } catch (error) {
      const message = String(error.message);
      job.bindingError = /bearer|api[-_ ]?key|token|secret|authorization/i.test(message)
        ? "Certificate binding failed. Sensitive response withheld." : message.slice(0,500);
      await persist();
      return false;
    }
    await persist();
    status = await association();
  }
  job.bindingStatus = status ?? "unconfirmed";
  if (status) delete job.bindingError;
  await persist();
  return status === "approved";
}


export async function reconcileMarking(job, post, persist, registeredGtin, previouslyApproved) {
  const gtin = job.identity ? job.identity.gtin : fiveGtin;
  const exempt = sampleExempt(job.volume) && job.identity?.markingExempt === true && gtin === null;
  const manual = job.identity?.gtinPending === true && gtin === null && !sampleExempt(job.volume);
  let verified = exempt;
  if (manual) {
    // No GTIN write was authorized for this payload. Only accept exact manual readback.
    job.manualGtinVerified = false;
    if (registeredGtin) {
      const codes = await marking(post, job.sku, true);
      verified = codes?.length === 1 && codes[0].gtin === registeredGtin;
      if (verified) {
        job.gtin = registeredGtin;
        job.manualGtinVerified = true;
      }
    }
  } else if (!exempt) {
    if (!gtin) throw Error("Missing reviewed GTIN.");
    let codes = await marking(post, job.sku, true);
    if (job.identity && codes?.length === 0 && !job.gtinAttempted && !await clearIndex(post, gtin))
      return false;
    if (!job.gtinAttempted && !job.gtin && (codes?.length === 0 ||
        (codes === null && previouslyApproved && await absentFromMarkingIndex(post, job)))) {
      if (job.retryAt > Date.now()) return false;
      job.gtinAttempted = true;
      await persist();
      const added = await post(extraMethods[1], { sku_gtin_pairs: [{ sku: Number(job.sku), gtin }] });
      job.gtinAcknowledged = added?.sku_gtin_pairs?.some(pair =>
        String(pair.sku) === job.sku && pair.gtin === gtin) === true;
      codes = await marking(post, job.sku, true);
    }
    // Ozon can expose an approved SKU to certificates before the marking index.
    // Never treat an absent record as an empty GTIN list or as verified.
    verified = codes?.length === 1 && codes[0].gtin === gtin;
    if (!verified && (codes?.length || job.gtin)) return false;
    if (verified) job.gtin = gtin;
  }
  return verified;
}
