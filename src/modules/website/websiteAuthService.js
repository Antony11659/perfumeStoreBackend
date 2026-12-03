import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const derive = promisify(scrypt);
export const websiteAuthScrypt = Object.freeze({ N: 2 ** 15, r: 8, p: 3, maxmem: 40 * 1024 ** 2 });
const hashLength = 32;
const maxConcurrentHashes = 2;
const dayMs = 86_400_000;
const sessionMs = 90 * dayMs;
export const websiteAuthRateLimit = Object.freeze({ phone: 5, ip: 30, seconds: 900 });
const keyPattern = /^[0-9a-f]{64}$/i;
const versionPattern = /^[a-zA-Z0-9_-]{1,24}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const missingCustomerId = "00000000-0000-0000-0000-000000000000";

export function readWebsiteAuthConfig(env) {
  const { WEBSITE_AUTH_PIN_PEPPERS: peppersJson, WEBSITE_AUTH_PIN_PEPPER_VERSION: version,
    WEBSITE_AUTH_RATE_LIMIT_KEY: rateKey } = env;
  if (env.NODE_ENV !== "production" && [peppersJson, version, rateKey].every((v) => v === undefined)) {
    return null;
  }

  const invalid = () => new Error("Missing or invalid website authentication secrets");
  let peppers;
  try {
    peppers = JSON.parse(peppersJson);
  } catch {
    throw invalid();
  }
  const validKey = (key) => typeof key === "string" && keyPattern.test(key) &&
    new Set(Buffer.from(key, "hex")).size > 1;
  if (!peppers || typeof peppers !== "object" || Array.isArray(peppers) ||
      !versionPattern.test(version ?? "") || !Object.hasOwn(peppers, version) ||
      !Object.entries(peppers).every(([id, key]) => versionPattern.test(id) && validKey(key)) ||
      !validKey(rateKey)) throw invalid();
  const secrets = [...Object.values(peppers), rateKey].map((key) => key.toLowerCase());
  if (new Set(secrets).size !== secrets.length) throw invalid();

  return {
    version,
    peppers: new Map(Object.entries(peppers).map(([id, key]) => [id, Buffer.from(key, "hex")])),
    rateKey: Buffer.from(rateKey, "hex"),
  };
}

export function normalizeWebsiteAuthPhone(value) {
  const phone = value.trim();
  if (!/^\+?[0-9 ()-]+$/.test(phone)) return null;
  const digits = phone.replace(/[^0-9]/g, "");
  return /^7[0-9]{10}$/.test(digits) ? `+${digits}` : null;
}

function hmac(key, value) {
  return createHmac("sha256", key).update(value).digest();
}

function bytea(bytes) {
  return `\\x${bytes.toString("hex")}`;
}

function sessionDigest(token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const bytes = Buffer.from(token, "base64url");
  if (bytes.toString("base64url") !== token) return null;
  return bytea(createHash("sha256").update(bytes).digest());
}

async function database(query) {
  const { data, error } = await query.abortSignal(AbortSignal.timeout(5000));
  if (error) throw new Error("Website authentication database unavailable");
  return data;
}

export function createWebsiteAuthService({ db, config, now = Date.now }) {
  let hashesInProgress = 0;
  const dummySalt = randomBytes(16);
  const dummyDigest = randomBytes(hashLength);

  async function hash(pin, salt, version) {
    if (hashesInProgress >= maxConcurrentHashes) throw new Error("Website authentication hash capacity reached");
    hashesInProgress++;
    try {
      return await derive(hmac(config.peppers.get(version), pin), salt, hashLength, websiteAuthScrypt);
    } finally {
      hashesInProgress--;
    }
  }

  async function verify(pin, encoded) {
    const format = /^scrypt\$v1\$([a-zA-Z0-9_-]{1,24})\$([0-9a-f]{32})\$([0-9a-f]{64})$/;
    const match = typeof encoded === "string" && format.exec(encoded);
    const valid = match && config.peppers.has(match[1]);
    const version = valid ? match[1] : config.version;
    const salt = valid ? Buffer.from(match[2], "hex") : dummySalt;
    const expected = valid ? Buffer.from(match[3], "hex") : dummyDigest;
    const equal = timingSafeEqual(await hash(pin, salt, version), expected);
    return Boolean(valid && equal);
  }

  function activeSession(query, digest) {
    // PostgreSQL resolves the timestamp input "now" for each database statement.
    return query.eq("token_hash", digest).is("revoked_at", null).gt("expires_at", "now");
  }

  async function revoke(token) {
    const digest = sessionDigest(token);
    if (!digest) return;
    await database(db.from("customer_sessions").update({ revoked_at: new Date(now()).toISOString() })
      .eq("token_hash", digest).is("revoked_at", null));
  }

  async function sessionCustomerId(token, renew) {
    const digest = sessionDigest(token);
    if (!digest) return null;
    const currentTime = now();
    const lookup = () => database(activeSession(db.from("customer_sessions").select("customer_id,expires_at"), digest)
      .maybeSingle());
    const session = await lookup();
    if (!session) return null;
    const threshold = new Date(currentTime + sessionMs - 7 * dayMs).toISOString();
    if (!renew || Date.parse(session.expires_at) > Date.parse(threshold)) return session.customer_id;

    const expiresAt = new Date(currentTime + sessionMs).toISOString();
    const renewed = await database(activeSession(db.from("customer_sessions").update({ expires_at: expiresAt }),
      digest).lte("expires_at", threshold).select("customer_id,expires_at").maybeSingle());
    if (renewed) return renewed.customer_id;
    // Another request may have renewed or revoked it while this one waited.
    return (await lookup())?.customer_id ?? null;
  }

  async function customerProfile(id, credential) {
    if (!credential) throw new Error("Missing customer credential");
    const customer = await database(db.from("customers").select("phone").eq("id", id).maybeSingle());
    if (!customer) throw new Error("Missing customer account");
    return { id, name: credential.display_name ?? null, phone: customer.phone };
  }

  return {
    checkoutCustomerId: (token) => sessionCustomerId(token, false),

    async consumeLimits(phone, ip) {
      const limits = await Promise.all(Object.entries(ip ? { phone, ip } : { phone }).map(async ([scope, value]) => {
        const accepted = await database(db.rpc("consume_website_auth_rate_limit_v1", {
          p_bucket_key: bytea(hmac(config.rateKey, `website-auth:${scope}:${value}`)),
          p_limit: websiteAuthRateLimit[scope],
          p_window_seconds: websiteAuthRateLimit.seconds,
        }));
        if (typeof accepted !== "boolean") throw new Error("Invalid authentication rate limit result");
        return accepted;
      }));
      return limits.every(Boolean);
    },

    async register({ phone, pin, name }) {
      const salt = randomBytes(16);
      const digest = await hash(pin, salt, config.version);
      const encoded = `scrypt$v1$${config.version}$${salt.toString("hex")}$${digest.toString("hex")}`;
      await database(db.rpc("enroll_website_customer_v1", {
        p_phone: phone, p_pin_hash: encoded, p_name: name?.trim() || null,
      }));
    },

    async login({ phone, pin }, previousToken) {
      const customer = await database(db.from("customers").select("id").eq("phone", phone).maybeSingle());
      if (customer && !uuidPattern.test(customer.id ?? "")) throw new Error("Invalid authentication customer");
      const credential = await database(db.from("customer_credentials").select("pin_hash")
        .eq("customer_id", customer?.id ?? missingCustomerId).maybeSingle());
      if (!await verify(pin, customer ? credential?.pin_hash : null)) return null;

      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(now() + sessionMs).toISOString();
      await database(db.from("customer_sessions").insert({
        token_hash: sessionDigest(token), customer_id: customer.id, expires_at: expiresAt,
      }));
      await revoke(previousToken);
      return token;
    },

    async session(token) {
      const id = await sessionCustomerId(token, true);
      if (!id) return null;
      const credential = await database(db.from("customer_credentials").select("display_name")
        .eq("customer_id", id).maybeSingle());
      return customerProfile(id, credential);
    },

    async updateProfile(token, name) {
      const id = await sessionCustomerId(token, false);
      if (!id) return null;
      const credential = await database(db.from("customer_credentials")
        .update({ display_name: name?.trim() || null }).eq("customer_id", id)
        .select("display_name").maybeSingle());
      return customerProfile(id, credential);
    },

    revoke,
  };
}
