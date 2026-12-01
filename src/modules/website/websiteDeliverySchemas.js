export const addressSuggestionsSchema = {
    tags: ["Website Delivery"],
  
    summary: "Suggest delivery addresses",
  
    description:
      "Returns address suggestions for the La De Parfum website checkout.",
  
    querystring: {
      type: "object",
  
      required: [
        "query",
      ],
  
      additionalProperties: false,
  
      properties: {
        query: {
          type: "string",
          minLength: 2,
          maxLength: 200,
        },
      },
    },
  
    response: {
      200: {
        type: "object",
  
        properties: {
          success: {
            type: "boolean",
          },
  
          suggestions: {
            type: "array",
  
            items: {
              type: "object",
  
              properties: {
                address: {
                  type: ["string", "null"],
                },
  
                city: {
                  type: ["string", "null"],
                },
  
                street: {
                  type: ["string", "null"],
                },
  
                house: {
                  type: ["string", "null"],
                },
  
                latitude: {
                  type: ["number", "null"],
                },
  
                longitude: {
                  type: ["number", "null"],
                },
              },
            },
          },
        },
      },
  
      400: {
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
  
  
  export const checkDeliveryClientSchema = {
    tags: ["Website Delivery"],
  
    summary: "Check Ozon Delivery customer",
  
    description:
      "Checks whether Ozon Delivery is available for the customer's phone number.",
  
    body: {
      type: "object",
  
      required: [
        "phone",
      ],
  
      additionalProperties: false,
  
      properties: {
        phone: {
          type: "string",
          minLength: 1,
        },
      },
    },
  
    response: {
      200: {
        type: "object",
  
        properties: {
          success: {
            type: "boolean",
          },
  
          canBeDelivered: {
            type: "boolean",
          },
        },
      },
  
      400: {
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
  
  
  export const verifyDeliveryPointSchema = {
    tags: ["Website Delivery"],
  
    summary: "Verify Ozon pickup point",
  
    description:
      "Checks whether an active Ozon pickup point exists near the selected address coordinates.",
  
    body: {
      type: "object",
  
      required: [
        "latitude",
        "longitude",
      ],
  
      additionalProperties: false,
  
      properties: {
        latitude: {
          type: "number",
          minimum: -90,
          maximum: 90,
        },
  
        longitude: {
          type: "number",
          minimum: -180,
          maximum: 180,
        },
      },
    },
  
    response: {
      200: {
        type: "object",
  
        properties: {
          success: {
            type: "boolean",
          },
  
          found: {
            type: "boolean",
          },
  
          point: {
            anyOf: [
              {
                type: "object",
  
                properties: {
                  deliveryPointId: {
                    type: "integer",
                  },
  
                  name: {
                    type: ["string", "null"],
                  },
  
                  address: {
                    type: ["string", "null"],
                  },
  
                  type: {
                    type: ["string", "null"],
                  },
  
                  latitude: {
                    type: "number",
                  },
  
                  longitude: {
                    type: "number",
                  },
  
                  distanceMeters: {
                    type: "integer",
                  },
  
                  storagePeriodDays: {
                    type: ["integer", "null"],
                  },
                },
              },
  
              {
                type: "null",
              },
            ],
          },
        },
      },
  
      400: {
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
  
  
  const dynamicCheckoutErrorSchema = {
    type: "object",
    properties: {
      success: { type: "boolean" },
      code: { type: "string" },
      message: { type: "string" },
    },
  };

  export const deliveryCheckoutSchema = {
    tags: ["Website Delivery"],
  
    summary: "Calculate Ozon delivery",
  
    description:
      "Supply declaredValue for legacy fixed-parcel checkout, or supply items and optional promoCode for gated basket-based checkout. Basket pricing and parcel specifications are resolved by the server.",
  
    body: {
      type: "object",
  
      required: [
        "phone",
        "deliveryPointId",
      ],
      oneOf: [
        { required: ["declaredValue"], not: { anyOf: [{ required: ["items"] }, { required: ["promoCode"] }] } },
        { required: ["items"], not: { required: ["declaredValue"] } },
      ],
  
      additionalProperties: false,
  
      properties: {
        phone: {
          type: "string",
          minLength: 1,
        },
  
        deliveryPointId: {
          type: "integer",
          minimum: 1,
        },
  
        declaredValue: {
          type: "number",
          exclusiveMinimum: 0,
        },
        items: {
          type: "array", minItems: 1, maxItems: 1000,
          items: {
            type: "object", required: ["variantId", "quantity"], additionalProperties: false,
            properties: {
              variantId: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
              quantity: { type: "integer", minimum: 1, maximum: 1000 },
            },
          },
        },
        promoCode: { type: ["string", "null"] },
      },
    },
  
    response: {
      200: {
        type: "object",
  
        properties: {
          success: {
            type: "boolean",
          },
  
          available: {
            type: "boolean",
          },
  
          delivery: {
            anyOf: [
              {
                type: "object",
  
                properties: {
                  deliveryCost: {
                    type: "number",
                  },
  
                  insuranceCost: {
                    type: "number",
                  },
  
                  estimatedDeliveryDays: {
                    type: ["integer", "null"],
                  },
  
                  cutoffAt: {
                    type: ["string", "null"],
                  },
  
                  customerDeliveryPrice: {
                    type: "number",
                  },
                  parcelCalculationVersion: { type: "integer", enum: [3] },
                  declaredValue: { type: "number" },
                  dimensions: {
                    type: "object",
                    required: ["length_mm", "width_mm", "height_mm", "weight_g"],
                    properties: {
                      length_mm: { type: "integer" },
                      width_mm: { type: "integer" },
                      height_mm: { type: "integer" },
                      weight_g: { type: "integer" },
                    },
                  },
                },
              },
  
              {
                type: "null",
              },
            ],
          },
  
          error: {
            type: ["object", "null"],
            additionalProperties: true,
          },
        },
      },
  
      409: dynamicCheckoutErrorSchema,
      502: dynamicCheckoutErrorSchema,
      503: dynamicCheckoutErrorSchema,
      400: {
        ...dynamicCheckoutErrorSchema,
        description: "Invalid checkout request or WEBSITE_PARCEL_MANUAL_ORDER_REQUIRED for baskets above 1350 ml.",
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
