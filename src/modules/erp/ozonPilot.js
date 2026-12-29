import { setTimeout as sleep } from "node:timers/promises";
import { registryEntry, raspiv } from "./motiveRegistry.js";
import { motiveV1, marketplaceVolumeMl, motiveTitle, validMotiveVolume } from "./motiveTemplate.js";
import { checkDocumentation, fiveOffer, fiveDescription, extraMethods, fiveChecks } from "./ozonFivePilot.js";
import Ajv from "ajv";
import schema from "./ozonImportSchema.json" with { type: "json" };
import { offerKey, prepareDrafts, freshSnapshot, supportsDrafts } from "./productDrafts.js";
import { readShops } from "./skuMatchingService.js";
import { blocks, complianceCheck } from "./ozonImportPreview.js";
import { tracedMaster } from "./motiveReviewCutout.js";
import { digest } from "./erpImageStudioRunner.js";

// Dereferenced /v3/product/import request from the Stage 6.1 Ozon OpenAPI file.
// Only documentation annotations and non-validating OpenAPI format hints were removed.
const validate = new Ajv({ strict: false, allErrors: true }).compile(schema);
export const pilotDescription = "Fruits of the Musk — это мягкий и игривый аромат в цветочно-фруктовом стиле, который легко создает ощущение бархатистой нежности и непринужденного настроения. Он подойдет тем, кто выбирает живой, женственный и при этом комфортный характер композиции на каждый день.";
export const motiveId = "0a22dbb6-9ea3-48bc-b262-ef6e712a1d1b";
export const offer = "Fruits of the Musk 10ml";
export const approved = Object.freeze([
  "749731e91458bdad226cf5b01ecd98b5a50297d4a02ce1ae5bc2fd0bc91d3b1a",
  "4bf3d03e0aba7c5f9da83f82c1e2d09efde4b181b4637f083093431fb4ecbeb2",
  "b149067093c0a96f3cce4e9e4326ab69a5b9334d7b9c4d928dd6229569d3a23d",
  "686fe7884225bec334e948555eada01e6308aa668fd931db53886b848004ca6d",
]);
const fiveImages = Object.freeze(["cf205f95c5b00af6905cc9ea4535b04072bf9023bb2e8e79a44292ce1054e753", ...approved.slice(1)]);
export function pilotFor(volume) {
  if (volume === 5) return { offer: fiveOffer, approved: fiveImages, description: fiveDescription };
  if (volume === 10) return { offer, approved, description: pilotDescription };
  throw Error("Unsupported pilot volume");
}
export const checksum = payload => digest(Buffer.from(JSON.stringify(payload)));
export const scopeFor = input => ({ owner: input.staff.id, shopId: input.shopId, perfumeId: input.perfumeId });
export const inPilot = (input, volume = 10) => input.staff?.erpStaff === true && !!input.staff.id &&
  input.perfumeId === "27" && [5,10].includes(volume) && input.volume === volume && input.shopId === motiveId;

export function galleryUrls(job, id, volume = 10, identity) {
  const { approved } = identity ?? pilotFor(volume);
  const row = job?.galleries?.[0];
  if (job?.jobId !== id || job.templateVersion !== 1 || job.sourceSha256 !== (identity?.source ?? tracedMaster) ||
      job.galleries.length !== 1 || row.volume !== volume || row.images.length !== approved.length)
    throw Error(identity ? "Gallery mismatch." : "Select only the approved Fruits of the Musk " + volume + " ml gallery.");
  return row.images.map((image, i) => {
    if (image.sha256 !== approved[i]) throw Error("Approved gallery mismatch at position " + (i + 1) + ".");
    if (!image.url) throw Error("Temporary storage is not configured.");
    const url = new URL(image.url);
    const suffix = "/ozon-staging/motive/" + id + "/" + approved[i] + (i ? ".png" : ".jpg");
    if (url.origin !== "https://s3.twcstorage.ru" || url.username || url.password || url.search || url.hash ||
        !/^\/[a-z0-9.-]+$/.test(url.pathname.slice(0, -suffix.length)) || !url.pathname.endsWith(suffix))
      throw Error("Invalid staging URL.");
    return image.url;
  });
}

export function galleryDigest(id, item, volume = 10, identity) {
  const { approved } = identity ?? pilotFor(volume);
  const urls = [item.primary_image, ...item.images];
  return checksum({ jobId: id, template: 1, source: identity?.source ?? tracedMaster, identity, volume,
    images: approved.map((sha256, i) => ({ sha256, url: urls[i] })) });
}

export function validPilot(payload, volume = 10) {
  const { offer, description } = pilotFor(volume);
  if (!validate(payload) || payload.items?.length !== 1) return false;
  const item = payload.items[0];
  const fields = { offer_id: offer, name: motiveTitle("Fruits of the Musk", "унисекс", volume), type_id: 93397,
    description_category_id: 17028988, price: "6888", currency_code: "RUB", vat: "0",
    width: 50, height: volume === 5 ? 80 : 100, depth: 30, weight: volume === 5 ? 10 : 15, weight_unit: "g", dimension_unit: "mm" };
  const expected = new Map([[85, ["Унисекс Стойкие", 972992415]], [9048, ["Fruits of the Musk"]],
    [8163, [marketplaceVolumeMl(volume)]], [8205, ["1800"]], [22232, ["3303001000 - Духи.", 971397736]], [23536, ["true"]], [4191, []]]);
  return Object.keys(payload).length === 1 && Object.keys(item).length === Object.keys(fields).length + 3 &&
    Object.entries(fields).every(([k,v]) => item[k] === v) && !!item.primary_image && item.images?.length === 3 &&
    item.attributes?.length === expected.size && new Set(item.attributes.map(a => a.id)).size === expected.size &&
    item.attributes.every(a => {
      const v = a.values?.[0], pair = expected.get(a.id);
      return pair && a.complex_id === 0 && a.values?.length === 1 && v.value?.trim() &&
        (a.id === 4191 ? v.value === description : v.value === pair[0]) && v.dictionary_value_id === pair[1];
    });
}

const methods = ["/v3/product/import", "/v1/product/import/info", "/v3/product/info/list",
  "/v4/product/info/attributes", "/v1/barcode/generate", "/v4/product/info/limit"];

async function readEvidence(client, path, body) {
  try {
    return { data: await client.post(path, body, { signal: AbortSignal.timeout(15000), redirect: "error" }) };
  } catch (error) {
    // The client includes upstream response bodies. Only expose the numeric status.
    const status = /^Ozon API error for shop .* (\d{3}):/.exec(error?.message)?.[1];
    const reason = status ? "HTTP " + status : error?.name === "TimeoutError" ? "timeout" :
      error?.name === "SyntaxError" ? "invalid JSON" : "request failed";
    return { error: "Cannot verify " + path + " (" + reason + "). Run preflight again." };
  }
}

// These Ozon POSTs are queries. Never retry an import, binding or GTIN mutation.
const documentationReads = new Set(["/v3/product/list", "/v4/product/info/attributes",
  "/v1/product/marking/info/list", "/v1/product/certificate/info", "/v2/product/certificate/products/list"]);

class DocumentationError extends Error {}

function documentationReader(client, shop, wait, log) {
  return async (path, body) => {
    if (!documentationReads.has(path)) throw new DocumentationError("Unexpected documentation endpoint.");
    for (let attempt = 1; ; attempt++) {
      try {
        return await client.post(path, body, { signal: AbortSignal.timeout(15000), redirect: "error" });
      } catch (error) {
        const status = Number(error.status || /^Ozon API error for shop .* (\d{3}):/.exec(error.message)?.[1]);
        const timeout = error.name === "TimeoutError";
        const network = error.message === "fetch failed" || timeout;
        const reason = status ? "HTTP " + status : timeout ? "timeout" :
          error.name === "SyntaxError" ? "invalid JSON" : "request failed";
        const header = error.retryAfter;
        const retryAfter = !header ? 0 : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
        const delay = Math.max(1000 * 2 ** (attempt - 1), retryAfter || 0);
        const retry = attempt < 3 && delay <= 15000 && (network || [408,429,500,502,503,504].includes(status));
        log?.warn({ shop, path, reason, attempt, retry }, "Publication documentation read failed");
        if (!retry) {
          const action = status === 429 ? "Rate limit reached. Wait before rechecking availability." :
            [401,403].includes(status) ? "Check API access for this shop." : "Recheck availability before publishing.";
          throw new DocumentationError(shop + " " + path + " (" + reason + "). " + action);
        }
        await wait(delay);
      }
    }
  };
}

function permissionError({ data, error }, volume, general, hasGtin = false) {
  if (error) return error;
  if (!Array.isArray(data?.roles) || !data.roles.every(r =>
    Array.isArray(r?.methods) && r.methods.every(m => typeof m === "string")))
    return "Unexpected /v1/roles response. Permissions unverified.";
  const permissions = new Set(data.roles.flatMap(r => r.methods));
  const extra = general && !hasGtin ? extraMethods.filter(path => !path.includes("/marking/")) : extraMethods;
  const missing = (general || volume === 5 ? [...methods, ...extra] : methods).filter(m => !permissions.has(m));
  return missing.length ? "Missing Ozon permissions: " + missing.join(", ") : null;
}

function categoryError({ data, error }) {
  if (error) return error;
  const malformed = "Unexpected /v1/description-category/tree response. Availability unverified.";
  if (!Array.isArray(data?.result) || !data.result.length) return malformed;
  const matches = data.result.flatMap(root => Array.isArray(root?.children)
    ? root.children.filter(c => c?.description_category_id === 17028988).map(category => ({ root, category })) : []);
  if (!matches.length) return "Category 17028988 absent from the returned Ozon tree.";
  if (matches.length !== 1) return "Ambiguous category 17028988 in the Ozon tree.";
  const { root, category } = matches[0];
  if (root.disabled === true) return "Parent of category 17028988 disabled.";
  if (category.disabled === true) return "Category 17028988 disabled.";
  if (!Array.isArray(category.children)) return malformed;
  const types = category.children.filter(t => t?.type_id === 93397);
  if (!types.length) return "Type 93397 absent from category 17028988.";
  if (types.length !== 1) return malformed;
  if (types[0].disabled === true) return "Type 93397 disabled.";
  return [root, category, types[0]].every(node => node.disabled === false) ? null : malformed;
}

export function supported(input) {
  return input.shopId === motiveId && input.staff?.erpStaff === true && !!input.staff.id &&
    /^[1-9]\d{0,18}$/.test(input.perfumeId) && Object.hasOwn(motiveV1.volumes, input.volume) &&
    typeof input.offerId === "string" && ![offer, fiveOffer].some(id => offerKey(id) === offerKey(input.offerId)) &&
    !(input.perfumeId === "27" && [5,10].includes(input.volume));
}

export async function pilotPreflight({ db, snapshots, staging, ozonFactory, wait = sleep, log }, input, volume = 10, general = false) {
  const { offer, description } = general ? { offer: input.offerId } : pilotFor(volume);
  const result = { checks: [], blockers: [], payload: null, publicVerified: false, publishable: false };
  const check = (ok, good, bad) => (ok ? result.checks : result.blockers).push(ok ? good : bad);
  if (general ? !supported(input) : !inPilot(input, volume)) {
    result.blockers.push(general ? "Unsupported or already published product." : "Staff only. Pilot requires the Motive account, perfume 27 and exactly " + volume + " ml.");
    return result;
  }
  const shop = (await readShops(db)).find(s => s.id === input.shopId);
  const entry = snapshots.get(input.shopId);
  if (!shop || !supportsDrafts(shop)) result.blockers.push("Only active Motive Parfuma is supported.");
  if (!freshSnapshot(entry)) result.blockers.push("Refresh marketplace synchronization.");
  if (result.blockers.length) return result;
  const client = entry.client;
  const [roles, tree, master, prepared] = await Promise.all([
    readEvidence(client, "/v1/roles", {}), readEvidence(client, "/v1/description-category/tree", { language: "DEFAULT" }),
    db.from("perfumes").select("name,gender,images:perfume_images(is_primary,image_type,image_url)")
      .eq("id",input.perfumeId).eq("is_archived",false).maybeSingle(),
    prepareDrafts(db, shop, entry, input.perfumeId, [volume], input.description, input.staff),
  ]);
  const permissions = permissionError(roles, volume, general);
  const availability = categoryError(tree);
  check(!permissions, "Staff session and Motive API permissions verified.", permissions);
  check(!availability, "Category 17028988 and type 93397 active.", availability);
  const masters = master.data?.images?.filter(i => i.is_primary && i.image_type === "master");
  if (!general) check(!master.error && master.data?.name === "Fruits of the Musk" && master.data?.gender === "U" &&
    masters?.length === 1 && masters[0].image_url?.endsWith("/27/master-v1-" + tracedMaster + ".webp"),
    "Approved Fruits master verified.", "Active fragrance or approved master revision changed.");
  if (!general && input.description !== description) result.blockers.push("Description differs from the reviewed Fruits of the Musk text.");
  result.blockers.push(...prepared.issues.map(i => i.message));
  const preview = prepared.importPreview;
  if (!preview || !prepared.drafts.length) return result;
  for (const c of [...preview.shared, ...preview.volumes[0].checks]) {
    if (c.message === complianceCheck || c.message === "Approved primary image required.") continue;
    (blocks(c) ? result.blockers : result.checks).push(c.message);
  }
  const item = preview.payload.items[0];
  const draft = prepared.drafts[0];
  if (general) {
    check(!master.error && master.data?.name === draft.perfume.name && master.data.gender === draft.perfume.gender &&
      masters?.length === 1 && input.description?.includes(draft.perfume.name), "Active master verified.", "Check the master and exact fragrance name in the description.");
    try {
      const entry = await registryEntry(db, input.perfumeId, volume);
      if (draft.variantId !== entry.variantId) throw Error("Registry variant differs from the prepared quantity.");
      const mapped = await db.from("shop_products").select("sku").eq("shop_id", input.shopId)
        .eq("perfume_id", input.perfumeId).eq("volume_ml", volume)
        .eq("is_active", true).eq("is_archived", false).maybeSingle();
      if (mapped.error || mapped.data) throw Error("Motive mapping already exists or could not be verified.");
      if (entry.gtin && !permissions) {
        const markingPermission = permissionError(roles, volume, general, true);
        if (markingPermission) {
          result.blockers.push(markingPermission);
          return result;
        }
      }
      const source = entry.gtin === null ? null : snapshots.get(raspiv)?.client ?? ozonFactory?.("raspiv");
      result.documentation = await checkDocumentation(entry, volume, item.offer_id,
        source && { post: documentationReader(source, "Raspiv", wait, log) },
        documentationReader(client, "Motive", wait, log));
    } catch (error) {
      const known = /^(Missing|Registry|Conflicting|Source|Raspiv|Offer|Motive|Declaration|Refresh|Marking|Incomplete certificate|Invalid certificate|Inconsistent certificate)/;
      const message = error instanceof DocumentationError || known.test(error.message) ? error.message :
        "Documentation lookup failed. Check the registry and Raspiv connection, then recheck availability.";
      result.blockers.push(volume + " ml: " + message);
      return result;
    }
  } else if (volume === 5) {
    try {
      result.documentation = await fiveChecks(db, snapshots, async (path, body) => {
        const response = await readEvidence(client, path, body);
        if (response.error) throw Error(response.error);
        return response.data;
      });
    } catch { result.blockers.push("Refresh Raspiv and verify registry, marking, offer availability and declaration."); }
  }
  result.payload = preview.payload;
  if (item.offer_id !== offer || item.price !== String(motiveV1.volumes[volume].price) || prepared.drafts[0].templateVersion !== 1 ||
      (!general && draft.perfume.originalBrand !== "Montale")) result.blockers.push("Product identity or price mismatch.");
  if (!staging || !input.stagingJobId) result.blockers.push("Generate the " + volume + " ml gallery before publication.");
  else {
    try {
      const job = await staging.inspect(input.stagingJobId, scopeFor(input));
      if (!["generated","failed","staged"].includes(job.status)) throw Error("Invalid staging state.");
      if (general) {
        const approved = job.galleries[0].images.map(image => image.sha256);
        if (job.gender !== draft.perfume.gender || job.name !== draft.perfume.name ||
            approved.length !== (job.gender === "U" ? 4 : 3) || new Set(approved).size !== approved.length ||
            !approved.every(hash => /^[a-f0-9]{64}$/.test(hash)) || !/^[a-f0-9]{64}$/.test(job.sourceSha256) ||
            !masters[0].image_url.endsWith("/" + input.perfumeId + "/master-v1-" + job.sourceSha256 + ".webp")) throw Error();
        result.identity = { ...result.documentation, offer, price: item.price, approved, source: job.sourceSha256 };
      }
      const [primary, ...rest] = galleryUrls(job, input.stagingJobId, volume, result.identity);
      item.primary_image = primary;
      item.images = rest;
      result.galleryChecksum = galleryDigest(input.stagingJobId, item, volume, result.identity);
      result.stagingExpiresAt = job.expiresAt;
      result.checks.push("Approved image hashes and gallery order verified.");
      result.publicVerified = job.status === "staged" && job.galleries[0].images.every(f => f.publicVerified === true);
      if (result.publicVerified) result.checks.push("All public images verified.");
      else if (job.status === "staged") result.blockers.push("Public image verification failed.");
    } catch (e) {
      result.blockers.push(/^(Approved gallery mismatch at position [1-4]\.|Select only the approved Fruits of the Musk (?:5|10) ml gallery\.|Temporary storage is not configured\.|Invalid staging URL\.)$/.test(e.message)
        ? e.message : "Staging unavailable. Check owner, selection, expiry, local files and public image checksums.");
    }
  }
  if (general && (!result.identity || !result.galleryChecksum)) return result;
  const valid = general ? validate(result.payload) && validMotiveVolume(item, volume) : validPilot(result.payload, volume);
  const issue = general && !valid && validate.errors?.[0];
  check(valid, "OpenAPI and product payload checks passed.", issue
    ? volume + " ml payload " + issue.instancePath + " " + issue.message + "."
    : "Incomplete or invalid " + volume + " ml import payload.");
  if (entry !== snapshots.get(input.shopId) || !freshSnapshot(entry)) result.blockers.push("Coverage changed. Refresh and retry.");
  result.checksum = checksum(result.payload);
  return result;
}
