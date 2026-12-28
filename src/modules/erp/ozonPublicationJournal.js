import { mkdir, lstat, open, readFile, rename, link, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { checksum, galleryDigest, pilotFor, validPilot } from "./ozonPilot.js";

// The pilot has exactly one durable slot across staff, retries and staging job IDs.
// Creating it with link() is atomic even when two backends race. Never clear a submission on timeout.
function immutableDigest(job) {
  const { jobId, owner, shopId, perfumeId, volume, offerId, stagingJobId, createdAt, authorization,
    galleryChecksum, payloadChecksum } = job;
  return checksum({ jobId, owner, shopId, perfumeId, volume, offerId, stagingJobId, createdAt, authorization,
    galleryChecksum, payloadChecksum });
}

export function publicationJournal(root = join(homedir(), ".parfuma", "publication"), volume = 10) {
  const { offer } = pilotFor(volume);
  const path = join(root, "motive-27-" + volume + ".json");
  async function load() {
    try {
      const job = JSON.parse(await readFile(path, "utf8"));
      if (job.immutableChecksum !== immutableDigest(job) || job.volume !== volume || job.offerId !== offer || !job.authorization?.confirmedAt ||
          galleryDigest(job.stagingJobId, job.payload.items[0], volume) !== job.galleryChecksum || !validPilot(job.payload, volume) || checksum(job.payload) !== job.payloadChecksum)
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
