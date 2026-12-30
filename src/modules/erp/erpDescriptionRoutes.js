import { createTextService, TextError } from "../../lib/openaiText.js";
import { createOzonClient } from "../ozon/ozonClient.js";
import { bigint, maxId, object, standardErrors, text, uuid } from "./erpSkuRoutes.js";
import { readShops, readBrandNames } from "./skuMatchingService.js";
import { supportsDrafts } from "./productDrafts.js";
import { hasDesigner, validateDescription } from "./descriptionPolicy.js";
import { collectSources } from "./descriptionSources.js";
import { descriptionRequest, checkOutput, promptVersion } from "./descriptionPrompt.js";

const array = items => ({ type: "array", items });
const strings = array(text);
const count = { type: "integer", minimum: 0 };
const validation = object({ valid: { type: "boolean" }, errors: strings });
const source = object({ id: text, origins: array(object({ shop: text, productId: text })) });
const generated = object({
  description: text, warnings: strings, missingInformation: strings, usedSourceIds: strings, sources: array(source),
  validation, model: text, promptVersion: count, generatedAt: text,
  usage: { ...object({ inputTokens: count, outputTokens: count, totalTokens: count }), nullable: true },
});

async function generate(context, service) {
  const { perfume, brands } = context;
  const family = perfume.fragrance_family?.trim();
  if (!family || !/[a-zа-я]/iu.test(family) || /^(unknown|none|n\/a|other|неизвестно)$/iu.test(family) ||
      hasDesigner(family, brands) || !["U", "M", "W"].includes(perfume.gender) || !perfume.variants?.length) {
    throw new TextError("facts", "Insufficient verified fragrance information. Enter a manual description.");
  }
  const { references, warnings } = await collectSources(context).catch(() => ({
    references: [], warnings: ["Reference lookup unavailable. Only verified master information was used."],
  }));
  const sources = [{ id: "master", origins: [] }, ...references.map(({ id, origins }) => ({ id, origins }))];
  const request = descriptionRequest(perfume, references);
  function validateOutput(output) {
    checkOutput(output, sources);
    const errors = validateDescription(output.description, perfume, brands);
    if (!output.description.includes(perfume.name)) errors.push("The generated fragrance name does not match the catalog.");
    if (errors.length) throw new TextError("invalid", errors.join(" "));
    if ([...output.warnings, ...output.missingInformation].some(s => hasDesigner(s, brands))) {
      throw new TextError("invalid", "Designer reference detected in generated metadata.");
    }
  }

  let result = await service.generate(request);
  try {
    validateOutput(result.output);
  } catch (error) {
    if (!(error instanceof TextError) || error.code !== "invalid") throw error;
    // Only retry completed, parsed responses. Never feed rejected model text back as instructions.
    result = await service.generate({
      ...request,
      instructions: request.instructions + "\nWrite a fresh description correcting these validation errors: " + error.message,
    });
    validateOutput(result.output);
  }
  const { output, model, usage } = result;
  if (!references.length) warnings.push("Master catalog only. No reference text was used.");
  return {
    ...output, warnings: [...warnings, ...output.warnings], sources, model, usage, promptVersion,
    generatedAt: new Date().toISOString(), validation: { valid: true, errors: [] },
  };
}

export default async function erpDescriptionRoutes(app, { db, ozonFactory = createOzonClient,
  env = process.env, service = createTextService({ env }) }) {
  // Coalesce overlapping requests per fragrance, never cache completed descriptions.
  const pending = new Map();
  for (const action of ["generate", "validate"]) {
    const manual = action === "validate";
    const body = manual ? object({ perfumeId: bigint, description: { ...text, maxLength: 10000 } })
      : object({ perfumeId: bigint, sourcePreference: { ...text, enum: ["auto", "master", "raspiv", "laDeParfum"] } }, ["perfumeId"]);
    app.post("/marketplaces/shops/:shopId/descriptions/" + action, {
      schema: {
        tags: ["ERP"], security: [{ erpBearer: [] }], params: object({ shopId: uuid }), body,
        response: { ...standardErrors, 200: manual ? validation : generated },
      },
      preValidation: async (req, reply) => {
        if (typeof req.body?.perfumeId !== "string" || (manual && typeof req.body.description !== "string") ||
            Object.keys(req.body).some(k => !Object.hasOwn(body.properties, k))) {
          return reply.code(400).send({ code: "ERP_DESCRIPTION_INPUT", message: "Invalid description request." });
        }
      },
    }, async (req, reply) => {
      const { perfumeId, sourcePreference: preference = "auto" } = req.body;
      const { shopId } = req.params;
      const fail = (status, code, message) => reply.code(status).send({ code: "ERP_DESCRIPTION_" + code, message });
      try {
        if (BigInt(perfumeId) > maxId) return fail(400, "INPUT", "Invalid fragrance ID.");
        const shops = await readShops(db);
        const shop = shops.find(s => s.id === shopId);
        if (!shop || !supportsDrafts(shop)) return fail(400, "SHOP", "Descriptions are available for active Motive only.");
        const [{ data: perfume, error }, brands] = await Promise.all([
          db.from("perfumes").select("id:id::text,name,gender,fragrance_family,brand:brands(name),variants:perfume_variants(volume_ml)")
            .eq("id", perfumeId).eq("is_archived", false).maybeSingle(),
          readBrandNames(db),
        ]);
        if (error) throw new Error("Master read failed");
        if (!perfume || perfume.id !== perfumeId) return fail(404, "MASTER", "Active fragrance not found.");
        if (!perfume.brand?.name || !perfume.name?.trim() || hasDesigner(perfume.name, [...brands, perfume.brand.name])) {
          return fail(409, "IDENTITY", "Review the master name and original brand before creating marketplace content.");
        }
        brands.push(perfume.brand.name);
        if (manual) {
          const errors = validateDescription(req.body.description, perfume, brands);
          return { valid: !errors.length, errors };
        }
        if (env.ERP_AI_DESCRIPTION_ENABLED !== "true") return fail(503, "DISABLED", "AI generation is disabled. Manual entry is available.");
        if (!service.configured) return fail(503, "CREDENTIALS", "OpenAI credentials are missing. Manual entry is available.");
        const key = shopId + ":" + perfumeId;
        if (pending.has(key)) {
          const current = pending.get(key);
          if (current.preference !== preference) return fail(409, "BUSY", "A different generation request is already in progress.");
          return await current.task;
        }
        const task = generate({ db, shops, perfume, brands, ozonFactory, preference }, service);
        pending.set(key, { preference, task });
        try { return await task; } finally { pending.delete(key); }
      } catch (error) {
        if (error instanceof TextError) {
          return fail(["invalid", "facts"].includes(error.code) ? 409 : 503, error.code.toUpperCase(), error.message);
        }
        return fail(503, "UNAVAILABLE", "Could not verify the catalog or generate text. Try again later.");
      }
    });
  }
}
