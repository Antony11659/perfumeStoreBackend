import { readdir, mkdir, lstat, open, readFile, rename, link, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { marketplaceVolumeMl, motiveTitle } from "./motiveTemplate.js";
import { offerKey } from "./productDrafts.js";
import { checksum, galleryDigest, pilotFor, validPilot } from "./ozonPilot.js";

// One durable slot per normalized Motive offer. Keep the two original files unchanged.
// Creating it with link() is atomic even when two backends race. Never clear a submission on timeout.
function immutableDigest(job) {
  const { jobId, owner, shopId, perfumeId, volume, offerId, stagingJobId, createdAt, authorization,
    galleryChecksum, payloadChecksum } = job;
  return checksum({ identity: job.identity, jobId, owner, shopId, perfumeId, volume, offerId, stagingJobId, createdAt, authorization,
    galleryChecksum, payloadChecksum });
}

// Read-only compatibility for previously submitted pilot records. The original
// payload and its checksum are still checked unchanged; this copy is never sent.
function readablePilot(job) {
  const { payload, volume } = job;
  if (validPilot(payload, volume)) return true;
  if (!job.taskId || ![5, 10].includes(volume)) return false;
  const copy = structuredClone(payload);
  const item = copy.items[0];
  const value = item.attributes.find(a => a.id === 8163)?.values?.[0];
  if (item.name !== `Духи Fruits of the Musk, унисекс, ${volume} мл` ||
      value?.value !== (volume === 10 ? "10" : marketplaceVolumeMl(volume))) return false;
  item.name = motiveTitle("Fruits of the Musk", "унисекс", volume);
  value.value = marketplaceVolumeMl(volume);
  return validPilot(copy, volume);
}

export function publicationJournal(root = join(homedir(), ".parfuma", "publication"), volume = 10, offerId) {
  const offer = offerId ?? pilotFor(volume).offer;
  const path = join(root, offerId ? "motive-" + checksum(offerKey(offer)) + ".json" : "motive-27-" + volume + ".json");
  async function load() {
    try {
      const job = JSON.parse(await readFile(path, "utf8"));
      if (job.immutableChecksum !== immutableDigest(job) || job.volume !== volume || job.offerId !== offer || !job.authorization?.confirmedAt ||
          galleryDigest(job.stagingJobId, job.payload.items[0], volume, job.identity) !== job.galleryChecksum || (offerId ? job.identity?.offer !== offer : !readablePilot(job)) || checksum(job.payload) !== job.payloadChecksum)
        throw Error("Publication journal integrity check failed.");
      return job;
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  }

  async function save(job, create = false) {
    if (create) job.immutableChecksum = immutableDigest(job);
    if (job.immutableChecksum !== immutableDigest(job) || checksum(job.payload) !== job.payloadChecksum) throw Error("Publication payload changed.");
    await mkdir(root, { mode: 0o700, recursive: true });
    const info = await lstat(root);
    if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid()) throw Error("Unsafe publication directory.");
    const temp = path + "." + randomUUID();
    const file = await open(temp, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(job));
      await file.sync();
    } finally { await file.close(); }
    if (create) {
      try { await link(temp, path); } finally { await unlink(temp); }
    } else await rename(temp, path);
    const directory = await open(root, "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }
  return { load, save };
}

export async function publicationHistory(root = join(homedir(), ".parfuma", "publication")) {
  const names = await readdir(root).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const jobs = [];
  for (const name of names.filter(n => /^motive-(?:27-(?:5|10)|[a-f0-9]{64})\.json$/.test(n))) {
    const { volume, identity } = JSON.parse(await readFile(join(root, name), "utf8"));
    const job = await publicationJournal(root, volume, identity?.offer).load();
    if (job) jobs.push(job);
  }
  return jobs;
}
