import {
  createOzonShopsSession,
  getPackagingPage,
  loadOzonSessionSkuMappings,
  preparePackagingOrders,
  prepareStickingLabels,
  prepareStickingPlan,
} from "./ozonService.js";

import {
  beginOzonSessionWrite,
  saveOzonSession,
  getOzonSession,
} from "./ozonSessions.js";

import {
  createOzonSessionSchema,
  getOzonSessionSchema,
  getPackagingSchema,
  getPrintStickingLabelsSchema,
  getStickingSchema,
} from "./ozonSchemas.js";


export default async function ozonRoutes(fastify) {

  fastify.post("/session", {
    schema: createOzonSessionSchema,
  }, async (request, reply) => {
    try {
      const write = await beginOzonSessionWrite();
      const session = await createOzonShopsSession();
      if (!session.shops.some(({ orders }) => orders.length > 0)) {
        return reply.code(409).send({ error: "No Ozon postings available for a new production session" });
      }
      const productsBySku = await loadOzonSessionSkuMappings(session);
      const savedSession = await saveOzonSession(write, session, productsBySku);

      if (!savedSession) {
        return reply.code(409).send({ error: "Ozon session changed or the production date rolled over" });
      }

      return reply.code(201).send(savedSession);

    } catch (error) {
      request.log.error(error);

      return reply.code(500).send({
        error: error.message,
      });
    }
  });


  fastify.get("/session", {
    schema: getOzonSessionSchema,
  }, async (request, reply) => {
    try {
      const session = await getOzonSession();

      return session;

    } catch (error) {
      request.log.error(error);

      return reply.code(500).send({
        error: error.message,
      });
    }
  });


  fastify.get("/print-sticking-labels", {
    schema: getPrintStickingLabelsSchema,
  }, async (request, reply) => {
    try {
      const session = await getOzonSession();

      return await prepareStickingLabels(session);

    } catch (error) {
      request.log.error(error);

      return reply.code(500).send({
        error: error.message,
      });
    }
  });


  fastify.get("/sticking", {
    schema: getStickingSchema,
  }, async (request, reply) => {
    try {
      const session = await getOzonSession();

      return await prepareStickingPlan(session);

    } catch (error) {
      request.log.error(error);

      return reply.code(500).send({
        error: error.message,
      });
    }
  });


  fastify.get("/packaging", {
    schema: getPackagingSchema,
  }, async (request, reply) => {
    try {
      const rawOrders = await getOzonSession();

      const preparedOrders = await preparePackagingOrders(rawOrders, { sortForPackaging: true });

      const {
        startNum,
        startIndex,
        limit,
      } = request.query;

      const page = getPackagingPage(preparedOrders, {
        startNum,
        startIndex,
        limit,
      });

      if (!page) {
        return reply.code(404).send({
          error: "Order not found",
        });
      }

      return page;

    } catch (error) {
      request.log.error(error);

      return reply.code(500).send({
        error: error.message,
      });
    }
  });

}
