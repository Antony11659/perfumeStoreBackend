import { setTimeout as sleep } from "node:timers/promises";
import { bigint, object, text, uuid, volume } from "./erpSkuRoutes.js";
import { createPublication, PublicationError, reviews, summary } from "./ozonPublication.js";
import { publicationHistory } from "./ozonPublicationJournal.js";
import { motiveId, pilotFor, supported } from "./ozonPilot.js";
import { certificateId, declaration, registration } from "./ozonFivePilot.js";
import { registryEntry } from "./motiveRegistry.js";
import { motiveV1 } from "./motiveTemplate.js";

const strictBody = (fields, required) => ({ ...object(fields, required), additionalProperties: { not: {} } });

export function registerPublication(route, deps) {
  const path = "/marketplaces/shops/:shopId/publication";
  const params = object({ shopId: uuid });
  const identity = { perfumeId: bigint, volume, offerId: { ...text, minLength: 1, maxLength: 50 } };
  const draft = { ...identity, description: { ...text, minLength: 1, maxLength: 4000 }, stagingJobId: uuid };
  const sha = { ...text, pattern: "^[0-9a-f]{64}$" };
  const reviewed = { ...draft, checksum: sha, galleryChecksum: sha };
  const evidence = strictBody(Object.fromEntries(reviews.map(key => [key, { ...text, minLength: 8, maxLength: 500 }])));
  const tickets = new Map();
  const verifying = new Set();
  const env = deps.env ?? process.env;
  const enabled = id => env.ERP_OZON_PRODUCT_PUBLICATION_ENABLED === "true" &&
    env.ERP_OZON_MOTIVE_PUBLICATION_ENABLED === "true" && env.ERP_OZON_PILOT_OWNER_ID === id;

  // One bounded worker per accepted job. Only resume can run here, never publish.
  const processing = job => job.taskId && !job.rejected &&
    !["declined", "rejected"].includes(job.bindingStatus) && ["submitted", "processing", "imported", "product_created",
    "verifying", "barcode_pending", "moderation_pending"].includes(job.state);
  function monitor(service, input, job) {
    if (processing(job) && !verifying.has(job.jobId)) {
      verifying.add(job.jobId);
      poll(service, input, job)
        .catch(() => { /* The durable journal remains available for owner recovery. */ })
        .finally(() => verifying.delete(job.jobId));
    }
    return { job: { ...job, verifying: verifying.has(job.jobId) } };
  }
  async function poll(service, input, job) {
    for (const delay of [2000, 4000, 8000, 16000, 30000]) {
      const remaining = (job.retryAt || 0) - Date.now();
      if (remaining > 60000) return; // Long cooldowns require explicit recovery after the deadline.
      await (deps.wait ?? sleep)(Math.max(delay, remaining));
      job = await service.resume(input, job.jobId);
      if (!processing(job)) return;
    }
  }

  // Continue beyond the initial fast polling window, including after a restart.
  // Read only authorized journals and recheck current owner privileges before
  // resuming. No ticket, submission or live browser snapshot is needed here.
  let stopped = false;
  async function recoverPending() {
    const owner = env.ERP_OZON_PILOT_OWNER_ID;
    if (stopped || !owner || !enabled(owner) || !deps.staging) return;
    const pending = (await publicationHistory(deps.root)).filter(job =>
      job.owner === owner && job.shopId === motiveId && job.identity && processing(job) &&
      !verifying.has(job.jobId) && !(job.retryAt > Date.now()));
    if (!pending.length) return;
    const { data, error } = await deps.db.auth.admin.getUserById(owner);
    const user = data?.user;
    if (error || user?.id !== owner || user.app_metadata?.erp_staff !== true ||
        user.deleted_at || Date.parse(user.banned_until) > Date.now()) return;
    const staff = { id: owner, erpStaff: true };
    const client = deps.snapshots.get(motiveId)?.client ?? deps.ozonFactory("motive");
    const snapshots = new Map([[motiveId, { client }]]);
    for (const { volume, offerId, jobId, perfumeId } of pending) {
      if (stopped || !enabled(owner)) break;
      const input = { shopId: motiveId, volume, offerId, perfumeId, staff };
      if (!supported(input) || verifying.has(jobId)) continue;
      verifying.add(jobId);
      try {
        const service = createPublication({ ...deps, snapshots }, volume, offerId);
        const current = await service.status(input);
        if (current?.jobId === jobId && processing(current) && !(current.retryAt > Date.now()))
          await service.resume(input, jobId);
      } catch {
        deps.log?.warn({ jobId }, "Publication verification deferred");
      } finally {
        verifying.delete(jobId);
      }
    }
  }

  if (deps.server) {
    let timer;
    async function sweep() {
      try { await recoverPending(); }
      catch { deps.log?.warn("Publication recovery scan deferred"); }
      if (!stopped) timer = setTimeout(sweep, 120000).unref();
    }
    deps.server.addHook("onReady", async () => { timer = setTimeout(sweep, 2000).unref(); });
    deps.server.addHook("onClose", async () => { stopped = true; clearTimeout(timer); });
  }

  async function registry(input) {
    const { db, snapshots } = deps;
    const { data, error } = await db.from("perfumes").select("name").eq("id", input.perfumeId)
      .eq("is_archived", false).maybeSingle();
    if (error || !data) throw new PublicationError("Active fragrance unavailable.");
    const entries = {};
    await Promise.all(Object.keys(motiveV1.volumes).map(async key => {
      try {
        const { gtin, variantId, markingExempt, gtinPending } = await registryEntry(db, input.perfumeId, Number(key));
        entries[key] = { gtin, variantId, markingExempt, gtinPending };
      } catch (error) { entries[key] = { error: error.message }; }
    }));
    const client = snapshots.get(input.shopId)?.client;
    const expires = await declaration((path, body) => client.post(path, body,
      { signal: AbortSignal.timeout(15000), redirect: "error" })).catch(() => null);
    return { entries, certificateId, registration, expires, approved: expires?.slice(0,10) === "2031-10-29" };
  }

  const handle = action => async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!request.erpStaff?.erpStaff || !request.erpStaff.id)
      return reply.code(403).send({ code: "ERP_STAFF", message: "Staff required." });
    const input = { ...request.body, ...request.params, staff: request.erpStaff };
    try {
      if (action === "status" || action === "five") {
        const jobs = input.shopId !== motiveId ? [] : (await publicationHistory(deps.root))
          .filter(job => job.owner === input.staff.id && job.shopId === input.shopId)
          .map(job => ({ ...summary(job), verifying: verifying.has(job.jobId),
            canResume: !!job.identity && !verifying.has(job.jobId) && enabled(input.staff.id) }));
        const ml = action === "five" ? 5 : 10;
        return { jobs, job: jobs.find(j => !j.identity && j.volume === ml) ?? null,
          reviewedDescription: input.shopId === motiveId ? pilotFor(ml).description : undefined };
      }
      if (input.shopId !== motiveId) throw new PublicationError("Motive only.", 403);
      if (action === "registry") return await registry(input);
      if (!supported(input)) throw new PublicationError("Unsupported or protected product.", 403);
      for (const [key, review] of tickets) if (review.expires <= Date.now()) tickets.delete(key);
      if (action === "submit") {
        const review = tickets.get(input.ticket);
        if (!review) throw new PublicationError("Expired or consumed review. Check publication history.");
        tickets.delete(input.ticket);
        const job = await review.service.publish(input, true);
        return monitor(review.service, input, job);
      }
      const service = createPublication({ ...deps, log: request.log }, input.volume, input.offerId);
      if (action === "recover") {
        if (verifying.has(input.jobId)) {
          const job = await service.status(input);
          if (!job?.canResume || job.jobId !== input.jobId) throw new PublicationError("Recovery unavailable.", 403);
          return { job: { ...job, verifying: true, canResume: false } };
        }
        return monitor(service, input, await service.resume(input, input.jobId));
      }
      const result = await service[action](input);
      if (action === "preflight" && !result.technicalPassed)
        request.log?.warn({ action, volume: input.volume, blockers: result.blockers }, "Publication preflight blocked");
      if (action === "prepare") tickets.set(result.ticket, { service, expires: Date.parse(result.expiresAt) });
      return result;
    } catch (error) {
      if (error instanceof PublicationError) {
        request.log?.warn({ action, volume: input.volume, reason: error.message }, "Publication blocked");
        return reply.code(error.status).send({ code: "ERP_PILOT_BLOCKED", message: error.message });
      }
      return reply.code(503).send({ code: "ERP_PUBLICATION",
        message: "Publication state unavailable. Check the journal and refresh status. Do not resubmit." });
    }
  };
  route("GET", path, "Read own Motive publication history", { params }, handle("status"));
  route("GET", path + "/5ml", "Read historical Motive publication", { params }, handle("five"));
  route("GET", path + "/registry/:perfumeId", "Check registered variants and declaration",
    { params: object({ shopId: uuid, perfumeId: bigint }) }, handle("registry"));
  route("POST", path + "/preflight", "Verify Motive publication without submitting",
    { params, body: strictBody(draft) }, handle("preflight"));
  route("POST", path + "/prepare", "Stage one reviewed Motive gallery",
    { params, body: strictBody({ ...reviewed, evidence, complianceConfirmed: { const: true } }) }, handle("prepare"));
  route("POST", path + "/submit", "Consume owner confirmation for one Motive import",
    { params, body: strictBody({ ...reviewed, ticket: uuid, confirmation: { ...text, maxLength: 150 } }) }, handle("submit"));
  route("POST", path + "/recover", "Resume a recorded Motive job without repeating import",
    { params, body: strictBody({ ...identity, jobId: uuid }) }, handle("recover"));
  return recoverPending;
}
