import { DeleteObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { digest } from "./erpImageStudioRunner.js";

const keyPattern = /^ozon-staging\/motive\/(?:test-)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/([a-f0-9]{64})\.(jpg|png)$/;

export function stagingStorage(client, bucket, url, fetcher) {
  function address(file) {
    const match = keyPattern.exec(file.key);
    if (!match || match[1] !== file.sha256 || file.mime !== (match[2] === "jpg" ? "image/jpeg" : "image/png"))
      throw Error("Invalid temporary image key.");
    const target = new URL(url(file.key));
    if (target.origin !== "https://s3.twcstorage.ru" || target.search || target.hash || target.username || target.password)
      throw Error("Public HTTPS storage required.");
    return target.href;
  }

  function send(Command, file, options = {}) {
    address(file);
    return client.send(new Command({ Bucket: bucket, Key: file.key, ...options }), { abortSignal: AbortSignal.timeout(20000) });
  }

  async function exists(file) {
    try {
      const head = await send(HeadObjectCommand, file);
      if (head.Metadata?.sha256 !== file.sha256 || head.ContentLength !== file.sizeBytes || head.ContentType !== file.mime)
        throw Error("Staging object identity mismatch.");
      return true;
    } catch (error) {
      if (error.$metadata?.httpStatusCode === 404) return false;
      throw error;
    }
  }

  async function upload(file, bytes) {
    if (digest(bytes) !== file.sha256 || bytes.length !== file.sizeBytes) throw Error("Local image changed.");
    try {
      await send(PutObjectCommand, file, { Body: bytes, ContentLength: bytes.length, ContentType: file.mime,
        Metadata: { sha256: file.sha256 }, CacheControl: "no-store", IfNoneMatch: "*" });
    } catch (error) {
      if (error.$metadata?.httpStatusCode !== 412 || !await exists(file)) throw error;
    }
  }

  const get = file => fetcher(address(file), { redirect: "error", credentials: "omit", cache: "no-store",
    signal: AbortSignal.timeout(20000) });

  async function verify(file) {
    const response = await get(file);
    if (response.status !== 200 || !response.body || response.headers.get("content-type") !== file.mime ||
        Number(response.headers.get("content-length")) !== file.sizeBytes) {
      await response.body?.cancel();
      throw Error("Public image metadata mismatch.");
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > file.sizeBytes) throw Error("Oversized public image.");
      chunks.push(chunk);
    }
    if (size !== file.sizeBytes || digest(Buffer.concat(chunks)) !== file.sha256) throw Error("Public image checksum mismatch.");
    return address(file);
  }

  async function remove(file) {
    if (await exists(file)) await send(DeleteObjectCommand, file);
    if (await exists(file)) throw Error("Temporary image remains.");
    const response = await get(file);
    await response.body?.cancel();
    // Timeweb can hide missing objects from anonymous callers. The signed HEAD above must return 404.
    if (![403, 404].includes(response.status)) throw Error("Public deletion unconfirmed.");
  }

  return { address, upload, verify, remove };
}
