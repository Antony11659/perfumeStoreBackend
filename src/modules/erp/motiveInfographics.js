import { cleanBackground } from "./motiveBackground.js";
import { reviewCutout } from "./motiveReviewCutout.js";
import sharp from "sharp";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { hasDesigner } from "./descriptionPolicy.js";
import { readBrandNames } from "./skuMatchingService.js";
import { motiveV1 } from "./motiveTemplate.js";
import { motiveArt as t } from "./motiveInfographicV1.js";

const sha = data => createHash("sha256").update(data).digest("hex");
const svg = (body, width = t.width, height = t.height) => Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '">' + body + '</svg>');
const text = (value, y, size, color, spacing = 0, x = t.width / 2) =>
  '<text text-anchor="middle" x="' + x + '" y="' + y + '" font-family="' + t.font +
  '" font-weight="bold" font-size="' + size + '" fill="' + color + '" letter-spacing="' + spacing + '">' +
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + '</text>';

export async function readMotiveSource(db, perfumeId) {
  if (!/^[1-9]\d*$/.test(String(perfumeId))) throw Error("Invalid perfume ID");
  const { data, error } = await db.from("perfumes")
    .select("name,gender,brand:brands(name),variants:perfume_variants(volume_ml),images:perfume_images(id,image_type,is_primary,image_url)")
    .eq("id", perfumeId).eq("is_archived", false).single();
  if (error || !data?.brand?.name) throw Error("Active perfume and original brand required");
  const masters = data.images.filter(i => i.is_primary && i.image_type === "master");
  if (masters.length !== 1 || !masters[0].image_url) throw Error("One primary master image required");
  const url = new URL(masters[0].image_url);
  const match = /^\/[a-z0-9.-]+\/perfume-library\/perfumes\/(\d+)\/master-v1-([a-f0-9]{64})\.webp$/.exec(url.pathname);
  if (url.origin !== "https://s3.twcstorage.ru" || url.username || url.password || url.search || url.hash ||
      match?.[1] !== String(perfumeId)) throw Error("Review master image location");
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: "error" });
  if (!response.ok) throw Error("Master image unavailable");
  const source = Buffer.from(await response.arrayBuffer());
  if (sha(source) !== match[2]) throw Error("Master checksum mismatch");
  return { perfumeId, name: data.name, gender: data.gender, brand: data.brand.name, brands: await readBrandNames(db),
    registered: data.variants.map(v => v.volume_ml), imageId: masters[0].id, source };
}

export async function checkAssets(root = t.assets) {
  const files = new Set([t.background, ...Object.values(t.bottles), ...Object.values(t.guides).flat()]);
  for (const file of files) {
    try {
      const image = sharp(join(root, file));
      const { width, height, format } = await image.metadata();
      if (format !== "png" || width < t.width || (file !== t.background && width * 4 !== height * 3)) throw Error();
      await image.resize(16).toBuffer();
    } catch { throw Error("Missing or invalid 3:4 PNG asset: " + file); }
  }
}

export function gallery(volume, gender) {
  if (!Object.hasOwn(t.guides, gender)) throw Error("Unsupported gender");
  if (!Number.isInteger(volume) || !t.bottles[volume] || !motiveV1.volumes[volume]) throw Error("Unsupported volume");
  return [t.bottles[volume], ...t.guides[gender]];
}

function recognize(input) {
  return new Promise((resolve, reject) => {
    const script = fileURLToPath(new URL("./motiveRecognize.swift", import.meta.url));
    const child = execFile("/usr/bin/swift", [script], { timeout: 120000 },
      (err, output) => err ? reject(Error("OCR unavailable")) : resolve(output));
    child.stdin.on("error", reject);
    child.stdin.end(input);
  });
}

export async function inspectBottle(source, brand, brands, ocr = recognize) {
  if (!Buffer.isBuffer(source) || !source.length) throw Error("Missing source image");
  const image = sharp(source, { limitInputPixels: 32000000 });
  const { hasAlpha } = await image.metadata();
  const issues = [];
  if (!hasAlpha || (await image.stats()).isOpaque) issues.push("Reviewed transparent cutout required");
  try {
    const found = await ocr(await image.png().toBuffer());
    const words = found.toLowerCase().split(/[^\p{L}\d]+/u);
    const close = words.some(w => w.length >= 5 && w.length === brand.length &&
      [...w].filter((c, i) => c !== brand.toLowerCase()[i]).length <= 1);
    if (close || hasDesigner(found, [...brands, brand])) issues.push("Possible designer branding");
    if (/\d\s*(ml|мл|fl\.?\s*oz)/iu.test(found)) issues.push("Printed bottle quantity requires review");
  } catch { issues.push("OCR unavailable"); }
  return { issues, digest: sha(source) };
}

// Measure the rendered SVG itself so font fallback and Cyrillic use the same metrics as output.
export async function fitName(name) {
  const n = t.name;
  if (!name?.trim() || name.length > 200 || /[\u0000-\u001f]/.test(name)) throw Error("Review fragrance name");
  const measure = async value => {
    const sample = svg(text(value, 96, n.size, t.ivory, 0, 2048), 4096, 150);
    const { info } = await sharp(sample).trim({ threshold: 1 }).png().toBuffer({ resolveWithObject: true });
    if (info.width >= 4095) return Infinity;
    return info.width;
  };
  const full = await measure(name);
  const single = Math.min(n.size, Math.floor(n.size * n.width / full));
  if (single >= 40) return { lines: [name], size: single };
  const options = [...name.matchAll(/\s+/g)].map(m => m.index)
    .sort((a, b) => Math.abs(a - name.length / 2) - Math.abs(b - name.length / 2));
  for (const index of options) {
    const lines = [name.slice(0, index), name.slice(index).trimStart()];
    const width = Math.max(...await Promise.all(lines.map(measure)));
    const size = Math.min(n.size, Math.floor(n.width * n.size / width));
    if (size >= n.min && size * n.lineHeight * n.lines <= n.height) return { lines, size };
    if (size >= n.min) return { lines, size: Math.floor(n.height / (n.lineHeight * n.lines)) };
  }
  const size = Math.floor(n.width * n.size / full);
  if (size < n.min) throw Error("Name cannot fit without truncation");
  return { lines: [name], size };
}

function overlay(layout, volume) {
  const { name, badge } = t;
  const title = layout.lines.map((line, i) => text(line, name.centerY + layout.size *
    (0.35 + (i - (layout.lines.length - 1) / 2) * name.lineHeight), layout.size, t.ivory)).join("");
  return svg(title + text(String(volume), badge.centerY + badge.size * 0.35,
    badge.size, t.ivory, 0, badge.centerX));
}

async function shadowLayer(radius, style) {
  const shape = svg(`<ellipse cx="${t.bottle.centerX}" cy="${t.bottle.bottom + style.offsetY}"
    rx="${radius * style.spread}" ry="${style.radiusY}" fill="#030107" opacity="${style.opacity}"/>`);
  return { input: await sharp(shape).blur(style.blur).png().toBuffer() };
}

async function pedestalReflection(data, info, left) {
  const r = t.reflection;
  const height = Math.min(info.height, r.height);
  const fade = svg(`<defs><linearGradient id="fade" x1="0%" y1="0%" x2="0%" y2="100%">
    <stop offset="0%" stop-color="white" stop-opacity="${r.opacity}"/>
    <stop offset="50%" stop-color="white" stop-opacity="${r.opacity * 0.36}"/>
    <stop offset="100%" stop-color="white" stop-opacity="0"/>
    </linearGradient></defs><rect width="100%" height="100%" fill="url(#fade)"/>`, info.width, height);
  // Flip only a copy of the lower cutout. The fade ends before the gold trim.
  const strip = await sharp(data).extract({ left: 0, top: info.height - height, width: info.width, height }).png().toBuffer();
  const input = await sharp(strip).flip().blur(r.blur).composite([{ input: fade, blend: "dest-in" }]).png().toBuffer();
  return { input, left, top: t.bottle.bottom - r.overlap };
}

export async function composeMotive({ perfumeId, name, gender, source, brand, brands, registered, volumes,
  templateVersion, review, reviewProof = false }, { ocr, assetRoot = t.assets } = {}) {
  if (templateVersion !== t.version || !/^[1-9]\d*$/.test(String(perfumeId))) throw Error("Invalid template or perfume ID");
  if (!brand || !Array.isArray(brands) || !name?.trim() || hasDesigner(name, [...brands, brand]))
    throw Error("Review name and designer brand");
  if (!Array.isArray(volumes) || !volumes.length || new Set(volumes).size !== volumes.length) throw Error("Invalid volumes");
  for (const v of volumes) {
    gallery(v, gender);
    if (!registered?.includes(v)) throw Error("Unregistered volume");
  }
  await checkAssets(assetRoot);
  const { issues, digest } = await inspectBottle(source, brand, brands, ocr);
  if (review?.digest !== digest || review?.perfumeId !== perfumeId || review?.authorizedAndAccurate !== true ||
      review?.noDesignerMarks !== true) issues.push("Confirm depiction rights, product accuracy and absence of designer marks");
  if (!reviewProof && issues.length) throw Error(issues.join(". "));
  const background = await readFile(join(assetRoot, t.background));
  const base = await cleanBackground(background);
  const layout = await fitName(name.toUpperCase());
  const layers = [];
  const prepared = reviewProof ? await reviewCutout(source, review?.mask) : source;
  if (reviewProof) {
    const scan = await inspectBottle(prepared, brand, brands, ocr);
    for (const issue of scan.issues) if (!issues.includes(issue)) issues.push(issue);
    issues.push("Local proof only. Review image rights, visible branding, printed quantities, product accuracy, marketplace rules and promotional claims.");
  }
  {
    const b = t.bottle;
    const trimmed = await sharp(prepared).trim({ threshold: 1 }).png().toBuffer();
    const { data, info } = await sharp(trimmed).resize(b.width, b.height, { fit: "inside" }).png().toBuffer({ resolveWithObject: true });
    // Align the base rather than the bounding box of an asymmetric spray nozzle.
    const alpha = await sharp(data).extractChannel("alpha").raw().toBuffer();
    let left = info.width, right = -1;
    for (let i = Math.floor(info.height * 0.95) * info.width; i < alpha.length; i++) {
      if (alpha[i] < 128) continue;
      left = Math.min(left, i % info.width);
      right = Math.max(right, i % info.width);
    }
    if (right < left) throw Error("No opaque bottle base. Review cutout.");
    const x = Math.round(b.centerX - (left + right + 1) / 2);
    const radius = (right - left + 1) / 2;
    layers.push(await shadowLayer(radius, t.ambient), await pedestalReflection(data, info, x),
      await shadowLayer(radius, t.contact), { input: data, left: x, top: b.bottom - info.height });
  }
  const variants = [];
  for (const volume of volumes) {
    const decant = review?.perfumeId === perfumeId && review.decantVolumes?.includes(volume);
    if (!decant && !reviewProof) throw Error("Confirm decant status before using this template");
    if (!decant) issues.push("Verify decant claim for " + volume + " ml.");
    const badge = "распив " + volume + " мл";
    try {
      const jpeg = await sharp(base).composite([...layers, { input: overlay(layout, volume) }])
        .jpeg({ quality: t.quality, chromaSubsampling: "4:4:4" }).toBuffer();
      variants.push({ volume, badge, jpeg, supporting: gallery(volume, gender) });
    } catch (error) {
      if (!reviewProof) throw error;
      variants.push({ volume, error: "Primary image rendering failed." });
    }
  }
  return { perfumeId, name, gender, templateVersion, digest, issues, reviewProof, publishable: false, layout, variants };
}
