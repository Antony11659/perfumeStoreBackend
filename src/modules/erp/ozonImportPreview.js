import { motiveV1 as template, marketplaceVolumeMl, validMotiveVolume, sampleExempt } from "./motiveTemplate.js";

const check = (status, message) => ({ status, message });
const error = message => check("Blocking error", message);
const unknown = message => check("Unverified", message);
const valid = message => check("Validated", message);
const missing = message => check("Missing", message);
export const blocks = c => !["Validated", "Configured"].includes(c.status);

export const complianceCheck = "Verify regulatory applicability of shelf life, customs, marking, tax treatment, image rights and marketplace disclosures.";

const types = { 85: "String", 8229: "String", 8205: "Integer", 22232: "String",
  23536: "Boolean", 9048: "String", 8163: "Decimal", 4191: "String" };

// Only fixed read endpoints. Missing evidence must never count as a successful check.
async function evidence(client, brand) {
  const category = { description_category_id: template.categoryId, type_id: template.typeId };
  const path = "/v1/description-category/attribute";
  const read = async (url, body) => {
    try {
      return await client.post(url, body, { signal: AbortSignal.timeout(10000), redirect: "error" });
    } catch { return null; }
  };
  const values = attribute_id => read(path + "/values", { ...category, attribute_id, language: "DEFAULT", last_value_id: 0, limit: 100 });
  const [schema, brands, customs, type, limits] = await Promise.all([
    read(path, { ...category, language: "DEFAULT" }),
    read(path + "/values/search", { ...category, attribute_id: 85, value: brand, limit: 100 }),
    values(22232), values(8229), read("/v4/product/info/limit", {}),
  ]);
  return { schema: schema?.result, dictionaries: { 85: brands, 22232: customs, 8229: type }, limits };
}

function categoryChecks({ schema, dictionaries }, draft) {
  const checks = [];
  if (!Array.isArray(schema) || !schema.length) checks.push(unknown("Category definitions unavailable."));
  else {
    for (const [id, type] of Object.entries(types)) {
      const field = schema.find(a => a.id === Number(id));
      if (field?.type !== type || ([85, 8205, 8229, 22232, 23536].includes(Number(id)) && field.is_required !== true) || field.attribute_complex_id || Boolean(field.dictionary_id) !== (id in dictionaries))
        checks.push(error("Check category definition for attribute " + id + "."));
    }
    for (const field of schema) {
      // type_id supersedes 8229. A newly mandatory field needs an explicit mapping.
      if (field.is_required && !(field.id in types)) checks.push(missing("Required attribute " + field.id + "."));
    }
  }
  for (const [id, response] of Object.entries(dictionaries)) {
    const attr = draft.attributes.find(a => a.id === Number(id));
    const key = id === "8229" ? template.typeId : attr.dictionaryId;
    const label = id === "8229" ? template.customs.name : id === "22232"
      ? template.customs.code + " - " + template.customs.name + "." : attr.value;
    const row = Array.isArray(response?.result) && response.result.find(r => r.id === key);
    if (!row) checks.push(unknown("Cannot confirm dictionary ID " + key + " for " + id + "."));
    else if (row.value !== label) checks.push(error("Dictionary label mismatch for " + id + "."));
  }
  return checks.length ? checks : [valid("Category, type, attribute definitions and dictionary mappings match Ozon.")];
}

function capacity(limits, count) {
  const quotas = [limits?.daily_create, limits?.total];
  if (quotas.some(q => ![q?.limit, q?.usage].every(n => Number.isSafeInteger(n) && n >= 0)))
    return unknown("Creation limits unavailable.");
  const remaining = quotas.map(q => q.limit - q.usage);
  if (Math.min(...remaining) < count) return error("Insufficient daily or total creation capacity.");
  if (limits.total.quota_by_category?.length) return unknown("Check category-specific creation limits.");
  return valid("Available creation slots · " + remaining[0] + " daily · " + remaining[1] + " total. No slots reserved.");
}

// Stage 5 supplies trusted inspection metadata, never client assertions or a URL to fetch here.
export function imageFields(set) {
  if (!set) return { fields: {}, check: missing("Approved primary image required.") };
  const { primary, gallery } = set;
  const bad = { fields: {}, check: error("Check image approval, public access, format, size, dimensions and gallery order.") };
  if (!primary || !Array.isArray(gallery) || gallery.length > 49) return bad;
  const all = [primary, ...gallery];
  const urls = new Set();
  for (const image of all) {
    if (image?.approved !== true || image.publicVerified !== true || !["jpg", "png"].includes(image.format) ||
        ![image.width, image.height, image.sizeBytes].every(Number.isSafeInteger) ||
        image.width < 200 || image.width > 4320 || image.height < 200 || image.height > 7680 ||
        image.sizeBytes < 1 || image.sizeBytes > 10000000 || typeof image.url !== "string" || !URL.canParse(image.url)) return bad;
    const url = new URL(image.url);
    if (url.protocol !== "https:" || url.username || url.password || url.hash || urls.has(url.href) ||
        !url.hostname.includes(".") || /(\.local|\.localhost|\.\d+)$/i.test(url.hostname)) return bad;
    urls.add(url.href);
  }
  return { fields: { primary_image: primary.url, images: gallery.map(i => i.url) }, check: valid("Approved image metadata.") };
}

function itemPreview(d, images, customs) {
  const checks = [];
  if (!d.offerId.trim() || [...d.offerId].length > 50 || [...d.title].length > 200 ||
      d.title.split(/\s+/).some(word => [...word].length > 27) || /[^.,!?;:]{151}|[<>]|\p{Extended_Pictographic}/u.test(d.title))
    checks.push(error("Review title or Offer ID against seller naming guidance (200 and 50 characters)."));
  const marking = d.attributes.filter(a => a.id === 23536);
  const required = !sampleExempt(d.volumeMl);
  if (template.marking !== true || d.marking !== required || marking.length !== 1 ||
      marking[0].value !== String(required) || marking[0].dictionaryId != null)
    checks.push(error("Motive requires exactly one mandatory marking attribute 23536 with string value " + required + "."));
  const config = template.volumes[d.volumeMl];
  const declared = marketplaceVolumeMl(d.volumeMl);
  if (!config || !Object.entries(config).every(([k, v]) => Number.isSafeInteger(v) && v > 0 && d[k] === v) ||
      d.currency !== template.currency || d.dimensionUnit !== template.dimensionUnit || d.weightUnit !== template.weightUnit ||
      d.categoryId !== template.categoryId || d.typeId !== template.typeId ||
      !declared || d.marketplaceVolumeMl !== declared)
    checks.push(error("Volume, price, packaging, category or units differ from template."));
  if (!checks.length) checks.push(valid("Naming lengths, registered volume, price, currency and packaging."));
  const media = imageFields(images);
  checks.push(media.check);
  const item = {
    offer_id: d.offerId, name: d.title, description_category_id: d.categoryId, type_id: d.typeId,
    price: String(d.price), vat: "0", currency_code: d.currency, width: d.width, height: d.height, depth: d.depth,
    dimension_unit: d.dimensionUnit, weight: d.weight, weight_unit: d.weightUnit, ...media.fields,
    attributes: d.attributes.map(a => ({
      complex_id: 0, id: a.id, values: [{
        ...(a.dictionaryId ? { dictionary_value_id: a.dictionaryId } : {}),
        value: a.id === 22232 && customs?.value === template.customs.code + " - " + template.customs.name + "."
          ? customs.value : a.value,
      }],
    })),
  };
  if (!validMotiveVolume(item, d.volumeMl))
    checks.push(error("Motive title and attribute 8163 must both declare " + declared + " ml for this offer."));
  return { item, volumeMl: d.volumeMl, checks };
}

// Called only after fresh coverage, approved grouping, identity and offer collision checks.
export async function buildImportPreview(client, drafts, imagesByVolume = new Map()) {
  const first = drafts[0];
  const data = await evidence(client, first.ozonBrand);
  const shared = [
    check("Configured", "Motive v" + template.version + " · no VAT, automatic barcode, shelf life, customs and marking defaults."),
    valid("Active master, fresh coverage, eligible variants, grouping and active/archived offer checks."),
    ...categoryChecks(data, first), capacity(data.limits, drafts.length),
    check("Configured", "VAT string 0. Barcode omitted until product identity is verified."),
    unknown(complianceCheck),
  ];
  if (drafts.length > 100 || new Set(drafts.map(d => d.offerId)).size !== drafts.length ||
      drafts.some(d => d.grouping !== first.grouping || d.ozonBrand !== first.ozonBrand || d.description !== first.description))
    shared.push(error("Inconsistent grouping, description, brand, batch size or duplicate offers."));
  const customs = data.dictionaries[22232]?.result;
  const label = Array.isArray(customs) && customs.find(v => v.id === template.customs.dictionaryId);
  const rows = drafts.map(d => itemPreview(d, imagesByVolume.get(d.volumeMl), label));
  return { publishable: false, shared, volumes: rows.map(({ volumeMl, checks }) => ({ volumeMl, checks })),
    payload: { items: rows.map(r => r.item) } };
}
