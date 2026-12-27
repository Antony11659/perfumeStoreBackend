import { bigint, object, uuid } from "./erpSkuRoutes.js";

export function registerStaging(route, staging) {
  const params = object({ shopId: uuid, perfumeId: bigint, jobId: uuid });
  const path = "/marketplaces/shops/:shopId/infographics/:perfumeId/jobs/:jobId";
  for (const [method, suffix, action, summary] of [
    ["GET", "", "status", "Read private image staging progress"],
    ["GET", "/preview", "restore", "Restore temporary image previews"],
    ["POST", "", "stage", "Stage or retry a temporary Motive gallery"],
  ]) {
    route(method, path + suffix, summary,
      { params }, async (request, reply) => {
        reply.header("Cache-Control", "private, no-store");
        const { jobId, shopId, perfumeId } = request.params;
        const scope = { shopId, perfumeId, owner: request.erpStaff.id };
        try {
          return await staging[action](jobId, scope);
        } catch {
          return reply.code(404).send({ code: "ERP_STAGING_UNAVAILABLE", message: "Temporary gallery unavailable or expired." });
        }
      });
  }
}
