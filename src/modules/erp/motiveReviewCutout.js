import sharp from "sharp";
import { createHash } from "node:crypto";

// Hand-traced review mask for this exact 900x1200 master only. Never apply to a new revision.
export const tracedMaster = "da67df074a8d8c937df45997c9cb374c07f07a0bc47560393f03fb2bc8ed49b7";
const silhouette = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1200">
<path fill="white" fill-rule="evenodd" d="
M355 185 L355 130 Q355 122 407 122 Q460 122 460 130 L460 186
L578 186 Q583 186 582 198 A19 19 0 0 1 582 235 L583 247 L597 261
L614 262 Q617 262 617 266 L617 283 L634 301 L617 319 L617 337 Q617 341 613 340
L595 340 L576 359 L558 340 L537 339 L537 318 L519 300 L537 282 L538 262 L559 261
L574 245 L574 235 Q554 227 561 205 L462 205
Q475 218 464 233 Q475 243 463 255 Q475 262 470 275
C474 296 547 312 548 404 L549 987 Q550 1008 531 1012
C476 1031 324 1033 270 1006 Q265 1003 265 993 L265 410
C265 305 340 311 348 272 Q336 259 348 250 Q338 239 348 226
Q341 217 356 205 L339 205 C329 205 329 186 339 186 Z
M567 205 Q560 221 572 229 Q578 218 583 229 Q599 217 583 204 Z"/></svg>`);

const sha = data => createHash("sha256").update(data).digest("hex");

// Discard isolated background light separated by entirely transparent columns.
// Keep every soft edge in a band containing any confident foreground.
function discardFaintBands(alpha, width) {
  const max = new Uint8Array(width);
  for (let i = 0; i < alpha.length; i++) max[i % width] = Math.max(max[i % width], alpha[i]);
  for (let x = 0; x < width; x++) {
    if (!max[x]) continue;
    const start = x;
    let peak = 0;
    while (x < width && max[x]) peak = Math.max(peak, max[x++]);
    if (peak < 32) for (let row = 0; row < alpha.length; row += width) alpha.fill(0, row + start, row + x);
  }
}

// Masters are flattened. Keep their RGB visible where the model mistakes glass
// highlights for holes inside the bottle. Leave exterior edges untouched.
function preserveInterior(alpha, width) {
  const height = alpha.length / width;
  const top = new Int32Array(width).fill(height);
  const bottom = new Int32Array(width).fill(-1);
  for (let i = 0; i < alpha.length; i++) {
    if (alpha[i] < 192) continue;
    const x = i % width, y = Math.floor(i / width);
    top[x] = Math.min(top[x], y);
    bottom[x] = y;
  }
  for (let y = 0; y < height; y++) {
    const row = alpha.subarray(y * width, (y + 1) * width);
    const start = row.findIndex(value => value >= 192);
    const end = row.findLastIndex(value => value >= 192);
    for (let x = start + 1; x < end; x++) {
      if (top[x] < y && y < bottom[x]) row[x] = 255;
    }
  }
}

export async function reviewCutout(source, mask) {
  const digest = sha(source);
  let alpha;
  if (digest === tracedMaster) {
    alpha = await sharp(silhouette).extractChannel("alpha").raw().toBuffer();
  } else {
    // Use only the alpha mask from Image Studio, bound to this exact master and checked output.
    const { report, png } = mask ?? {};
    if (report?.status !== "technical-validation-passed" || report.source?.sha256 !== digest ||
        !Buffer.isBuffer(png) || report.output?.maskSha256 !== sha(png)) throw Error("No reviewed mask for this master");
    const meta = await sharp(png).metadata();
    if (meta.format !== "png" || meta.channels !== 1 || meta.width !== 900 || meta.height !== 1200)
      throw Error("Expected a grayscale 900x1200 master mask");
    alpha = await sharp(png).greyscale().raw().toBuffer();
    discardFaintBands(alpha, meta.width);
    preserveInterior(alpha, meta.width);
  }
  const image = sharp(source);
  const { width, height, channels } = await image.metadata();
  if (width !== 900 || height !== 1200 || channels !== 3) throw Error("Unexpected master dimensions or channels");
  return image.joinChannel(alpha, { raw: { width, height, channels: 1 } }).png().toBuffer();
}
