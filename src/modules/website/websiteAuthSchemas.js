export const websiteCustomerBearer = {
  type: "http",
  scheme: "bearer",
  description: "Opaque customer session token returned by login.",
};

const tag = ["Website customer authentication"];
const status = (authenticated) => ({
  type: "object",
  additionalProperties: false,
  required: ["authenticated"],
  properties: { authenticated: { type: "boolean", enum: [authenticated] } },
});
const error = (description, code) => ({
  description,
  type: "object",
  additionalProperties: false,
  required: ["code", "message"],
  properties: { code: { type: "string", enum: [code] }, message: { type: "string" } },
});
const body = {
  type: "object",
  additionalProperties: false,
  required: ["phone", "pin"],
  properties: {
    phone: { type: "string", minLength: 1, maxLength: 40, description: "Russian phone in +7 format, with optional spaces, parentheses and hyphens." },
    pin: { type: "string", pattern: "^[0-9]{6}$", minLength: 6, maxLength: 6, writeOnly: true },
  },
};
const originError = error("The mutation requires the exact storefront Origin.", "AUTH_ORIGIN_REJECTED");
const unavailable = error("Authentication is temporarily unavailable, including database or hashing capacity errors.", "AUTH_UNAVAILABLE");
const validation = error("Invalid JSON body, phone, PIN or name.", "AUTH_VALIDATION_ERROR");
const largeBody = error("Authentication request body exceeded the size limit.", "AUTH_BODY_TOO_LARGE");
const inputErrors = {
  400: validation,
  403: originError,
  413: largeBody,
  415: error("Expected application/json.", "AUTH_JSON_REQUIRED"),
  429: {
    ...error("A phone or IP attempt limit was reached.", "AUTH_RATE_LIMITED"),
    headers: { "Retry-After": { description: "Conservative cooldown in seconds.", type: "integer" } },
  },
  503: unavailable,
};
const displayName = { type: ["string", "null"], maxLength: 120 };
const customer = {
  type: "object",
  additionalProperties: false,
  required: ["id", "name", "phone"],
  properties: {
    id: { type: "string", format: "uuid", description: "Stable customer account identifier." },
    name: displayName,
    phone: { type: "string" },
  },
};
const optionalBearer = [{ websiteCustomerBearer: [] }, {}];

export const websiteAuthSchemas = {
  register: {
    tags: tag, summary: "Register a customer PIN",
    description: "Requires the storefront Origin and JSON. The optional name sets the display name for a new account. Existing credentials and display names are preserved. Registration does not verify the phone or start a session.",
    body: { ...body, properties: { ...body.properties, name: { type: "string", maxLength: 120 } } },
    response: { 204: { type: "null", description: "Enrollment accepted, including an existing credential." }, ...inputErrors },
  },
  login: {
    tags: tag, summary: "Log in with a phone and PIN", security: optionalBearer,
    description: "Requires the storefront Origin and JSON. Returns an opaque session token. If a bearer token is supplied, successful login revokes that session.",
    body,
    response: {
      200: {
        ...status(true),
        required: ["authenticated", "sessionToken"],
        properties: {
          ...status(true).properties,
          sessionToken: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$", description: "Send as Authorization: Bearer <sessionToken>." },
        },
      },
      401: error("Unknown phone or incorrect PIN.", "INVALID_CREDENTIALS"),
      ...inputErrors,
    },
  },
  session: {
    tags: tag, summary: "Check or renew the browser session", security: optionalBearer,
    description: "Renews an eligible bearer session without changing its token. Missing, invalid, expired or revoked tokens return authenticated: false.",
    response: {
      200: {
        description: "Authentication status and safe account profile when authenticated.",
        oneOf: [status(false), {
          ...status(true),
          required: ["authenticated", "customer"],
          properties: { ...status(true).properties, customer },
        }],
      },
      503: unavailable,
    },
  },
  logout: {
    tags: tag, summary: "Log out this browser", security: optionalBearer,
    description: "Requires the storefront Origin. Revokes the supplied bearer session.",
    response: {
      204: { type: "null", description: "Logged out, including an absent or previously revoked session." },
      400: validation,
      403: inputErrors[403],
      413: largeBody,
      415: inputErrors[415],
      503: unavailable,
    },
  },
  profile: {
    tags: tag, summary: "Update the authenticated customer display name",
    description: "Requires a storefront Origin and a valid bearer session. Send null or a blank string to clear the display name.",
    security: [{ websiteCustomerBearer: [] }],
    body: { type: "object", additionalProperties: false, required: ["name"], properties: { name: displayName } },
    response: {
      200: { type: "object", additionalProperties: false, required: ["customer"], properties: { customer } },
      400: validation,
      401: {
        ...error("Missing or invalid customer session.", "AUTH_REQUIRED"),
        headers: { "WWW-Authenticate": { type: "string" } },
      },
      403: originError,
      413: largeBody,
      415: inputErrors[415],
      503: unavailable,
    },
  },
};
