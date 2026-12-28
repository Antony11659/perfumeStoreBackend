import { reconcileFive, registration, fiveGtin, certificateId } from "./ozonFivePilot.js";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { checksum, pilotFor, galleryUrls, inPilot, pilotPreflight, scopeFor } from "./ozonPilot.js";
import { complianceCheck } from "./ozonImportPreview.js";
import { publicationJournal } from "./ozonPublicationJournal.js";
import { differences, identifier, verifyGallery } from "./ozonReconciliation.js";
import { readShops } from "./skuMatchingService.js";
import { freshSnapshot, supportsDrafts } from "./productDrafts.js";

export const confirmation = "Create exactly one product in Motive Parfuma: Fruits of the Musk 10 ml for 6,888 RUB.";
export const reviews = ["vat", "shelfLife", "customs", "marking", "disclosures", "imageRights"];
export class PublicationError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}
const binding = input => checksum({ ...scopeFor(input), volume: input.volume, offerId: pilotFor(input.volume).offer, price: "6888",
  stagingJobId: input.stagingJobId, payload: input.checksum, gallery: input.galleryChecksum, description: input.description });

const owned = (job, input, volume) => inPilot(input, volume) && job?.owner === input.staff.id && job.shopId === input.shopId &&
  job.perfumeId === "27" && job.volume === volume;
const summary = job => {
  const { owner, payload, authorization, immutableChecksum, ...safe } = job;
  return safe;
};
const post = (client, path, body) => client.post(path, body, { redirect: "error", signal: AbortSignal.timeout(15000) });

// Only reads are retried. A lost write acknowledgement is never a reason to repeat a mutation.
async function read(client, path, body, wait) {
  try { return await post(client, path, body); }
  catch { await wait(1500); return post(client, path, body); }
}

let busy = false;
async function exclusive(action) {
  if (busy) throw new PublicationError("Pilot operation already running.");
  busy = true;
  try { return await action(); } finally { busy = false; }
}

export function createPublication(deps, volume = 10) {
  const { offer, approved } = pilotFor(volume);
  const phrase = confirmation.replace("10 ml", volume + " ml");
  const { staging, snapshots, db, root, env = process.env, wait = sleep, fetchImage, verifyImages = verifyGallery } = deps;
  const journal = publicationJournal(root, volume);
  // One short-lived review for this single pilot. Restart invalidates unsubmitted reviews.
  let pending;
  function access(input) {
    const errors = [];
    if (!inPilot(input, volume)) errors.push("Only Motive Parfuma, perfume 27, " + volume + " ml is allowed.");
    if (env.ERP_OZON_PRODUCT_PUBLICATION_ENABLED !== "true") errors.push("Publication disabled on the server.");
    if (!env.ERP_OZON_PILOT_OWNER_ID || env.ERP_OZON_PILOT_OWNER_ID !== input.staff?.id)
      errors.push("The designated pilot owner account is required.");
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
    try { result = await pilotPreflight(deps, input, volume); }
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
    result.blockers.push(complianceCheck, "Separate owner authorization required for this exact payload.");
    if (!result.publicVerified && result.payload?.items[0]?.primary_image)
      result.blockers.push("Local gallery only. URLs are planned and require staging.");
    return result;
  }

  async function validate(input, expected) {
    const result = await inspect(input);
    if (result.checksum !== expected.checksum) result.blockers.push("Reviewed payload changed.");
    if (!result.galleryChecksum || result.galleryChecksum !== expected.galleryChecksum)
      result.blockers.push("Reviewed gallery changed.");
    if (result.blockers.length) throw new PublicationError(result.blockers.join(" "));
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
    if (volume === 5 && (!evidence.marking.includes(fiveGtin) ||
        !evidence.disclosures.includes(registration) || input.declarationCoversFive !== true))
      throw new PublicationError("Confirm the exact declaration scope for 5 ml and record its number and GTIN.");
    if (volume === 5) evidence.declarationCoversFive = true;
    if (input.complianceConfirmed !== true) throw new PublicationError(complianceCheck);
    const plan = await validate(input, input);
    let stagingStatus;
    if (!plan.publicVerified) {
      try { stagingStatus = await staging.stage(input.stagingJobId, scopeFor(input)); }
      catch { throw new PublicationError("Staging unavailable. Check ownership and gallery expiration."); }
    }
    if (stagingStatus?.status === "failed")
      throw new PublicationError(stagingStatus.error || "Temporary gallery staging failed.");
    const result = plan.publicVerified ? plan : await validate(input, input);
    if (!result.publicVerified) throw new PublicationError("Staging incomplete. Verify all four public URLs and checksums.");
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
    const match = await lookup(client).catch(() => null);
    job.unconfirmedProductId = identifier(match?.id);
    return update(job, "submission_uncertain", message, job.unconfirmedProductId ?
      "Possible product found. Ownership unconfirmed." : "No unique confirmed match.");
  }

  async function publish(input) {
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
    if (!final.publicVerified || !client || client !== snapshots.get(scope.shopId)?.client)
      throw new PublicationError("Public verification or synchronization changed. Repeat preflight.");
    const reviewedChecksum = final.checksum;
    const authorization = { binding: review.binding, evidence: review.evidence, reviewedAt: review.reviewedAt,
      confirmedAt: new Date().toISOString(), confirmation: phrase, ticketHash: checksum(review.ticket) };
    const job = { ...scope, authorization, galleryChecksum: final.galleryChecksum, volume, offerId: offer, jobId: randomUUID(), stagingJobId: id,
      createdAt: new Date().toISOString(), payload: final.payload, payloadChecksum: reviewedChecksum,
      state: "prepared", taskId: null, productId: null, sku: null, barcode: "unchecked", gallery: "unchecked",
      moderation: "unchecked", cleanup: "retained", errors: [] };
    await journal.save(job, true);
    try {
      const reservation = await staging.reserve(id, scope);
      const item = job.payload.items[0];
      if (reservation.shopId !== scope.shopId || reservation.perfumeId !== "27" ||
          galleryUrls(reservation, id, volume).some((url,i) => url !== [item.primary_image,...item.images][i]) ||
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
    try { response = await post(client, "/v3/product/import", structuredClone(job.payload)); }
    catch { return uncertain(job, client); }
    job.taskId = identifier(response?.result?.task_id);
    if (!job.taskId) return uncertain(job, client);
    await update(job, "submitted");
    return advance(job, input, client);
  }

  async function cleanup(job, input) {
    const scope = scopeFor(input);
    const id = job.stagingJobId;
    if ((volume === 5 && (job.gtin !== fiveGtin || job.certificateId !== certificateId || job.bindingStatus !== "approved")) ||
        !job.taskId || !job.productId || !job.sku || !job.created || job.validation !== "success" ||
        job.moderation !== "approved" || job.barcode !== "verified" || job.gallery !== "verified" ||
        job.evidence?.length !== approved.length || approved.some((sha, i) => job.evidence[i]?.source !== sha))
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

  async function verify(job, input, client) {
    const item = job.payload.items[0];
    job.gallery = "unchecked";
    delete job.evidence;
    const product = await lookup(client);
    if (!product || !identifier(product.sku)) return update(job, "verifying", "Waiting for exact product and SKU.");
    if (identifier(product.id) !== job.productId || (job.sku && job.sku !== identifier(product.sku)))
      return update(job, "failed", "Product ID or SKU changed.");
    job.sku = identifier(product.sku);
    const details = await read(client, "/v4/product/info/attributes",
      { filter: { product_id: [job.productId], visibility: "ALL" }, limit: 1 }, wait);
    if (details.result?.length !== 1) return update(job, "verifying", "Product attributes unavailable.");
    const diff = differences(item, product, details.result[0]);
    const statuses = product.statuses ?? {};
    job.moderation = statuses.moderate_status ?? "unknown";
    job.validation = statuses.validation_status ?? "unknown";
    job.created = statuses.is_created === true;
    if (diff.length) return update(job, "failed", "Stored product differs: " + diff.join(", "));
    if (product.errors?.length || statuses.status_failed || /fail|declin|reject|error|denied/i.test(job.moderation + " " + job.validation))
      return update(job, "failed", "Moderation or validation failed. Review in Ozon.");
    if (!job.created || job.validation !== "success") return update(job, "verifying", "Awaiting creation and validation.");
    if (volume === 5) {
      if (access(input).length || !job.authorization?.evidence?.declarationCoversFive || job.sku === "6805728412" || job.productId === "7507437754")
        return update(job, "failed", "Documentation authorization or SKU mismatch.");
    }
    const codes = product.barcodes;
    if (!Array.isArray(codes) || codes.some(c => typeof c !== "string" || !/^[A-Za-z0-9._-]{4,64}$/.test(c)))
      return update(job, "failed", "Malformed barcode data.");
    if (!codes.length) {
      if (job.barcodes) return update(job, "failed", "Previously verified barcode disappeared.");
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
      return update(job, "failed", "Previously verified barcode disappeared.");
    job.barcode = "verified";
    job.barcodes = codes;
    // Ozon may expose the barcode before the new SKU appears in marking readback.
    if (volume === 5) {
      const ready = await reconcileFive(job, (path, body) => post(client, path, body),
        () => update(job, "verifying"));
      if (!ready) return update(job, "verifying", "Review GTIN and declaration association. Retain gallery.");
    }
    await update(job, "verifying");
    try {
      job.evidence = await verifyImages(product, approved,
        sha => staging.original(job.stagingJobId, scopeFor(input), sha), fetchImage);
      job.gallery = "verified";
    } catch {
      job.gallery = "unverified";
      return update(job, "verifying", "Recheck CDN availability, primary, order and image content.");
    }
    if (job.moderation !== "approved") return update(job, "moderation_pending", "Awaiting moderation approval.");
    await update(job, "verified");
    return cleanup(job, input);
  }

  async function advance(job, input, client) {
    if (["completed","failed","preflight_failed"].includes(job.state)) return summary(job);
    if (["prepared","ready_for_submission"].includes(job.state))
      return update(job, "preflight_failed", "Interrupted before submission. Review reservation manually.");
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
        for (let n = 0; n < 4; n++) {
          if (n) await wait(2000 * n);
          const info = await read(client, "/v1/product/import/info", { task_id: Number(job.taskId) }, wait);
          const rows = info?.result?.items;
          const row = rows?.length === 1 && rows[0].offer_id === offer ? rows[0] : null;
          if (!row || (info.result.total !== undefined && Number(info.result.total) !== 1)) return update(job, "processing", "Unexpected task result. Reconcile Offer ID.");
          if (row.status === "pending") continue;
          if (["failed","skipped"].includes(row.status)) return update(job, "failed", "Import " + row.status + ". Inspect task in Ozon.");
          if (row.status !== "imported" || !identifier(row.product_id) || row.errors?.length)
            return update(job, "processing", "Unexpected import result or task errors. Inspect task in Ozon.");
          job.productId = identifier(row.product_id);
          await update(job, "imported");
          break;
        }
        if (!job.productId) return update(job, "processing", "Task pending. Resume polling later.");
      }
      return await verify(job, input, client);
    } catch { return update(job, job.state, "Verification interrupted. Retain images and resume by job ID."); }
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
  return { preflight, status, prepare: input => exclusive(() => prepare(structuredClone(input))),
    publish: input => exclusive(() => publish(structuredClone(input))),
    resume: (input, id) => exclusive(() => resume(structuredClone(input), id)) };
}
