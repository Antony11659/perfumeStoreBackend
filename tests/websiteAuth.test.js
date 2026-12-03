import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import Fastify from "fastify";
import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import websiteAuthRoutes, { bearerToken } from "../src/modules/website/websiteAuthRoutes.js";
import { websiteCustomerBearer } from "../src/modules/website/websiteAuthSchemas.js";
import { createWebsiteAuthService, readWebsiteAuthConfig } from "../src/modules/website/websiteAuthService.js";

const origin = "https://ladeparfume.ru";
const prefix = "/website/auth";
const phone = "+79991110001";
const pin = "012345";
const day = 86_400_000;
const secret = () => randomBytes(32).toString("hex");
const env = {
  NODE_ENV: "production",
  WEBSITE_AUTH_PIN_PEPPERS: JSON.stringify({ first: secret(), second: secret() }),
  WEBSITE_AUTH_PIN_PEPPER_VERSION: "first",
  WEBSITE_AUTH_RATE_LIMIT_KEY: secret(),
};

process.env.SUPABASE_URL = "https://checkout.fixture.invalid";
process.env.SUPABASE_SECRET_KEY = "fixture-secret";
const { default: websiteOrdersRoutes } = await import("../src/modules/website/websiteOrdersRoutes.js");

function databaseFixture() {
  const calls = [];
  const customers = new Map([[phone, { id: randomUUID(), phone, name: "Private guest name" }]]);
  const credentials = new Map();
  const sessions = new Map();
  const buckets = new Map();
  const failure = new Set();
  let dbTime = () => new Date().toISOString();
  return {
    calls, customers, credentials, sessions, buckets, failure,
    setClock(clock) { dbTime = () => new Date(clock()).toISOString(); },
    rpc(name, args) {
      return { async abortSignal(signal) {
        assert.ok(signal instanceof AbortSignal);
        calls.push({ name, args });
        if (failure.has(name)) return { error: { message: "private database detail" } };
        if (name === "consume_website_auth_rate_limit_v1") {
          const count = buckets.get(args.p_bucket_key) || 0;
          if (count >= args.p_limit) return { data: false };
          buckets.set(args.p_bucket_key, count + 1);
          return { data: true };
        }
        assert.equal(name, "enroll_website_customer_v1");
        if (!customers.has(args.p_phone)) {
          customers.set(args.p_phone, { id: randomUUID(), phone: args.p_phone, name: args.p_name });
        }
        const { id } = customers.get(args.p_phone);
        if (!credentials.has(id)) credentials.set(id, { customer_id: id, pin_hash: args.p_pin_hash, display_name: args.p_name });
        return { data: null };
      } };
    },
    from(table) {
      const maps = { customers, customer_credentials: credentials, customer_sessions: sessions };
      const rows = maps[table];
      assert.ok(rows, table);
      let op = "select";
      let body;
      let columns;
      const filters = [];
      const query = {
        eq: (key, value) => (filters.push((r) => r[key] === value), query),
        gt: (key, value) => (filters.push((r) => r[key] > (value === "now" ? dbTime() : value)), query),
        lte: (key, value) => (filters.push((r) => r[key] <= value), query),
        is: (key, value) => (filters.push((r) => r[key] === value), query),
        select(fields) { columns = fields.split(","); return query; },
        insert(fields) { op = "insert"; body = fields; return query; },
        update(fields) { op = "update"; body = fields; return query; },
        maybeSingle() { return query; },
        async abortSignal(signal) {
          assert.ok(signal instanceof AbortSignal);
          calls.push({ name: table, op, body, columns });
          if (failure.has(table) || failure.has(`${table}:${op}`)) {
            return { error: { message: "private database detail" } };
          }
          if (op === "insert") {
            rows.set(body.token_hash, { revoked_at: null, ...body });
            return { data: null };
          }
          const row = [...rows.values()].find((r) => filters.every((filter) => filter(r)));
          if (row && op === "update") Object.assign(row, body);
          return { data: row && columns ? Object.fromEntries(columns.map((key) => [key, row[key]])) : null };
        },
      };
      return query;
    },
  };
}

async function fixture(t, environment = env, db = databaseFixture()) {
  let now = Date.parse("2026-12-02T00:00:00Z");
  db.setClock(() => now);
  const logs = [];
  const app = Fastify({ logger: { stream: { write: (line) => logs.push(line) } } });
  t.after(() => app.close());
  await app.register(cors, { origin: true, methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"] });
  await app.register(swagger, { openapi: { info: { title: "Test", version: "1" },
    components: { securitySchemes: { websiteCustomerBearer } } } });
  await app.register(websiteAuthRoutes, { prefix: "/website", db, config: readWebsiteAuthConfig(environment), now: () => now });
  const checkoutAuth = createWebsiteAuthService({ db, config: readWebsiteAuthConfig(environment), now: () => now });
  const orderOptions = { resolveCheckoutOwner: (request) => checkoutAuth.checkoutCustomerId(bearerToken(request)) };
  await app.register(websiteOrdersRoutes, orderOptions);
  await app.register(websiteOrdersRoutes, { ...orderOptions, prefix: "/website" });
  app.get("/unrelated", async () => ({ ok: true }));
  await app.ready();
  const send = (path, { payload, token, headers = {}, ip = "192.0.2.1" } = {}) => app.inject({
    method: path === "profile" ? "PATCH" : path === "session" ? "GET" : "POST",
    url: path === "profile" ? "/website/customer/profile" : `${prefix}/${path}`, payload, remoteAddress: ip,
    headers: {
      origin, ...(token && { authorization: `Bearer ${token}` }), ...headers,
    },
  });
  return { app, db, send, advance: (days) => { now += days * day; }, logs };
}

function sessionToken(response) {
  assert.equal(response.statusCode, 200, response.body);
  const { sessionToken } = response.json();
  assert.match(sessionToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(response.headers["set-cookie"], undefined);
  return sessionToken;
}

function digest(value) {
  const token = Buffer.from(value, "base64url");
  assert.equal(token.length, 32);
  return "\\x" + createHash("sha256").update(token).digest("hex");
}

test("both checkout aliases reject expired and revoked sessions and fail closed on session-store failure", async (t) => {
  const { app, db, send, advance } = await fixture(t);
  const credentials = { phone, pin };
  await send("register", { payload: credentials });
  const expired = sessionToken(await send("login", { payload: credentials }));
  advance(91);
  const revoked = sessionToken(await send("login", { payload: credentials }));
  await send("logout", { token: revoked });
  const active = sessionToken(await send("login", { payload: credentials }));
  for (const url of ["/orders", "/website/orders"]) {
    const submit = (token) => app.inject({
      method: "POST", url, headers: { authorization: `Bearer ${token}`, "idempotency-key": randomUUID() },
      payload: {
        customer: { name: "Fixture", phone, city: "Moscow", address: "Fixture address" },
        delivery: { provider: "ozon", deliveryPointId: "123" },
        items: [{ variantId: 1, quantity: 1 }],
      },
    });
    for (const token of [expired, revoked]) {
      const response = await submit(token);
      assert.equal(response.statusCode, 401, response.body);
      assert.equal(response.headers["www-authenticate"], "Bearer");
      assert.equal(response.json().code, "AUTH_SESSION_INVALID");
    }
    db.failure.add("customer_sessions");
    const unavailable = await submit(active);
    db.failure.delete("customer_sessions");
    assert.equal(unavailable.statusCode, 503, unavailable.body);
    assert.equal(unavailable.json().code, "AUTH_UNAVAILABLE");
  }
});

test("registration, formatted phone and a leading-zero PIN preserve guest data and the first credential", async (t) => {
  const { db, send, logs } = await fixture(t);
  const original = { ...db.customers.get(phone) };
  const enrollment = await send("register", { payload: { phone: "+7 (999) 111-00-01", pin, name: "Entered name" } });
  assert.equal(enrollment.statusCode, 204, enrollment.body);
  assert.equal(enrollment.body, "");
  assert.equal(enrollment.headers["set-cookie"], undefined);
  const firstHash = db.credentials.get(original.id).pin_hash;
  assert.match(firstHash, /^scrypt\$v1\$first\$[0-9a-f]{32}\$[0-9a-f]{64}$/);

  assert.equal((await send("register", { payload: { phone, pin: "333333" } })).statusCode, 204);
  assert.equal(db.credentials.get(original.id).pin_hash, firstHash);
  assert.deepEqual(db.customers.get(phone), original);
  const loggedIn = await send("login", { payload: { phone: "79991110001", pin } });
  assert.equal(loggedIn.statusCode, 200, loggedIn.body);
  const token = sessionToken(loggedIn);
  assert.deepEqual(loggedIn.json(), { authenticated: true, sessionToken: token });
  assert.equal(loggedIn.headers["cache-control"], "no-store");
  assert.equal(db.sessions.get(digest(token)).customer_id, original.id);
  assert.deepEqual((await send("session", { token })).json(), { authenticated: true, customer: { id: original.id, name: "Entered name", phone } });
  for (const authorization of ["Basic " + token, "Bearer invalid", "Bearer " + "A".repeat(43)]) {
    assert.deepEqual((await send("session", { headers: { authorization } })).json(), { authenticated: false });
  }
  assert.ok(!logs.join("").includes(token));
  assert.ok(db.calls.filter(({ name }) => name === "customers").every((call) => ["id", "phone"].includes(call.columns.join())));
  assert.ok(!JSON.stringify(db.calls).includes(token));
  assert.ok(!logs.join("").includes(pin));
});

test("profile changes use the bearer owner and never return an existing guest name", async (t) => {
  const { db, app, send } = await fixture(t);
  const payload = { phone, pin };
  const otherPhone = "+79991110088";
  await send("register", { payload });
  await send("register", { payload: { phone: otherPhone, pin, name: "Other account" } });
  const token = sessionToken(await send("login", { payload }));
  const other = sessionToken(await send("login", { payload: { phone: otherPhone, pin } }));
  assert.deepEqual((await send("session", { token })).json(), {
    authenticated: true, customer: { id: db.customers.get(phone).id, name: null, phone },
  });
  assert.equal((await send("profile", { payload: { name: "No token" } })).statusCode, 401);
  assert.equal((await send("profile", { token, headers: { origin: "https://other.invalid" },
    payload: { name: "Wrong origin" } })).statusCode, 403);
  for (const payload of [{}, { name: 123 }, { name: "x".repeat(121) },
    { name: "Wrong customer", customerId: db.customers.get(otherPhone).id },
    { name: "Wrong phone", phone: otherPhone }]) {
    assert.equal((await send("profile", { token, payload })).statusCode, 400);
  }
  const headers = { origin: "https://www.ladeparfume.ru" };
  const preflight = await app.inject({ method: "OPTIONS", url: "/website/customer/profile", headers: {
    ...headers, "access-control-request-method": "PATCH", "access-control-request-headers": "authorization,content-type",
  } });
  assert.equal(preflight.statusCode, 204);
  assert.match(preflight.headers["access-control-allow-methods"], /PATCH/);
  const updated = await send("profile", { token, headers, payload: { name: "  My name  " } });
  assert.deepEqual(updated.json(), { customer: { id: db.customers.get(phone).id, name: "My name", phone } });
  assert.equal(updated.headers["cache-control"], "no-store");
  assert.deepEqual((await send("session", { token })).json(), {
    authenticated: true, customer: { id: db.customers.get(phone).id, name: "My name", phone },
  });
  assert.deepEqual((await send("session", { token: other })).json(), {
    authenticated: true, customer: { id: db.customers.get(otherPhone).id, name: "Other account", phone: otherPhone },
  });
  assert.equal(db.customers.get(phone).name, "Private guest name");
  assert.deepEqual((await send("profile", { token, payload: { name: null } })).json(), {
    customer: { id: db.customers.get(phone).id, name: null, phone },
  });
  await send("logout", { token });
  assert.equal((await send("profile", { token, payload: { name: "Revoked" } })).statusCode, 401);
});

test("wrong PIN and unknown phone use identical responses and equivalent lookup paths", async (t) => {
  const { db, send } = await fixture(t);
  await send("register", { payload: { phone, pin } });
  const wrong = await send("login", { payload: { phone, pin: "111111" } });
  const unknown = await send("login", { payload: { phone: "+79991110002", pin: "111111" } });
  assert.equal(wrong.statusCode, 401);
  assert.equal(unknown.statusCode, 401);
  assert.equal(wrong.body, unknown.body);
  assert.equal(unknown.json().code, "INVALID_CREDENTIALS");
  assert.equal(unknown.json().sessionToken, undefined);
  assert.equal(db.calls.filter(({ name }) => name === "customer_credentials").length, 2);
});

test("concurrent enrollment uses the same canonical phone and only the winning PIN works", async (t) => {
  const { db, send } = await fixture(t);
  const number = "+79991110003";
  const a = "222222";
  const b = "444444";
  const results = await Promise.all([
    send("register", { payload: { phone: number, pin: a } }),
    send("register", { payload: { phone: "7 (999) 111-00-03", pin: b } }),
  ]);
  assert.deepEqual(results.map((result) => result.statusCode), [204, 204]);
  assert.equal(db.credentials.size, 1);
  const logins = await Promise.all([a, b].map((candidate) => send("login", { payload: { phone: number, pin: candidate } })));
  assert.deepEqual(logins.map((result) => result.statusCode).sort(), [200, 401]);
});

test("scrypt work is bounded and overflow returns a generic 503", async (t) => {
  const { db, send } = await fixture(t);
  const responses = await Promise.all(["+79991110006", "+79991110007", "+79991110008"].map((phone) =>
    send("register", { payload: { phone, pin } })));
  assert.deepEqual(responses.map((response) => response.statusCode).sort(), [204, 204, 503]);
  assert.equal(responses.find((response) => response.statusCode === 503).json().code, "AUTH_UNAVAILABLE");
  assert.equal(db.credentials.size, 2);
});

test("phone and IP buckets are independent and forwarded headers cannot bypass either limit", async (t) => {
  const { db, send } = await fixture(t);
  const rate = (limit) => db.calls.filter(({ args }) => args?.p_limit === limit);
  const known = await send("register", { payload: { phone, pin }, ip: "192.0.2.2" });
  assert.equal(known.statusCode, 204);
  const phoneKey = rate(5)[0].args.p_bucket_key;
  const ipKey = rate(30)[0].args.p_bucket_key;
  assert.match(phoneKey, /^\\x[0-9a-f]{64}$/);
  assert.notEqual(phoneKey, ipKey);
  db.buckets.set(phoneKey, 5);
  const limitedPhone = await send("login", { payload: { phone: "7-999-111-00-01", pin }, ip: "192.0.2.4" });
  assert.equal(limitedPhone.statusCode, 429);
  assert.equal(limitedPhone.headers["retry-after"], "900");
  db.buckets.set(ipKey, 30);
  const limitedIp = await send("register", {
    payload: { phone: "+79991110009", pin }, ip: "::ffff:192.0.2.2",
    headers: { "x-forwarded-for": "203.0.113.8", "x-real-ip": "203.0.113.8" },
  });
  assert.equal(limitedIp.statusCode, 429);
  assert.equal(rate(30).at(-1).args.p_bucket_key, ipKey);
  assert.equal(db.credentials.size, 1);
  assert.equal(db.calls.filter(({ name }) => name === "customers").length, 0);
});

test("both production origins can register, log in and log out with CORS", async (t) => {
  const { app, send } = await fixture(t);
  for (const storefrontOrigin of [origin, "https://www.ladeparfume.ru"]) {
    const headers = { origin: storefrontOrigin };
    for (const path of ["register", "login", "logout"]) {
      const preflight = await app.inject({ method: "OPTIONS", url: `${prefix}/${path}`, headers: {
        ...headers,
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization,content-type",
      } });
      assert.equal(preflight.statusCode, 204);
      assert.equal(preflight.headers["access-control-allow-origin"], storefrontOrigin);
      assert.match(preflight.headers["access-control-allow-headers"], /authorization/i);
      assert.match(preflight.headers["access-control-allow-headers"], /content-type/i);
    }
    const registration = await send("register", { headers, payload: { phone, pin } });
    assert.equal(registration.statusCode, 204);
    assert.equal(registration.headers["access-control-allow-origin"], storefrontOrigin);
    const login = await send("login", { headers, payload: { phone, pin } });
    const token = sessionToken(login);
    assert.equal(login.headers["access-control-allow-origin"], storefrontOrigin);
    const logout = await send("logout", { headers, token });
    assert.equal(logout.statusCode, 204);
    assert.equal(logout.headers["access-control-allow-origin"], storefrontOrigin);
  }
});

test("origin, CORS, JSON and strict string inputs are checked before database calls", async (t) => {
  const { app, db, send } = await fixture(t);
  for (const path of ["register", "login", "logout"]) {
    for (const rejectedOrigin of ["https://sub.ladeparfume.ru", "http://www.ladeparfume.ru",
      "https://www.ladeparfume.ru.evil.example"]) {
      const rejected = await send(path, { headers: { origin: rejectedOrigin } });
      assert.equal(rejected.statusCode, 403);
      assert.equal(rejected.json().code, "AUTH_ORIGIN_REJECTED");
    }
  }
  const preflight = await app.inject({ method: "OPTIONS", url: `${prefix}/session`, headers: {
    origin, "access-control-request-method": "GET", "access-control-request-headers": "authorization",
  } });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], origin);
  assert.match(preflight.headers["access-control-allow-headers"], /authorization/i);
  assert.equal((await send("register", { payload: "plain text" })).statusCode, 415);
  const malformed = await send("register", { payload: "{", headers: { "content-type": "application/json" } });
  assert.equal(malformed.json().code, "AUTH_VALIDATION_ERROR");
  for (const payload of [
    { phone, pin: 123456 }, { phone, pin: "12345\n" }, { phone, pin: "１２３４５６" },
    { phone: "89991110001", pin }, { phone: "+7 999letters1110001", pin },
    { phone: 79991110001, pin }, { phone, pin, name: false },
  ]) assert.equal((await send("register", { payload })).statusCode, 400, JSON.stringify(payload));
  assert.equal((await send("register", { payload: { phone, pin, name: "x".repeat(1500) } })).statusCode, 413);
  assert.equal(db.calls.length, 0);
  const crossOrigin = await app.inject({ url: "/unrelated", headers: { origin: "https://other.invalid" } });
  assert.equal(crossOrigin.headers["access-control-allow-origin"], "https://other.invalid");
  assert.equal(crossOrigin.headers["access-control-allow-credentials"], undefined);
});

test("sliding expiry, browser replacement, independent sessions, expiration and logout", async (t) => {
  const { db, send, advance } = await fixture(t);
  const payload = { phone, pin };
  await send("register", { payload });
  const first = sessionToken(await send("login", { payload }));
  const otherBrowser = sessionToken(await send("login", { payload }));
  assert.notEqual(first, otherBrowser);
  const replacement = sessionToken(await send("login", { payload, token: first }));
  assert.equal((await send("session", { token: first })).json().authenticated, false);
  assert.equal((await send("session", { token: otherBrowser })).json().authenticated, true);
  assert.equal((await send("session", { token: replacement })).headers["set-cookie"], undefined);
  assert.deepEqual((await send("session")).json(), { authenticated: false });
  advance(8);
  const renewal = await send("session", { token: replacement });
  assert.deepEqual(renewal.json(), { authenticated: true, customer: { id: db.customers.get(phone).id, name: null, phone } });
  assert.equal(db.sessions.get(digest(replacement)).expires_at, new Date(Date.parse("2026-12-02T00:00:00Z") + 98 * day).toISOString());
  advance(83);
  assert.deepEqual((await send("session", { token: otherBrowser })).json(), { authenticated: false });
  assert.deepEqual((await send("session", { token: replacement })).json(), { authenticated: true, customer: { id: db.customers.get(phone).id, name: null, phone } });
  const logout = await send("logout", { token: replacement });
  assert.equal(logout.statusCode, 204);
  assert.ok(db.sessions.get(digest(replacement)).revoked_at);
  assert.equal(logout.body, "");
  assert.deepEqual((await send("session", { token: replacement })).json(), { authenticated: false });
  assert.equal((await send("logout", { token: replacement })).statusCode, 204);
});

test("database failures are generic, fail closed and preserve the existing session if logout fails", async (t) => {
  const { db, send, logs } = await fixture(t);
  const payload = { phone, pin };
  db.failure.add("consume_website_auth_rate_limit_v1");
  const blocked = await send("register", { payload });
  assert.equal(blocked.statusCode, 503);
  assert.equal(blocked.headers["cache-control"], "no-store");
  assert.equal(db.credentials.size, 0);
  db.failure.clear();
  db.failure.add("enroll_website_customer_v1");
  assert.equal((await send("register", { payload })).statusCode, 503);
  db.failure.clear();
  await send("register", { payload });
  db.failure.add("customers");
  assert.equal((await send("login", { payload })).statusCode, 503);
  db.failure.clear();
  const token = sessionToken(await send("login", { payload }));
  db.failure.add("customer_sessions:update");
  const logout = await send("logout", { token });
  assert.equal(logout.statusCode, 503);
  assert.equal(logout.headers["set-cookie"], undefined);
  assert.equal((await send("login", { payload, token })).json().sessionToken, undefined);
  db.failure.add("customer_sessions:select");
  assert.equal((await send("session", { token })).statusCode, 503);
  assert.equal(blocked.body, logout.body);
  assert.ok(!logs.join("").includes("private database detail"));
});

test("configuration fails closed and an older pepper can verify a stored hash", async (t) => {
  assert.throws(() => readWebsiteAuthConfig({ NODE_ENV: "production" }), /authentication secrets/);
  assert.throws(() => readWebsiteAuthConfig({ ...env, WEBSITE_AUTH_RATE_LIMIT_KEY: "00".repeat(32) }), /authentication secrets/);
  assert.equal(readWebsiteAuthConfig({}), null);
  const { db, send } = await fixture(t);
  await send("register", { payload: { phone, pin } });
  const rotated = await fixture(t, { ...env, WEBSITE_AUTH_PIN_PEPPER_VERSION: "second" }, db);
  assert.equal((await rotated.send("login", { payload: { phone, pin } })).statusCode, 200);
});

test("OpenAPI documents bearer security and limits the session response to authentication status", async (t) => {
  const { app } = await fixture(t);
  const docs = app.swagger();
  assert.deepEqual(docs.components.securitySchemes.websiteCustomerBearer, websiteCustomerBearer);
  const statuses = {
    register: ["204", "400", "403", "413", "415", "429", "503"],
    login: ["200", "400", "401", "403", "413", "415", "429", "503"],
    session: ["200", "503"],
    logout: ["204", "400", "403", "413", "415", "503"],
  };
  for (const [path, expected] of Object.entries(statuses)) {
    const spec = docs.paths[`${prefix}/${path}`][path === "session" ? "get" : "post"];
    assert.deepEqual(Object.keys(spec.responses), expected);
    if (path !== "register") assert.deepEqual(spec.security, [{ websiteCustomerBearer: [] }, {}]);
    const success = spec.responses["200"] ?? spec.responses["204"];
    if (path === "login") assert.deepEqual(Object.keys(success.content["application/json"].schema.properties),
      ["authenticated", "sessionToken"]);
    if (spec.requestBody) {
      assert.equal(spec.requestBody.content["application/json"].schema.properties.pin.type, "string");
      assert.equal(spec.responses["429"].headers["Retry-After"].schema.type, "integer");
    }
  }
  const sessionSchema = docs.paths[`${prefix}/session`].get.responses["200"].content["application/json"].schema;
  assert.deepEqual(sessionSchema.oneOf.map((item) => item.required), [["authenticated"], ["authenticated", "customer"]]);
  assert.equal(sessionSchema.oneOf[1].properties.customer.properties.id.format, "uuid");
  const profile = docs.paths["/website/customer/profile"].patch;
  assert.deepEqual(profile.security, [{ websiteCustomerBearer: [] }]);
  assert.deepEqual(Object.keys(profile.requestBody.content["application/json"].schema.properties), ["name"]);
  assert.deepEqual(Object.keys(profile.responses), ["200", "400", "401", "403", "413", "415", "503"]);
  assert.doesNotMatch(JSON.stringify(docs.paths), /pin_hash|token_hash|phone_verified_at/);
});
