/**
 * A window onto what the service can actually answer.
 *
 * Added after a real call went badly: the caller kept naming crop and mandi
 * pairs that have no price today, and neither they nor we could see what *was*
 * available. The data is public, the store already holds it, and being able to
 * look is the difference between "the thing is broken" and "that mandi does
 * not trade onions".
 *
 * It is also the honest answer to "is this live?" — every row carries the
 * market's own date and where it came from.
 */

import type { FastifyInstance, RawServerDefault } from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { PriceStore } from '../sources/store.js';
import type { CommodityDictionary } from '../nlu/commodities.js';

type BolnetApp = FastifyInstance<
  RawServerDefault,
  IncomingMessage,
  ServerResponse<IncomingMessage>,
  Logger
>;

const BrowseQuery = z.object({
  /** Free text matched against market, district, state or commodity. */
  q: z.string().max(100).optional(),
  state: z.string().max(60).optional(),
  commodity: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

export interface DataRouteDeps {
  store: PriceStore;
  dictionary: CommodityDictionary;
}

export function registerDataRoutes(app: BolnetApp, deps: DataRouteDeps): void {
  /** Everything the store holds, filterable. */
  app.get('/api/data', async (request, reply) => {
    const parsed = BrowseQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });

    const { q, state, commodity, limit, offset } = parsed.data;
    const page = deps.store.browse({
      ...(q === undefined ? {} : { q }),
      ...(state === undefined ? {} : { state }),
      ...(commodity === undefined ? {} : { commodity }),
      limit,
      offset,
    });

    return reply.send({
      ...page,
      // So a reader can tell at a glance how current this is.
      stats: deps.store.stats(),
    });
  });

  /** The crops one mandi carries — what the phone answers for "क्या क्या है?". */
  app.get('/api/data/market/:market', async (request, reply) => {
    const market = (request.params as { market?: string }).market ?? '';
    if (market === '') return reply.code(400).send({ error: 'invalid_request' });

    const crops = deps.store.commoditiesAtMarket(market, 100);
    return reply.send({
      market,
      crops: crops.map((c) => ({
        ...c,
        // The Hindi name the caller would hear, where we have one.
        hindi: deps.dictionary.hindiLabel(c.commodity),
      })),
    });
  });

  /** A summary: states, markets, crops, dates. */
  app.get('/api/data/summary', async (_request, reply) => {
    return reply.send(deps.store.summary());
  });
}
