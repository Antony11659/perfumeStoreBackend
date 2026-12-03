import { isIP, SocketAddress } from "node:net";
import { websiteAuthSchemas } from "./websiteAuthSchemas.js";
import { createWebsiteAuthService, normalizeWebsiteAuthPhone, websiteAuthRateLimit } from "./websiteAuthService.js";
import { getWebsiteCustomerOrder, listWebsiteCustomerOrders } from "./websiteCustomerOrders.js";
import { websiteCustomerOrderSchemas } from "./websiteCustomerOrderSchemas.js";

const allowedOrigins = new Set(["https://ladeparfume.ru", "https://www.ladeparfume.ru"]);

function error(reply, status, code, message) {
  return reply.code(status).send({ code, message });
}

function invalidInput(reply) {
  return error(reply, 400, "AUTH_VALIDATION_ERROR", "Invalid authentication request.");
}

function connectionIp(ip) {
  if (!ip || ip.includes("%")) return null;
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6) return null;
  const canonical = new SocketAddress({ address: ip, family: "ipv6" }).address;
  return canonical.startsWith("::ffff:") ? canonical.slice(7) : canonical;
}

export function bearerToken(request) {
  return /^Bearer +([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? "")?.[1];
}

export default async function websiteAuthRoutes(fastify, { db, config, now = Date.now }) {
  const auth = config && createWebsiteAuthService({ db, config, now });

  fastify.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if ((request.method === "POST" || request.method === "PATCH") && !allowedOrigins.has(request.headers.origin)) {
      return error(reply, 403, "AUTH_ORIGIN_REJECTED", "Storefront origin required.");
    }
    if (!auth) return error(reply, 503, "AUTH_UNAVAILABLE", "Authentication is temporarily unavailable.");
  });

  fastify.setErrorHandler((cause, request, reply) => {
    if (cause.statusCode === 413) return error(reply, 413, "AUTH_BODY_TOO_LARGE", "Authentication request body is too large.");
    if (cause.statusCode === 415) return error(reply, 415, "AUTH_JSON_REQUIRED", "Expected application/json.");
    if (cause.validation || cause.statusCode === 400) return invalidInput(reply);
    request.log.warn("Website authentication temporarily unavailable");
    return error(reply, 503, "AUTH_UNAVAILABLE", "Authentication is temporarily unavailable.");
  });

  const requireJson = async (request, reply) => {
    const contentType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
    if (contentType !== "application/json") return error(reply, 415, "AUTH_JSON_REQUIRED", "Expected application/json.");
  };
  const requireStrings = async (request, reply) => {
    const body = request.body;
    if (!body || typeof body.phone !== "string" || typeof body.pin !== "string" ||
        (Object.hasOwn(body, "name") && typeof body.name !== "string")) return invalidInput(reply);
  };
  const consume = async (request, reply) => {
    const phone = normalizeWebsiteAuthPhone(request.body.phone);
    if (!phone) {
      invalidInput(reply);
      return null;
    }
    if (!await auth.consumeLimits(phone, connectionIp(request.raw.socket.remoteAddress))) {
      reply.header("Retry-After", String(websiteAuthRateLimit.seconds));
      error(reply, 429, "AUTH_RATE_LIMITED", "Too many authentication attempts.");
      return null;
    }
    return { ...request.body, phone };
  };

  const pinRoute = { bodyLimit: 1024, onRequest: requireJson, preValidation: requireStrings };
  fastify.post("/auth/register", { ...pinRoute, schema: websiteAuthSchemas.register }, async (request, reply) => {
    const input = await consume(request, reply);
    if (!input) return;
    await auth.register(input);
    return reply.code(204).send();
  });

  fastify.post("/auth/login", { ...pinRoute, schema: websiteAuthSchemas.login }, async (request, reply) => {
    const input = await consume(request, reply);
    if (!input) return;
    const sessionToken = await auth.login(input, bearerToken(request));
    if (!sessionToken) return error(reply, 401, "INVALID_CREDENTIALS", "Invalid phone or PIN.");
    return { authenticated: true, sessionToken };
  });

  fastify.get("/auth/session", { exposeHeadRoute: false, schema: websiteAuthSchemas.session }, async (request, reply) => {
    const customer = await auth.session(bearerToken(request));
    return customer ? { authenticated: true, customer } : { authenticated: false };
  });

  fastify.post("/auth/logout", { bodyLimit: 1024, schema: websiteAuthSchemas.logout }, async (request, reply) => {
    await auth.revoke(bearerToken(request));
    return reply.code(204).send();
  });

  fastify.patch("/customer/profile", {
    bodyLimit: 1024, onRequest: requireJson, schema: websiteAuthSchemas.profile,
    preValidation: async (request, reply) => {
      const body = request.body;
      if (!body || Object.keys(body).length !== 1 || !Object.hasOwn(body, "name") ||
          (body.name !== null && typeof body.name !== "string")) return invalidInput(reply);
    },
  }, async (request, reply) => {
    const customer = await auth.updateProfile(bearerToken(request), request.body.name);
    if (!customer) return reply.header("WWW-Authenticate", "Bearer")
      .code(401).send({ code: "AUTH_REQUIRED", message: "Valid customer session required." });
    return { customer };
  });

  const requireOrderOwner = async (request, reply) => {
    const ownerId = await auth.checkoutCustomerId(bearerToken(request));
    if (!ownerId) reply.header("WWW-Authenticate", "Bearer")
      .code(401).send({ code: "AUTH_REQUIRED", message: "Valid customer session required." });
    return ownerId;
  };
  fastify.get("/customer/orders", {
    exposeHeadRoute: false, schema: websiteCustomerOrderSchemas.list,
  }, async (request, reply) => {
    const ownerId = await requireOrderOwner(request, reply);
    if (!ownerId) return;
    return listWebsiteCustomerOrders(db, ownerId, request.query);
  });
  fastify.get("/customer/orders/:orderId", {
    exposeHeadRoute: false, schema: websiteCustomerOrderSchemas.detail,
  }, async (request, reply) => {
    const ownerId = await requireOrderOwner(request, reply);
    if (!ownerId) return;
    const order = await getWebsiteCustomerOrder(db, ownerId, request.params.orderId);
    if (!order) return error(reply, 404, "ORDER_NOT_FOUND", "Order not found.");
    return { order };
  });
}
