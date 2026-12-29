import sharp from "sharp";
import { marketplaceVolumeMl } from "./motiveTemplate.js";
import { digest } from "./erpImageStudioRunner.js";

export function identifier(value) {
  if (!["string", "number"].includes(typeof value)) return null;
  if (typeof value === "number" && !Number.isSafeInteger(value)) return null;
  return /^[1-9]\d{0,18}$/.test(String(value)) && BigInt(value) <= 9223372036854775807n ? String(value) : null;
}

function money(value) {
  return typeof value === "string" && /^\d+(\.\d{1,2})?$/.test(value) ? Number(value) : NaN;
}

// An owner-confirmed correction applies only to the same persisted job and live identity.
// Never rewrite the submitted payload or normalize arbitrary differences on other cards.
export function reconciliationItem(job) {
  const item = job.payload.items[0];
  const correction = job.volumeCorrection;
  if (!correction) return item;
  const fields = ["jobId", "shopId", "perfumeId", "volume", "offerId", "taskId", "productId", "sku", "payloadChecksum"];
  if (!job.identity?.variantId || correction.variantId !== job.identity.variantId ||
      fields.some(key => !job[key] || correction[key] !== job[key]) ||
      correction.original !== String(job.volume) || correction.live !== marketplaceVolumeMl(job.volume))
    throw Error("Manual volume correction identity mismatch.");
  const copy = structuredClone(item);
  const attributes = copy.attributes.filter(a => a.id === 8163);
  if (attributes.length !== 1 || attributes[0].values.length !== 1 ||
      attributes[0].values[0].value !== correction.original)
    throw Error("Manual volume correction source mismatch.");
  attributes[0].values[0].value = correction.live;
  return copy;
}

export function differences(item, product, details) {
  const issues = [];
  for (const field of ["offer_id", "name", "description_category_id", "type_id", "currency_code"]) {
    if (item[field] !== product[field]) issues.push(field);
  }
  for (const field of ["offer_id","name","description_category_id","type_id","width","height","depth",
    "dimension_unit","weight","weight_unit"]) if (item[field] !== details[field]) issues.push("attributes." + field);
  if (money(product.price) !== money(item.price)) issues.push("price");
  if (money(product.vat) !== money(item.vat)) issues.push("VAT");
  if (product.is_archived !== false || product.is_autoarchived === true) issues.push("archive state");
  if (identifier(details.id) !== identifier(product.id) || identifier(details.sku) !== identifier(product.sku)) issues.push("product ID or SKU");
  for (const { id, values: [expected] } of item.attributes) {
    const rows = details.attributes?.filter(a => a.id === id) ?? [];
    const actual = rows[0]?.values?.[0];
    if (rows.length !== 1 || rows[0].values?.length !== 1 || (rows[0].complex_id ?? 0) !== 0 ||
        (actual?.dictionary_value_id ?? 0) !== (expected.dictionary_value_id ?? 0) ||
        (id === 8163 ? (!/^\d+(?:[.,]\d+)?$/.test(actual?.value) || Number(String(actual.value).replace(",", ".")) !== Number(expected.value)) : actual?.value !== expected.value))
      issues.push("attribute " + id);
  }
  return issues;
}

// Compare both the whole image and small regions so a changed volume badge cannot hide in a global average.
export async function consistentImage(original, remote) {
  const normalize = async data => {
    const image = sharp(data, { limitInputPixels: 34000000, failOn: "warning" });
    const m = await image.metadata();
    if (!["jpeg","png","webp"].includes(m.format) || m.width < 300 || m.height < 400 ||
        Math.abs(m.width / m.height - 0.75) > 0.005 || (m.pages ?? 1) !== 1) throw Error("Unexpected gallery image.");
    return image.resize(300,400).flatten({ background: "white" }).toColourspace("srgb").raw().toBuffer();
  };
  const [a,b] = await Promise.all([normalize(original), normalize(remote)]);
  let total = 0;
  const tiles = new Float64Array(1200);
  for (let i = 0; i < a.length; i++) {
    const delta = Math.abs(a[i] - b[i]);
    total += delta;
    const tile = Math.floor(i / 9000) * 30 + Math.floor((i % 900) / 30);
    tiles[tile] += delta;
  }
  return total / a.length <= 6 && Math.max(...tiles) / 300 <= 18;
}

export async function verifyGallery(product, expected, original, fetcher = fetch) {
  if (product.primary_image?.length !== 1 || !Array.isArray(product.images) || ![3,4].includes(expected.length) || product.images.length !== expected.length - 1)
    throw Error("Expected one primary image and the approved supporting images.");
  const urls = [...product.primary_image, ...product.images];
  if (new Set(urls).size !== expected.length) throw Error("Duplicate gallery URLs.");
  const evidence = [];
  for (const [index, raw] of urls.entries()) {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.port || url.username || url.password || !/^([a-z0-9-]+\.)+ozone\.ru$/.test(url.hostname))
      throw Error("Gallery is not on the Ozon CDN.");
    const response = await fetcher(url, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(15000) });
    if (response.status !== 200 || !/^image\/(jpeg|png|webp)$/i.test(response.headers.get("content-type")) || !response.body) {
      await response.body?.cancel();
      throw Error("CDN image unavailable.");
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 10000000) throw Error("CDN image too large.");
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    const source = await original(expected[index]);
    if (digest(source) !== expected[index] || !await consistentImage(source, bytes))
      throw Error("Gallery content mismatch at position " + (index + 1) + ".");
    evidence.push({ source: digest(source), remote: digest(bytes) });
  }
  return evidence;
}
