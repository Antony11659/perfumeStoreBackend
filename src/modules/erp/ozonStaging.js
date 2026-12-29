import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile, rm, rmdir, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { digest } from "./erpImageStudioRunner.js";
import { gallery } from "./motiveInfographics.js";

const lifetime = 24 * 60 * 60 * 1000;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const missing = "Temporary S3 storage is not configured. Check ERP image storage settings.";
const iso = ms => new Date(ms).toISOString();
const keyFor = (id, file) => 'ozon-staging/motive/' + id + '/' + file.sha256 + '.' + file.format;
const requireState = condition => { if (!condition) throw Error("Invalid staging job or transition."); };

// One local ERP process owns this private spool. Only the server sees keys, paths and transfer URLs.
export async function createOzonStaging({ storage, root = join(homedir(), ".cache", "parfuma-ozon-staging"), now = Date.now } = {}) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stat = await lstat(root);
  requireState(stat.isDirectory() && !(stat.mode & 0o077) && stat.uid === process.getuid());
  const running = new Map();
  const dir = id => { requireState(uuid.test(id)); return join(root, id); };
  const manifest = id => join(dir(id), "manifest.json");
  const expired = job => Date.parse(job.expiresAt) <= now();
  const filePath = (job, file) => {
    requireState(/^[a-f0-9]{64}$/.test(file.sha256) && ["jpg", "png"].includes(file.format) &&
      file.key === keyFor(job.jobId, file));
    return join(dir(job.jobId), file.sha256 + "." + file.format);
  };

  async function save(job) {
    const path = manifest(job.jobId);
    await writeFile(path + ".tmp", JSON.stringify(job), { mode: 0o600 });
    await rename(path + ".tmp", path);
  }

  async function load(id, scope) {
    requireState((await lstat(dir(id))).isDirectory());
    const job = JSON.parse(await readFile(manifest(id), "utf8"));
    requireState(job.jobId === id && (!scope || (scope.shopId === job.shopId && scope.owner === job.owner &&
      scope.perfumeId === job.perfumeId)));
    for (const file of job.files) requireState(file.path === filePath(job, file));
    const hashes = new Set(job.files.map(f => f.sha256));
    requireState(job.galleries.length && job.galleries.every(row =>
      row.images.length === 1 + gallery(row.volume, job.gender).length && row.images.every(hash => hashes.has(hash))));
    requireState(new Set(job.galleries.flatMap(row => row.images)).size === hashes.size);
    return job;
  }

  function exclusive(id, fn) {
    requireState(!running.has(id));
    const task = Promise.resolve().then(fn).finally(() => running.delete(id));
    running.set(id, task);
    return task;
  }

  function summary(job) {
    const interrupted = job.status === "staging" && !running.has(job.jobId);
    return { jobId: job.jobId, configured: !!storage, reserved: !!job.reserved, status: interrupted ? "failed" : job.status, expiresAt: job.expiresAt,
      expired: expired(job), cleanupStatus: job.cleanupStatus, uniqueImages: job.files.length,
      assignments: job.galleries.reduce((n, g) => n + g.images.length, 0),
      volumes: job.galleries.map(g => g.volume), uploaded: job.files.filter(f => f.uploaded).length,
      verified: job.files.filter(f => f.publicVerified).length,
      error: interrupted ? "Upload interrupted. Retry staging." : job.error || (!storage ? missing : null) };
  }

  async function generate(proof, owner, previousId) {
    const { perfumeId, shopId, templateVersion, source } = proof;
    requireState(owner && source?.sha256 && templateVersion === 1);
    const jobId = randomUUID();
    const job = { jobId, owner, shopId, perfumeId, templateVersion, sourceSha256: source.sha256, gender: source.gender, name: source.name, warnings: proof.warnings,
      createdAt: iso(now()), expiresAt: iso(now() + lifetime), status: "generated", cleanupStatus: "retained",
      files: [], galleries: [] };
    const previous = previousId && await load(previousId, job).catch(() => null);
    await mkdir(dir(jobId), { mode: 0o700 });
    try {
      async function add(bytes) {
        const sha256 = digest(bytes);
        if (job.files.some(f => f.sha256 === sha256)) return sha256;
        const { format, width, height } = await sharp(bytes).metadata();
        requireState(["jpeg", "png"].includes(format) && width >= 200 && width <= 4320 && height >= 200 &&
          height <= 7680 && bytes.length <= 10000000);
        const file = { sha256, width, height, sizeBytes: bytes.length, format: format === "jpeg" ? "jpg" : "png",
          mime: "image/" + format, uploaded: false, publicVerified: false, url: null };
        file.key = keyFor(jobId, file);
        file.path = filePath(job, file);
        await writeFile(file.path, bytes, { flag: "wx", mode: 0o600 });
        job.files.push(file);
        return sha256;
      }
      for (const row of proof.variants.filter(v => v.valid)) {
        const expected = ["primary-" + row.volume, ...gallery(row.volume, job.gender)];
        requireState(JSON.stringify(row.gallery) === JSON.stringify(expected));
        const images = [];
        for (const name of expected) images.push(await add(Buffer.from(proof.assets[name].preview.split(",")[1], "base64")));
        requireState(new Set(images).size === images.length);
        job.galleries.push({ volume: row.volume, images });
      }
      // A single-volume regeneration produces a new immutable snapshot, never mutates a live transfer.
      if (previous?.sourceSha256 === job.sourceSha256 && previous.gender === job.gender && previous.name === job.name &&
          previous.templateVersion === templateVersion && !expired(previous) && previous.cleanupStatus === "retained") {
        job.warnings = [...new Set([...(previous.warnings ?? []), ...(job.warnings ?? [])])];
        for (const row of previous.galleries) {
          if (proof.variants.some(v => v.volume === row.volume)) continue;
          for (const sha of row.images) {
            const file = previous.files.find(f => f.sha256 === sha);
            requireState(await add(await readFile(file.path)) === sha);
          }
          job.galleries.push(row);
        }
      }
      requireState(job.galleries.length);
      job.galleries.sort((a,b) => a.volume - b.volume);
      await save(job);
      return summary(job);
    } catch (error) {
      await rm(dir(jobId), { recursive: true, force: true });
      throw error;
    }
  }

  async function restore(id, scope) {
    const job = await load(id, scope);
    requireState(!expired(job) && job.cleanupStatus === "retained" && !job.reserved);
    const assets = {}, variants = [];
    for (const row of job.galleries) {
      const names = ["primary-" + row.volume, ...gallery(row.volume, job.gender)];
      for (const [index, sha] of row.images.entries()) {
        const name = names[index];
        if (assets[name]) continue;
        const file = job.files.find(f => f.sha256 === sha);
        const bytes = await readFile(file.path);
        requireState(digest(bytes) === sha);
        assets[name] = { width: file.width, height: file.height, format: file.format,
          preview: "data:" + file.mime + ";base64," + bytes.toString("base64") };
      }
      variants.push({ volume: row.volume, gallery: names, valid: true });
    }
    return { shopId: job.shopId, perfumeId: job.perfumeId, templateVersion: job.templateVersion, publishable: false,
      source: { sha256: job.sourceSha256, name: job.name, gender: job.gender }, variants, assets, warnings: job.warnings,
      blockers: ["Public S3 image URL required", "Marketplace image review required"], staging: summary(job) };
  }

  async function transfer(job) {
    let failure = missing;
    try {
      if (!storage) throw Error(missing);
      for (const file of job.files) {
        failure = "Temporary upload failed. Retry with the retained local files.";
        requireState(!expired(job));
        const url = storage.address(file);
        requireState(!file.target || file.target === url);
        if (!file.uploaded) {
          file.target = url; // persist intent before network I/O, including ambiguous PUT outcomes
          await save(job);
          await storage.upload(file, await readFile(file.path));
          file.uploaded = true;
          await save(job);
        }
        failure = "Public URL verification failed. Check image access and retry.";
        try { file.url = await storage.verify(file); }
        catch (error) {
          file.uploaded = false; // retry conditional PUT if a previously uploaded object disappeared
          throw error;
        }
        requireState(file.url === url);
        file.publicVerified = true;
        await save(job);
      }
      requireState(!expired(job));
      job.status = "staged";
    } catch {
      job.status = "failed";
      job.error = expired(job) ? "Staging expired. Regenerate images." : failure;
    }
    await save(job);
    return summary(job);
  }

  async function stage(id, scope) {
    requireState(scope?.owner && scope.shopId && scope.perfumeId);
    if (running.has(id)) {
      const current = summary(await load(id, scope));
      if (current.status === "generated") current.status = "staging";
      return current;
    }
    return exclusive(id, async () => {
      const job = await load(id, scope);
      requireState(!expired(job) && !job.taskId && !job.reserved && ["generated","failed","staging","staged"].includes(job.status));
      if (job.status === "staged") return summary(job);
      job.status = "staging";
      job.error = null;
      for (const file of job.files) file.publicVerified = false;
      job.expiresAt = iso(now() + lifetime);
      await save(job);
      return transfer(job);
    });
  }

  // Pure inspection never reserves a job or changes its expiry, even if a public GET fails.
  async function inspect(id, scope) {
    requireState(scope?.owner && scope.shopId && scope.perfumeId);
    const job = await load(id, scope);
    requireState(!job.reserved && !expired(job) && job.cleanupStatus === "retained" && !running.has(id));
    const galleries = [];
    for (const row of job.galleries) {
      const images = [];
      for (const sha of row.images) {
        const f = job.files.find(file => file.sha256 === sha);
        requireState(digest(await readFile(f.path)) === sha);
        const url = storage?.address(f);
        const publicVerified = !!(storage && job.status === "staged" && f.publicVerified &&
          f.url === url && await storage.verify(f) === url);
        images.push({ sha256: sha, width: f.width, height: f.height, sizeBytes: f.sizeBytes,
          format: f.format, url, publicVerified });
      }
      galleries.push({ volume: row.volume, images });
    }
    requireState(!expired(job));
    return { ...summary(job), name: job.name, gender: job.gender, sourceSha256: job.sourceSha256, templateVersion: job.templateVersion, galleries };
  }

  async function original(id, scope, sha) {
    requireState(scope?.owner && scope.shopId && scope.perfumeId);
    const job = await load(id, scope);
    const file = job.files.find(f => f.sha256 === sha);
    requireState(job.reserved && file && !file.deleted);
    const bytes = await readFile(file.path);
    requireState(digest(bytes) === sha);
    return bytes;
  }

  // Pin before any Stage 6 network call. Ambiguous submissions and failed imports remain pinned.
  function reserve(id, scope) {
    requireState(scope?.owner && scope.shopId && scope.perfumeId);
    return exclusive(id, async () => {
      const job = await load(id, scope);
      const retry = job.reserved && ["staged", "failed"].includes(job.status);
      requireState(storage && (retry || (job.status === "staged" && !expired(job) && !job.reserved)));
      const files = new Map();
      for (const f of job.files) {
        try {
          requireState(f.url === storage.address(f) && await storage.verify(f) === f.url);
          f.publicVerified = true;
        } catch {
          f.publicVerified = false;
          if (!job.reserved) {
            job.status = "failed";
            f.uploaded = false;
          }
          job.error = "Public image verification failed before transfer.";
          await save(job);
          throw Error(job.error);
        }
        const { sha256, url, format, width, height, sizeBytes, mime } = f;
        files.set(sha256, { sha256, url, format, width, height, sizeBytes, mime, publicVerified: true, approved: false });
      }
      requireState(retry || !expired(job));
      job.reserved = true;
      job.error = null;
      job.expiresAt = iso(now() + lifetime);
      await save(job);
      const galleries = job.galleries.map(row => {
        const images = row.images.map(sha => files.get(sha));
        return { volume: row.volume, images, ozon: { primary_image: images[0].url, images: images.slice(1).map(f => f.url) } };
      });
      return { jobId: id, shopId: job.shopId, perfumeId: job.perfumeId, templateVersion: job.templateVersion,
        sourceSha256: job.sourceSha256, expiresAt: job.expiresAt, galleries, publishable: false };
    });
  }

  function record(id, scope, event) {
    requireState(scope?.owner && scope.shopId && scope.perfumeId);
    return exclusive(id, async () => {
      const job = await load(id, scope);
      requireState(job.reserved && job.cleanupStatus === "retained" && job.status !== "import_verified" && event.taskId);
      if (event.status === "import_submitted") {
        requireState(["staged","failed"].includes(job.status));
        job.taskId = event.taskId;
      } else {
        requireState(["import_submitted","import_processing"].includes(job.status) && job.taskId === event.taskId);
        requireState(["import_processing","failed","import_verified"].includes(event.status));
        if (event.status === "import_verified") {
          requireState(event.importSucceeded === true && event.retryPossible === false &&
            job.galleries.every(g => JSON.stringify(event.verifiedByVolume?.[g.volume]) === JSON.stringify(g.images)));
          job.verifiedAt = iso(now());
        }
      }
      job.status = event.status;
      await save(job);
      return summary(job);
    });
  }

  async function cleanup(id) {
    if (running.has(id)) return false;
    return exclusive(id, async () => {
      const job = await load(id);
      if (job.status === "cleaned") return true;
      const verified = job.verifiedAt && job.taskId && ["import_verified","cleanup_pending"].includes(job.status);
      const abandoned = expired(job) && !job.reserved && !job.taskId &&
        ["generated","staged","staging","failed","cleanup_pending"].includes(job.status);
      if (!verified && !abandoned) return false;
      job.status = "cleanup_pending";
      job.cleanupStatus = "pending";
      await save(job);
      try {
        for (const file of job.files) {
          if (!file.target || file.deleted) continue;
          requireState(storage && storage.address(file) === file.target);
          await storage.remove(file);
          file.deleted = true;
          file.publicVerified = false;
          await save(job);
        }
        for (const file of job.files) await rm(file.path, { force: true });
        job.status = "cleaned";
        job.cleanupStatus = "verified";
        job.cleanedAt = iso(now());
        await save(job);
        return true;
      } catch { return false; }
    });
  }

  async function sweep() {
    for (const id of await readdir(root)) {
      if (!uuid.test(id) || running.has(id)) continue;
      try {
        const job = await load(id);
        if (job.status === "cleaned") {
          if (now() - Date.parse(job.cleanedAt) >= lifetime) {
            await rm(manifest(id));
            await rmdir(dir(id));
          }
        } else if (expired(job) || ["import_verified","cleanup_pending"].includes(job.status)) await cleanup(id);
      } catch { /* Leave unreadable manifests intact for manual reconciliation. */ }
    }
  }
  return { generate, inspect, original, restore, stage, reserve, record, cleanup, sweep, status: async (id, scope) => summary(await load(id, scope)) };
}
