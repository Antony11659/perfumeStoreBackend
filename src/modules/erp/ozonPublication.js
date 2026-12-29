import { mapPublishedSku, registryEntry, sameRegisteredVariant } from "./motiveRegistry.js";
import { marketplaceVolumeMl, motiveV1, validMotiveVolume, sampleExempt } from "./motiveTemplate.js";
import { reconcileDeclaration, reconcileMarking, registration, fiveGtin, certificateId } from "./ozonFivePilot.js";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { motiveId, supported, checksum, pilotFor, galleryUrls, inPilot, pilotPreflight, scopeFor } from "./ozonPilot.js";
import { complianceCheck } from "./ozonImportPreview.js";
import { publicationJournal } from "./ozonPublicationJournal.js";
import { differences, reconciliationItem, identifier, verifyGallery } from "./ozonReconciliation.js";
import { readShops } from "./skuMatchingService.js";
import { freshSnapshot, supportsDrafts, offerKey } from "./productDrafts.js";

export const gtinPendingMessage = "GTIN pending — manual assignment required";
export const confirmation = "Create exactly one product in Motive Parfuma: Fruits of the Musk 10 ml for 6,888 RUB.";
export const reviews = ["vat", "shelfLife", "customs", "marking", "disclosures", "imageRights"];
export class PublicationError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}
const binding = input => checksum({ ...scopeFor(input), volume: input.volume, offerId: input.offerId ?? pilotFor(input.volume).offer, price: String(motiveV1.volumes[input.volume].price),
  stagingJobId: input.stagingJobId, payload: input.checksum, gallery: input.galleryChecksum, description: input.description });

const owned = (job, input, volume) => (job?.identity ? supported(input) && job.offerId === input.offerId : inPilot(input, volume)) && job?.owner === input.staff.id && job.shopId === input.shopId &&
  job.perfumeId === input.perfumeId && job.volume === volume;
export const summary = job => {
  const { owner, payload, authorization, immutableChecksum, ...safe } = job;
  return safe;
};
// Keep the server's deadline with the task, including across owner recovery.
function jobClient(client, job) {
  function defer(header) {
    if (!header) return;
    const until = /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header);
    if (Number.isFinite(until) && until > Date.now()) job.retryAt = Math.max(job.retryAt || 0, until);
  }
  return { async post(path, body, options) {
    if (job.retryAt > Date.now()) throw Object.assign(Error("Ozon requested a delay."), { retryAfter: true });
    delete job.retryAt;
    try {
      return await client.post(path, body, { ...options, onRetryAfter: defer });
    } catch (error) {
      defer(error.retryAfter);
      throw error;
    }
  } };
}
const post = (client, path, body) => client.post(path, body, { redirect: "error", signal: AbortSignal.timeout(15000) });

// Only reads are retried. A lost write acknowledgement is never a reason to repeat a mutation.
async function read(client, path, body, wait) {
  try { return await post(client, path, body); }
  catch (error) {
    if (error.retryAfter || error.status === 429) throw error;
    await wait(1500);
    return post(client, path, body);
  }
}

const busy = new Set();
async function exclusive(key, action) {
  if (busy.has(key)) throw new PublicationError("Publication operation already running.");
  busy.add(key);
  try { return await action(); } finally { busy.delete(key); }
}

// A sync can outlive the poller or follow a restart. Only reconcile exact, authorized
// tasks from this shop; never submit an import or perform Ozon mutations here.
export async function reconcilePublicationSkus(deps, shop, staff, client, products, catalog, jobs) {
  if (shop.id !== motiveId || !supportsDrafts(shop) || !staff?.erpStaff) return false;
  const [mappings, perfumes, detached, ignored] = catalog;
  if (!detached) return false;
  let changed = false;
  for (const job of jobs) {
    if (!job.identity || job.owner !== staff.id || job.shopId !== shop.id || !job.taskId ||
        job.mapping === "verified" || job.mapping === "review_required" ||
        ["completed", "preflight_failed", "submission_uncertain"].includes(job.state)) continue;
    const { perfumeId, volume, offerId, jobId } = job;
    const key = offerKey(offerId);
    const matches = products.filter(p => p.offerId && offerKey(p.offerId) === key);
    const row = matches[0];
    const perfume = perfumes.find(p => p.id === perfumeId);
    if (matches.length !== 1 || row.offerId !== offerId || row.catalogCollision || row.removedFromSale ||
        !identifier(row.sku) || !identifier(row.productId) || !perfume || perfume.is_archived ||
        offerId !== perfume.name + " " + volume + "ml" || job.identity.offer !== offerId ||
        !perfume.variants.some(v => v.id === job.identity.variantId && v.volume_ml === volume) ||
        detached.some(d => d.sku === row.sku) || ignored?.some(d => d.shop_id === shop.id && d.sku === row.sku) ||
        mappings.some(m => (m.sku === row.sku || (m.shop_id === shop.id && m.perfume_id === perfumeId &&
          m.volume_ml === volume && m.is_active && !m.is_archived)) &&
          !(m.sku === row.sku && m.shop_id === shop.id && m.perfume_id === perfumeId &&
            m.volume_ml === volume && m.is_active && !m.is_archived))) continue;
    try {
      const service = createPublication(deps, volume, offerId);
      const result = await service.reconcile({ staff, shopId: shop.id, perfumeId, volume, offerId }, jobId, client, row);
      if (result?.mapping === "verified") changed = true;
    } catch {
      deps.log?.warn({ jobId }, "Publication identity reconciliation deferred");
    }
  }
  return changed;
}

export function createPublication(deps, volume = 10, offerId) {
  const general = offerId !== undefined;
  const { offer, approved } = general ? { offer: offerId } : pilotFor(volume);
  const phrase = general ? "Publish " + offer + " to Motive for " + motiveV1.volumes[volume].price + " RUB."
    : confirmation.replace("10 ml", volume + " ml");
  const { staging, snapshots, db, root, env = process.env, wait = sleep, fetchImage, verifyImages = verifyGallery } = deps;
  const key = offerKey(offer);
  const journal = publicationJournal(root, volume, offerId);
  // Restart invalidates unsubmitted reviews.
  let pending;
  function access(input) {
    const errors = [];
    if (general) {
      if (!supported(input) || input.offerId !== offer || input.volume !== volume) errors.push("Unsupported product.");
      if (env.ERP_OZON_MOTIVE_PUBLICATION_ENABLED !== "true") errors.push("General Motive publication disabled.");
    } else if (!inPilot(input, volume)) errors.push("Only Motive Parfuma, perfume 27, " + volume + " ml is allowed.");
    if (env.ERP_OZON_PRODUCT_PUBLICATION_ENABLED !== "true") errors.push("Publication disabled on the server.");
    if (!env.ERP_OZON_PILOT_OWNER_ID || env.ERP_OZON_PILOT_OWNER_ID !== input.staff?.id)
      errors.push("The designated publication owner account is required.");
    return errors;
  }
  function guard(input) {
    const errors = access(input);
    if (errors.length) throw new PublicationError(errors.join(" "), 403);
  }
  async function status(input) {
    const job = await journal.load();
    return owned(job, input, volume) ? { ...summary(job), canResume: !access(input).length } : null;
  }

  async function inspect(input) {
    let result;
    try { result = await pilotPreflight(deps, input, volume, general); }
    catch (error) {
      const known = /^Marketplace (rate limit reached|retrieval failed|returned|pagination|product|archive|offer)/;
      throw new PublicationError(known.test(error.message) ? error.message :
        "Catalog or listing read failed. Refresh Motive synchronization before review.", 503);
    }
    result.technicalPassed = !result.blockers.length;
    result.blockers.push(...access(input));
    if (await journal.load()) result.blockers.push("Existing publication record. Reconcile before any further action.");
    result.canPrepare = !result.blockers.length;
    return result;
  }

  async function preflight(input) {
    const result = await inspect(input);
    if (general && !result.technicalPassed) return result;
    result.blockers.push(complianceCheck, "Separate owner authorization required for this exact payload.");
    if (!result.publicVerified && result.payload?.items[0]?.primary_image)
      result.blockers.push("Local gallery only. URLs are planned and require staging.");
    return result;
  }

  async function validate(input, expected) {
    const result = await inspect(input);
    if (result.blockers.length) throw new PublicationError(result.blockers.join(" "));
    if (!result.galleryChecksum || result.galleryChecksum !== expected.galleryChecksum)
      throw new PublicationError("Reviewed gallery or product identity changed. Recheck availability.");
    if (!result.checksum || result.checksum !== expected.checksum)
      throw new PublicationError("Reviewed payload changed. Recheck availability.");
    return result;
  }

  async function prepare(input) {
    guard(input);
    pending = null;
    const evidence = {};
    for (const key of reviews) {
      const value = input.evidence?.[key];
      if (typeof value !== "string" || value.trim().length < 8 || value.length > 500)
        throw new PublicationError("Record a compliance decision or evidence for " + key + ".");
      evidence[key] = value.trim();
    }
    if (!general && volume === 5 && (!evidence.marking.includes(fiveGtin) ||
        !evidence.disclosures.includes(registration) || input.declarationCoversFive !== true))
      throw new PublicationError("Confirm the exact declaration scope for 5 ml and record its number and GTIN.");
    if (!general && volume === 5) evidence.declarationCoversFive = true;
    if (input.complianceConfirmed !== true) throw new PublicationError(complianceCheck);
    const plan = await validate(input, input);
    const marking = plan.identity?.gtin ?? (plan.identity?.markingExempt ? "1 ml sample exemption" : gtinPendingMessage);
    if (general && (!evidence.marking.includes(marking) || !evidence.disclosures.includes(registration)))
      throw new PublicationError("Confirm the reviewed GTIN and declaration scope.");
    let stagingStatus;
    if (!plan.publicVerified) {
      try { stagingStatus = await staging.stage(input.stagingJobId, scopeFor(input)); }
      catch { throw new PublicationError("Staging unavailable. Check ownership and gallery expiration."); }
    }
    if (stagingStatus?.status === "failed")
      throw new PublicationError(stagingStatus.error || "Temporary gallery staging failed.");
    const result = plan.publicVerified ? plan : await validate(input, input);
    if (!result.publicVerified) throw new PublicationError("Staging incomplete. Verify all public URLs and checksums.");
    guard(input);
    const expires = Math.min(Date.now() + 10 * 60000, Date.parse(result.stagingExpiresAt));
    if (!(expires > Date.now())) throw new PublicationError("Staging expired. Prepare a new gallery.");
    const ticket = randomUUID();
    pending = { ticket, expires, binding: binding(input), evidence, reviewedAt: new Date().toISOString() };
    return { ...result, canPrepare: false, stagingStatus, ticket, expiresAt: new Date(expires).toISOString(),
      confirmation: phrase, blockers: ["Waiting for final owner confirmation."] };
  }
  async function update(job, state, ...errors) {
    Object.assign(job, { state, errors, updatedAt: new Date().toISOString() });
    (job.history ??= []).push({ state, at: job.updatedAt, taskId: job.taskId, taskStatus: job.taskStatus,
      productId: job.productId, sku: job.sku, moderation: job.moderation, bindingStatus: job.bindingStatus,
      rejected: job.rejected, gtinVerified: !!job.gtin,
      retryAt: job.retryAt, mapping: job.mapping, bindingStatus: job.bindingStatus, bindingAcceptedAt: job.bindingAcceptedAt, errors });
    await journal.save(job);
    return summary(job);
  }

  async function lookup(client) {
    const { items } = await read(client, "/v3/product/info/list", { offer_id: [offer] }, wait);
    return items?.length === 1 && items[0].offer_id === offer ? items[0] : null;
  }
  async function uncertain(job, client) {
    const message = "Import outcome unknown. Do not resubmit. Reconcile the task and exact Offer ID with Ozon.";
    await update(job, "submission_uncertain", message);
    if (job.retryAt > Date.now()) return summary(job);
    const match = await lookup(client).catch(() => null);
    job.unconfirmedProductId = identifier(match?.id);
    return update(job, "submission_uncertain", message, job.unconfirmedProductId ?
      "Possible product found. Ownership unconfirmed." : "No unique confirmed match.");
  }

  async function publish(input, submitOnly) {
    guard(input);
    const review = pending;
    if (!review || input.ticket !== review.ticket) throw new PublicationError("Review missing or consumed. Prepare again.");
    pending = null; // consume before any asynchronous work, including revalidation
    if (Date.now() >= review.expires || review.binding !== binding(input) || input.confirmation !== phrase)
      throw new PublicationError("Confirmation expired or changed. Prepare again.");
    const scope = scopeFor(input);
    const id = input.stagingJobId;
    const client = snapshots.get(scope.shopId)?.client;
    const final = await validate(input, input);
    if (final.payload.items.length !== 1 || !validMotiveVolume(final.payload.items[0], volume))
      throw new PublicationError("Incorrect Motive title or volume attribute. Prepare the product again.");
    if (!final.publicVerified || !client || client !== snapshots.get(scope.shopId)?.client)
      throw new PublicationError("Public verification or synchronization changed. Repeat preflight.");
    const reviewedChecksum = final.checksum;
    const authorization = { binding: review.binding, evidence: review.evidence, reviewedAt: review.reviewedAt,
      confirmedAt: new Date().toISOString(), confirmation: phrase, ticketHash: checksum(review.ticket) };
    const job = { ...scope, identity: final.identity, authorization, galleryChecksum: final.galleryChecksum, volume, offerId: offer, jobId: randomUUID(), stagingJobId: id,
      createdAt: new Date().toISOString(), payload: final.payload, payloadChecksum: reviewedChecksum,
      state: "prepared", taskId: null, productId: null, sku: null, barcode: "unchecked", gallery: "unchecked",
      moderation: "unchecked", cleanup: "retained", errors: [] };
    await journal.save(job, true);
    try {
      const reservation = await staging.reserve(id, scope);
      const item = job.payload.items[0];
      if (reservation.shopId !== scope.shopId || reservation.perfumeId !== scope.perfumeId ||
          galleryUrls(reservation, id, volume, job.identity).some((url,i) => url !== [item.primary_image,...item.images][i]) ||
          !reservation.galleries[0].images.every(f => f.publicVerified === true))
        throw Error("Reservation mismatch.");
      job.reservedAt = new Date().toISOString();
      await update(job, "ready_for_submission");
      const current = snapshots.get(scope.shopId);
      if (access(input).length || Date.now() >= review.expires || client !== current?.client || !freshSnapshot(current))
        throw Error("Authorization changed.");
    } catch { return update(job, "preflight_failed", "Reservation or authorization changed. No submission attempted."); }
    await update(job, "submitting");
    if (access(input).length || Date.now() >= review.expires)
      return update(job, "preflight_failed", "Authorization expired before transmission. No request sent.");
    let response;
    try { response = await post(jobClient(client, job), "/v3/product/import", structuredClone(job.payload)); }
    catch { return uncertain(job, client); }
    job.taskId = identifier(response?.result?.task_id);
    if (!job.taskId) return uncertain(job, client);
    await update(job, "submitted");
    return advance(job, input, client, submitOnly);
  }

  async function cleanup(job, input) {
    const scope = scopeFor(input);
    const id = job.stagingJobId;
    const hashes = job.identity?.approved ?? approved;
    const exempt = general && sampleExempt(volume) && job.identity.markingExempt === true && job.identity.gtin === null;
    const expectedGtin = general ? job.identity.gtin : fiveGtin;
    const verifiedGtin = expectedGtin ? job.gtin === expectedGtin :
      job.identity?.gtinPending === true && !!job.gtin && job.manualGtinVerified === true;
    if ((general && job.mapping !== "verified") ||
        ((general || volume === 5) && ((!exempt && !verifiedGtin) || job.certificateId !== certificateId || job.bindingStatus !== "approved")) ||
        !job.taskId || !job.productId || !job.sku || !job.created || job.validation !== "success" ||
        job.moderation !== "approved" || job.barcode !== "verified" || job.gallery !== "verified" ||
        job.evidence?.length !== hashes.length || hashes.some((sha, i) => job.evidence[i]?.source !== sha))
      return update(job, "failed", "Missing verification evidence. Retain the reserved gallery.");
    job.cleanup = "pending";
    await update(job, "cleanup_pending");
    try {
      const { status } = await staging.status(id, scope);
      if (!["import_processing","import_verified","cleanup_pending","cleaned"].includes(status)) throw Error();
      if (status === "import_processing") await staging.record(id, scope, { status: "import_verified",
        taskId: job.taskId, importSucceeded: true, retryPossible: false,
        verifiedByVolume: { [volume]: job.evidence.map(e => e.source) } });
      if (status !== "cleaned" && !await staging.cleanup(id)) throw Error();
      if ((await staging.status(id, scope)).status !== "cleaned") throw Error();
      job.cleanup = "verified";
      return update(job, "completed");
    } catch { return update(job, "cleanup_pending", "Retry scoped cleanup only."); }
  }

  const duplicateMessage = "SPU_ALREADY_EXISTS_IN_ANOTHER_ACCOUNT: resolve the duplicate in Ozon before resuming this job. Do not import again.";
  function terminalError(row) {
    return row.errors?.find(e => e.code === "SPU_ALREADY_EXISTS_IN_ANOTHER_ACCOUNT" ||
      ["error","error_level_error"].includes(e.level?.toLowerCase()));
  }

  function unresolvedErrors(row) {
    return row.errors?.some(e => !/^(error_level_)?(warning|info)$/i.test(e.level));
  }

  function reject(job, message) {
    job.rejected = true;
    if (message === "SPU_ALREADY_EXISTS_IN_ANOTHER_ACCOUNT" && job.productId)
      return update(job, "verifying", duplicateMessage);
    return update(job, "failed", message);
  }

  async function verify(job, input, client, submitOnly = false, candidate) {
    const item = reconciliationItem(job);
    let registeredGtin;
    job.gallery = "unchecked";
    delete job.evidence;
    const product = await lookup(client);
    if (candidate && (identifier(product?.id) !== candidate.productId || identifier(product?.sku) !== candidate.sku ||
        product?.statuses?.is_created !== true || product.statuses.status_failed || terminalError(product) || unresolvedErrors(product))) return;
    if (!product || !identifier(product.id)) return update(job, "verifying", "Waiting for exact product and SKU.");
    if (identifier(product.id) !== job.productId)
      return update(job, "failed", "Product ID changed.");
    const statuses = product.statuses ?? {};
    job.moderation = statuses.moderate_status ?? "unknown";
    job.validation = statuses.validation_status ?? "unknown";
    job.created = statuses.is_created === true;
    const terminal = terminalError(product);
    if (terminal || [job.moderation, job.validation].some(value => /^(failed|declined|rejected|denied|error)$/i.test(value)))
      return reject(job, terminal?.code || "Moderation or validation rejected by Ozon.");
    delete job.rejected;
    if (!identifier(product.sku)) return update(job, "verifying", "Waiting for exact product and SKU.");
    if (job.sku && job.sku !== identifier(product.sku))
      return update(job, "failed", "Product ID or SKU changed.");
    if (!job.created || statuses.status_failed || unresolvedErrors(product))
      return update(job, "verifying", "Awaiting creation and validation.");
    job.sku = identifier(product.sku);
    const details = await read(client, "/v4/product/info/attributes",
      { filter: { product_id: [job.productId], visibility: "ALL" }, limit: 1 }, wait);
    if (details.result?.length !== 1) return update(job, "verifying", "Product attributes unavailable.");
    if (!identifier(details.result[0]?.sku) || !identifier(details.result[0]?.id))
      return update(job, "verifying", "Awaiting product identity in attributes.");
    let diff = differences(item, product, details.result[0]);
    // Older accepted tasks may have a nominal payload and the exact mapped live quantity.
    // Bind this evidence to the job without changing its original authorization or payload.
    if (general && !job.volumeCorrection && diff.length === 1 && diff[0] === "attribute 8163" &&
        item.attributes.find(a => a.id === 8163)?.values?.[0]?.value === String(volume)) {
      const { jobId, shopId, perfumeId, offerId, taskId, productId, sku, payloadChecksum } = job;
      const correction = { jobId, shopId, perfumeId, volume, offerId, taskId, productId, sku,
        payloadChecksum, variantId: job.identity.variantId, original: String(volume),
        live: marketplaceVolumeMl(volume), at: new Date().toISOString() };
      diff = differences(reconciliationItem({ ...job, volumeCorrection: correction }), product, details.result[0]);
      if (!diff.length) job.volumeCorrection = correction;
    }
    if (candidate && diff.length) return;
    if (diff.length && (job.validation !== "success" || job.moderation !== "approved"))
      return update(job, "verifying", "Awaiting complete product attributes.");
    if (diff.length) return update(job, "failed", "Stored product differs: " + diff.join(", "));
    if (general) {
      if (access(input).length || ["6805728412","6813841553"].includes(job.sku) ||
          ["7507437754","7517052508"].includes(job.productId))
        return update(job, "failed", "Protected product or authorization mismatch.");
      const current = await registryEntry(db, job.perfumeId, volume);
      if (!sameRegisteredVariant(job.identity, current))
        return update(job, "verifying", "Registry changed. Review the original variant.");
      registeredGtin = current.gtin;
      if (job.mapping === "verified" || job.mapping === "review_required") {
        try {
          await mapPublishedSku(db, job);
          job.mapping = "verified";
        } catch (error) {
          job.mapping = "review_required";
          return update(job, "mapping_pending", error.message);
        }
      } else {
        job.identityVerified = true;
        job.mapping = "pending";
        await update(job, "mapping_pending");
        try {
          guard(input);
          await mapPublishedSku(db, job);
        } catch (error) {
          return update(job, "mapping_pending", error.message);
        }
        job.mapping = "verified";
        await update(job, "product_created");
        if (!candidate && deps.refreshCoverage && !(job.retryAt > Date.now())) {
          try { job.coverage = await deps.refreshCoverage(job, input.staff) ? "refreshed" : "refresh required"; }
          catch { job.coverage = "refresh required"; }
        }

      }
    } else if (volume === 5) {
      if (access(input).length || !job.authorization?.evidence?.declarationCoversFive || job.sku === "6805728412" || job.productId === "7507437754")
        return update(job, "failed", "Documentation authorization or SKU mismatch.");
    }
    // Marketplace synchronization remains read-only. Publication and recovery
    // bind the verified SKU independently of barcode and marking availability.
    if (candidate) return summary(job);
    const authorizedPost = (path, body) => {
      guard(input);
      return post(client, path, body);
    };
    const persist = () => update(job, job.state, ...job.errors);
    const previouslyApproved = job.bindingStatus === "approved";
    if (general || volume === 5) await reconcileDeclaration(job, authorizedPost, persist);
    if (general && submitOnly) return summary(job);
    if (job.validation !== "success") return update(job, "verifying", "Awaiting validation.");
    if (job.retryAt > Date.now()) return update(job, "verifying", "Waiting for Ozon Retry-After.");
    const codes = product.barcodes;
    if (codes == null) return update(job, "barcode_pending", "Awaiting barcode data.");
    if (!Array.isArray(codes) || codes.some(c => typeof c !== "string" || !/^[A-Za-z0-9._-]{4,64}$/.test(c)))
      return update(job, "failed", "Malformed barcode data.");
    if (general && codes.length && !codes.some(code => /^OZN[0-9]+$/.test(code) && code !== job.identity.gtin))
      return update(job, "barcode_pending", "No Ozon-generated barcode verified. Check barcode assignment.");
    if (!codes.length) {
      if (job.barcodes) return update(job, "barcode_pending", "Waiting for previously verified barcode.");
      if (job.barcode !== "unchecked") return update(job, "barcode_pending", "Verify barcode manually. Generation will not repeat.");
      if (access(input).length || !job.authorization?.confirmedAt) return update(job, "barcode_pending", "Barcode generation disabled.");
      job.barcode = "generation attempted";
      await update(job, "barcode_pending");
      let reply;
      try { reply = await post(client, "/v1/barcode/generate", { product_ids: [job.productId] }); }
      catch { return update(job, "barcode_pending", "Generation uncertain. Recheck barcode only."); }
      if (!Array.isArray(reply?.errors) || reply.errors.length)
        return update(job, "barcode_pending", "Barcode generation returned errors. Check Ozon.");
      return verify(job, input, client);
    }
    if (job.barcodes && job.barcodes.some(code => !codes.includes(code)))
      return update(job, "barcode_pending", "Waiting for previously verified barcode.");
    job.barcode = "verified";
    job.barcodes = codes;
    // Ozon may expose the barcode before the new SKU appears in marking readback.
    if (general || volume === 5) {
      const marked = await reconcileMarking(job, authorizedPost, () => update(job, "verifying"), registeredGtin, previouslyApproved);
      const ready = marked && job.bindingStatus === "approved";
      const manualOnly = job.identity?.gtinPending && job.bindingStatus === "approved" && !job.bindingError;
      if (!ready && !manualOnly) return update(job, "verifying", job.bindingError ||
        (job.bindingStatus && job.bindingStatus !== "approved" ? "Declaration association: " + job.bindingStatus :
          job.identity?.markingExempt ? "Review declaration association. Retain gallery." : "Review GTIN and declaration association. Retain gallery."));
    }
    await update(job, "verifying");
    try {
      job.evidence = await verifyImages(product, job.identity?.approved ?? approved,
        sha => staging.original(job.stagingJobId, scopeFor(input), sha), fetchImage);
      job.gallery = "verified";
    } catch {
      job.gallery = "unverified";
      return update(job, "verifying", "Recheck CDN availability, primary, order and image content.");
    }
    if (job.moderation !== "approved") return update(job, "moderation_pending", "Awaiting moderation approval.");
    if (general && (job.evidence?.length !== job.identity.approved.length ||
        job.identity.approved.some((hash, i) => job.evidence[i]?.source !== hash)))
      return update(job, "verifying", "Gallery evidence mismatch.");
    if (job.identity?.gtinPending && !job.manualGtinVerified)
      return update(job, "gtin_pending", gtinPendingMessage);
    await update(job, "verified");
    return cleanup(job, input);
  }

  async function advance(job, input, client, submitOnly = false) {
    if (["completed","failed","preflight_failed"].includes(job.state)) return summary(job);
    if (["prepared","ready_for_submission"].includes(job.state))
      return update(job, "preflight_failed", "Interrupted before submission. Review reservation manually.");
    if (job.retryAt > Date.now()) return summary(job);
    delete job.retryAt;
    client = jobClient(client, job);
    if (!job.taskId) return uncertain(job, client);
    if (["verified","cleanup_pending"].includes(job.state)) return cleanup(job, input);
    try {
      if (!job.productId) {
        const scope = scopeFor(input);
        const id = job.stagingJobId;
        const mark = status => staging.record(id, scope, { taskId: job.taskId, status });
        const stage = await staging.status(id, scope);
        if (!["staged","import_submitted","import_processing"].includes(stage.status))
          return update(job, "processing", "Unexpected staging state. Review the reservation.");
        if (stage.status === "staged") await mark("import_submitted");
        if (stage.status !== "import_processing") await mark("import_processing");
        await update(job, "processing");
        if (!Number.isSafeInteger(Number(job.taskId))) return update(job, "processing", "Task ID requires lossless polling.");
        for (let n = 0; n < (general ? 1 : 4); n++) {
          if (n) await wait(2000 * n);
          const info = await read(client, "/v1/product/import/info", { task_id: Number(job.taskId) }, wait);
          const rows = info?.result?.items;
          const row = rows?.length === 1 && rows[0].offer_id === offer ? rows[0] : null;
          if (!row || (info.result.total !== undefined && Number(info.result.total) !== 1)) return update(job, "processing", "Unexpected task result. Reconcile Offer ID.");
          job.taskStatus = row.status;
          if (["pending","moderating","processing","in_progress"].includes(row.status)) {
            await update(job, "processing", "Ozon task: " + row.status);
            continue;
          }
          const terminal = terminalError(row);
          if (row.status === "imported" && (terminal || !unresolvedErrors(row)))
            job.productId = identifier(row.product_id);
          // A historical duplicate task can coexist with a corrected, created card.
          // Recheck the live product before deciding whether that error still applies.
          if (general && job.productId && terminal?.code === "SPU_ALREADY_EXISTS_IN_ANOTHER_ACCOUNT" &&
              row.errors.every(e => e.code === terminal.code)) {
            job.originalTaskErrors = row.errors.map(e => e.code);
            await update(job, "imported");
            break;
          }
          if (terminal || ["failed","rejected"].includes(row.status))
            return reject(job, terminal?.code || "Import " + row.status + ". Inspect task in Ozon.");
          if (row.status === "skipped") return update(job, "failed", "Import skipped. Check the existing offer in Ozon.");
          if (!job.productId) return update(job, "processing", "Awaiting Ozon task result.");
          await update(job, "imported");
          break;
        }
        if (!job.productId) return summary(job);
      }
      return await verify(job, input, client, submitOnly);
    } catch {
      if (job.retryAt > Date.now()) return update(job, job.state, "Ozon requested a delay. Resume after the indicated time if polling stops.");
      return update(job, job.state, "Verification interrupted. Retain images and resume by job ID.");
    }
  }
  async function reconcile(input, id, client, row) {
    guard(input);
    const job = await journal.load();
    if (!general || !owned(job, input, volume) || job.jobId !== id || !job.identity ||
        job.mapping === "verified" || job.mapping === "review_required" || job.retryAt > Date.now() ||
        !identifier(job.taskId) || !Number.isSafeInteger(Number(job.taskId)) ||
        (job.productId && job.productId !== row.productId) || (job.sku && job.sku !== row.sku) ||
        ["completed","preflight_failed","submission_uncertain"].includes(job.state)) return;
    const reader = jobClient(client, job);
    try {
      const { result } = await read(reader, "/v1/product/import/info", { task_id: Number(job.taskId) }, wait);
      const task = result?.items?.[0];
      if (result?.items?.length !== 1 || (result.total != null && Number(result.total) !== 1) ||
          task.offer_id !== offer || task.status !== "imported" || identifier(task.product_id) !== row.productId ||
          task.errors?.some(e => e.code !== "SPU_ALREADY_EXISTS_IN_ANOTHER_ACCOUNT")) return;
      job.taskStatus = task.status;
      job.originalTaskErrors = task.errors?.map(e => e.code) ?? [];
      if (!job.productId) {
        job.productId = row.productId;
        await update(job, "imported");
      }
      return await verify(job, input, reader, true, row);
    } catch (error) {
      if (job.retryAt > Date.now()) {
        const saved = await journal.load();
        saved.retryAt = job.retryAt;
        await update(saved, saved.state, ...saved.errors);
      }
      throw error;
    }
  }

  async function resume(input, jobId) {
    guard(input);
    const job = await journal.load();
    const client = snapshots.get(input.shopId)?.client;
    if (!owned(job,input,volume) || job.jobId !== jobId || !client ||
        !(await readShops(db)).some(s => s.id === job.shopId && supportsDrafts(s)))
      throw new PublicationError("Refresh Motive as the original staff owner.");
    return advance(job, input, client);
  }
  return { preflight, status, prepare: input => exclusive(key, () => prepare(structuredClone(input))),
    publish: (input, submitOnly = false) => exclusive(key, () => publish(structuredClone(input), submitOnly)),
    reconcile: (input, id, client, row) => exclusive(key, () => reconcile(input, id, client, row)),
    resume: (input, id) => exclusive(key, () => resume(structuredClone(input), id)) };
}
