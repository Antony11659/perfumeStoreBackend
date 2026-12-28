import { bigint, object, text, uuid, volume } from "./erpSkuRoutes.js";
import { createPublication, PublicationError, reviews } from "./ozonPublication.js";
import { motiveId, pilotFor } from "./ozonPilot.js";

// Reject unexpected overrides instead of allowing Fastify to strip them before validation.
const strictBody = (fields, required) => ({ ...object(fields, required), additionalProperties: { not: {} } });

export function registerPublication(route, deps) {
  registerPilot(route, deps, 10);
  registerPilot(route, deps, 5);
}

function registerPilot(route, deps, ml) {
  const service = createPublication(deps, ml);
  const path = "/marketplaces/shops/:shopId/publication" + (ml === 5 ? "/5ml" : "");
  const params = object({ shopId: uuid });
  const draft = { perfumeId: bigint, volume, description: { ...text, maxLength: 4000 }, stagingJobId: uuid };
  const sha = { ...text, pattern: "^[0-9a-f]{64}$" };
  const reviewed = { ...draft, checksum: sha, galleryChecksum: sha };
  const evidence = strictBody(Object.fromEntries(reviews.map(key => [key, { ...text, minLength: 8, maxLength: 500 }])));
  const handle = action => async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!request.erpStaff?.erpStaff) return reply.code(403).send({ code: "ERP_STAFF", message: "Staff required." });
    const input = { ...request.body, ...request.params, staff: request.erpStaff };
    try {
      if (action === "status") return { job: await service.status({ ...input, perfumeId: "27", volume: ml }),
        reviewedDescription: input.shopId === motiveId ? pilotFor(ml).description : undefined };
      if (action === "recover") return { job: await service.resume(input, input.jobId) };
      if (action === "submit") return { job: await service.publish(input) };
      return await service[action](input);
    } catch (error) {
      if (error instanceof PublicationError)
        return reply.code(error.status).send({ code: "ERP_PILOT_BLOCKED", message: error.message });
      return reply.code(503).send({ code: "ERP_PUBLICATION",
        message: "Publication state unavailable. Check the journal and refresh status. Do not resubmit." });
    }
  };
  route("GET", path, "Read own Motive publication status", { params }, handle("status"));
  route("POST", path + "/preflight", "Inspect Motive publication without submitting",
    { params, body: strictBody(draft, ["perfumeId", "volume", "description"]) }, handle("preflight"));
  route("POST", path + "/prepare", "Stage and verify one reviewed Motive gallery",
    { params, body: strictBody({ ...reviewed, evidence, ...(ml === 5 ? { declarationCoversFive: { const: true } } : {}), complianceConfirmed: { const: true } }) }, handle("prepare"));
  route("POST", path + "/submit", "Consume owner confirmation for one Motive import",
    { params, body: strictBody({ ...reviewed, ticket: uuid, confirmation: { ...text, maxLength: 150 } }) }, handle("submit"));
  route("POST", path + "/recover", "Resume a recorded Motive job without repeating import",
    { params, body: strictBody({ perfumeId: bigint, volume, jobId: uuid }) }, handle("recover"));
}
