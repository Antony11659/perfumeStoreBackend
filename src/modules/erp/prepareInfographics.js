import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { composeMotive, readMotiveSource } from "./motiveInfographics.js";
import { motiveArt as template } from "./motiveInfographicV1.js";
import { tracedMaster } from "./motiveReviewCutout.js";
import { digest } from "./erpImageStudioRunner.js";

async function segment(source) {
  const root = process.env.ERP_IMAGE_WORKER_ROOT;
  if (!root) throw Error("Worker unavailable");
  const dir = await mkdtemp(join(tmpdir(), "erp-proof-"));
  try {
    const input = join(dir, "reference"), out = join(dir, "prepared");
    await writeFile(input, source, { flag: "wx" });
    await promisify(execFile)(join(root, ".venv/bin/python"), ["-B", join(root, "preprocess/remove_background.py"),
      "--approved", "--input", input, "--out-dir", out], {
      cwd: root, timeout: 150000, killSignal: "SIGKILL",
      env: { PATH: "/usr/bin:/bin", NUMBA_CACHE_DIR: dir, PYTHONNOUSERSITE: "1" },
    });
    return { report: JSON.parse(await readFile(join(out, "validation.json"), "utf8")), png: await readFile(join(out, "mask.png")) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function media(bytes) {
  const { width, height, format } = await sharp(bytes).metadata();
  return { width, height, format, preview: "data:image/" + format + ";base64," + bytes.toString("base64") };
}

export async function prepareInfographics(db, drafts, { read = readMotiveSource, compose = composeMotive, maskFor = segment } = {}) {
  const { perfume, shop } = drafts[0];
  const result = { perfumeId: perfume.id, shopId: shop.id, templateVersion: template.version, publishable: false,
    blockers: ["Public S3 image URL required", "Marketplace image review required"], errors: [], variants: [], assets: {} };
  let failure = "Primary master missing or unavailable. Check the source and checksum.";
  try {
    const input = await read(db, perfume.id);
    if (input.name !== perfume.name || input.gender !== perfume.gender || input.brand !== perfume.originalBrand)
      return { ...result, errors: ["Fragrance details changed. Prepare again."] };
    const sha256 = digest(input.source);
    result.source = { imageId: input.imageId, sha256, name: input.name, gender: input.gender, ...await media(input.source) };
    failure = "Background removal failed. Check Image Studio and the master image.";
    const mask = sha256 === tracedMaster ? undefined : await maskFor(input.source);
    failure = "Composition failed. Check the master cutout, name and Motive template assets.";
    const proof = await compose({ ...input, review: { mask }, reviewProof: true,
      volumes: drafts.map(d => d.volumeMl), templateVersion: template.version });
    result.warnings = proof.issues;
    for (const { volume, jpeg, supporting } of proof.variants) {
      try {
        const primary = "primary-" + volume;
        result.assets[primary] = await media(jpeg);
        for (const key of supporting) result.assets[key] ??= await media(await readFile(join(template.assets, key)));
        result.variants.push({ volume, gallery: [primary, ...supporting], valid: true });
      } catch {
        result.variants.push({ volume, valid: false, error: "Could not render the primary image or load supporting assets." });
      }
    }
  } catch (error) {
    result.errors.push(error.message?.startsWith("Missing or invalid 3:4 PNG asset:") ? "Missing or invalid Motive template asset." : failure);
  }
  return result;
}
