import sharp from "sharp";
import { createHash } from "node:crypto";
import { motiveArt as t } from "./motiveInfographicV1.js";

const clamp = x => Math.min(1, Math.max(0, x));
const smooth = x => clamp(x) ** 2 * (3 - 2 * clamp(x));

// Geometry belongs only to the reviewed artwork. Never apply the mask to a replacement.
export async function cleanBackground(input) {
  if (createHash("sha256").update(input).digest("hex") !== t.backgroundSha)
    throw Error("Unverified Motive background. Inspect the artwork before replacing the template.");
  const { width, height } = t;
  const raw = { width, height, channels: 3 };
  const src = await sharp(input).resize(width, height, { fit: "contain" }).removeAlpha().raw().toBuffer();
  const out = Buffer.from(src);
  const at = (x, y) => 3 * (width * y + x);
  // Fade the title frame into the black field without touching the badge or side lights.
  for (let y = 63; y < 189; y++) {
    for (let x = 98; x < 802; x++) {
      const fade = smooth(Math.min((x - 98) / 12, (802 - x) / 12, (y - 63) / 9, (189 - y) / 9));
      const i = at(x, y);
      for (let c = 0; c < 3; c++) out[i + c] = Math.round(src[i + c] * (1 - fade));
    }
  }
  for (let y = 198; y < 243; y++) out.fill(0, at(385, y), at(592, y));

  // Continue the existing vertical light beams through the opaque bottle placeholder.
  // Feather the junctions with the original artwork and the marble surface.
  const beams = [285, 297, 308, 323, 337, 352, 366, 381, 396, 411, 425, 438, 452,
    466, 480, 495, 510, 523, 537, 552, 567, 582, 597, 612];
  for (let x = 245; x < 655; x++) {
    const dx = Math.abs(x - 450);
    const distance = Math.min(...beams.map(b => Math.abs(x - b)));
    const ray = Math.exp(-1.6 * distance ** 2);
    const rim = 882 + dx * dx / 3850;
    for (let y = 304; y < 1000; y++) {
      const blend = smooth((205 - dx) / 55) * smooth((y - 304) / 37) * smooth((1000 - y) / 60);
      const side = x < 450 ? 277 : 622;
      const light = Math.exp(-((dx / 117) ** 2));
      const strength = smooth((y - 295) / 125);
      const fade = smooth((y - 688) / 206);
      const beam = ray * (1 - fade) * (0.25 + 0.75 * strength);
      const i = at(x, y);
      const floor = smooth((y - rim + 1) / 2);
      const sampleY = Math.min(1000, Math.round(y - rim + 894));
      const sampleX = 235 + Math.round(dx * 0.25);
      const mix = smooth((x - 402) / 96);
      for (let c = 0; c < 3; c++) {
        const edge = (src[at(side, y) + c] + src[at(side + 1, y) + c]) / 2;
        const glow = [135, 32, 194][c] * (0.25 + strength * 0.75) * light;
        const color = Math.min(255, edge + glow + [145, 123, 178][c] * beam + fade * [25, 122, 34][c]);
        const marble = (src[at(sampleX, sampleY) + c] * (1 - mix) + src[at(width - sampleX, sampleY) + c] * mix) * (0.65 + 0.35 * light);
        const value = color * (1 - floor) + marble * floor;
        out[i + c] = Math.round(src[i + c] * (1 - blend) + value * blend);
      }
    }
  }
  return sharp(out, { raw }).png().toBuffer();
}
