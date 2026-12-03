export const createWebsiteOrderSchema = {
  tags: ["Website"],

  summary: "Create website order",

  security: [{ websiteCustomerBearer: [] }, {}],
  description:
    "Creates a new order from the LaDePurfum website. Prices, totals and delivery details are calculated by the backend. Send a stable Idempotency-Key UUID for one checkout attempt. Completed retries return the original response with HTTP 201. A supplied bearer must identify an active customer session. A different request, customer, or guest state with the same key returns 409. ORDER_IN_PROGRESS (409) and persistence failures (503) require retrying the same key and body; a timeout does not prove rollback. New purchases containing archived perfumes return WEBSITE_PERFUME_ARCHIVED (409). During compatibility rollout, omitted keys are accepted without retry deduplication.",

  headers: {
    type: "object",
    properties: {
      "idempotency-key": {
        type: "string",
        description: "One non-nil UUID retained across retries of the same checkout attempt.",
      },
    },
  },


  body: {
    type: "object",

    required: [
      "customer",
      "delivery",
      "items",
    ],

    additionalProperties: false,

    properties: {

      /* =========================
         CUSTOMER
      ========================= */

      customer: {
        type: "object",

        required: [
          "name",
          "phone",
          "city",
          "address",
        ],

        additionalProperties: false,

        properties: {

          name: {
            type: "string",
            minLength: 1,
          },

          phone: {
            type: "string",
            minLength: 1,
          },

          messenger: {
            type: ["string", "null"],
          },

          city: {
            type: "string",
            minLength: 1,
          },

          address: {
            type: "string",
            minLength: 1,
          },

          comment: {
            type: ["string", "null"],
          },

        },
      },


      /* =========================
         DELIVERY
      ========================= */

      delivery: {
        type: "object",

        required: [
          "provider",
          "deliveryPointId",
        ],

        additionalProperties: false,

        properties: {

          provider: {
            type: "string",
            enum: [
              "ozon",
            ],
          },

          deliveryPointId: {
            type: "string",
            minLength: 1,
          },

          quoteMode: {
            type: "string",
            enum: ["snapshot"],
            description: "Opt in to gated basket-based delivery and atomic parcel and quote snapshot persistence. Preserve on idempotent retry.",
          },
        },
      },


      /* =========================
         PROMO
      ========================= */

      promoCode: {
        type: ["string", "null"],
      },


      /* =========================
         ITEMS
      ========================= */

      items: {
        type: "array",

        minItems: 1,

        items: {
          type: "object",

          required: [
            "variantId",
            "quantity",
          ],

          additionalProperties: false,

          properties: {

            variantId: {
              type: "integer",
              minimum: 1,
            },

            quantity: {
              type: "integer",
              minimum: 1,
            },

          },
        },
      },

    },
  },


  /* =========================
     RESPONSES
  ========================= */

  response: {

    /* =========================
       201
    ========================= */

    201: {
      type: "object",

      properties: {

        success: {
          type: "boolean",
        },

        order: {
          type: "object",

          properties: {

            id: {
              type: "integer",
            },

            orderNumber: {
              type: "string",
            },

            pricingMode: {
              type: "string",
            },

            subtotal: {
              type: "number",
            },

            deliveryPrice: {
              type: "number",
            },

            total: {
              type: "number",
            },

            status: {
              type: "string",
            },

          },
        },

      },
    },


    /* =========================
       400
    ========================= */

    400: {
      type: "object",
      description: "Invalid checkout request, including WEBSITE_PARCEL_MANUAL_ORDER_REQUIRED for snapshot baskets above 1350 ml.",

      properties: {

        success: {
          type: "boolean",
        },

        code: {
          type: "string",
        },

        message: {
          type: "string",
        },

      },
    },


    /* =========================
       500
    ========================= */

    401: {
      type: "object", description: "Supplied customer session is invalid, expired or revoked.",
      properties: { success: { type: "boolean" }, code: { type: "string" }, message: { type: "string" } },
    },

    409: {
      description: "Conflicting checkout payload or purchase owner, concurrent finalization, or archived perfume.",
      type: "object",
      properties: {
        success: { type: "boolean" },
        code: { type: "string", enum: ["IDEMPOTENCY_KEY_CONFLICT", "ORDER_IN_PROGRESS", "WEBSITE_PERFUME_ARCHIVED"] },
        message: { type: "string" },
      },
    },

    502: {
      type: "object",
      properties: {
        success: { type: "boolean" },
        code: { type: "string" },
        message: { type: "string" },
      },
    },

    503: {
      type: "object",
      properties: {
        success: { type: "boolean" },
        code: { type: "string" },
        message: { type: "string" },
      },
    },

    500: {
      type: "object",

      properties: {

        success: {
          type: "boolean",
        },

        message: {
          type: "string",
        },

      },
    },

  },
};
