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
  /** What the committed seed recorded about the source it was built from. */
  provenance?: {
    builtAt?: string | undefined;
    upstreamUpdatedAt?: string | null | undefined;
    upstreamTotal?: number | null | undefined;
  };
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

  /**
   * A summary: states, markets, crops, dates, and where it all came from.
   *
   * The provenance block is here for the question anyone checking this
   * service eventually asks — "is this the latest the government has?" —
   * which cannot be answered by our own numbers alone. It carries
   * data.gov.in's own last-refreshed timestamp and its own row count as of
   * the build, so the answer is the source's word rather than ours.
   */
  app.get('/api/data/summary', async (_request, reply) => {
    const { byState, ...headline } = deps.store.summary();
    const p = deps.provenance;

    // Field order is deliberate. This endpoint is read by a person, often on a
    // screen someone else is watching, and a browser renders JSON in the order
    // it is written. The counts and the provenance come first; the per-state
    // breakdown is long and goes last, where it cannot bury them.
    return reply.send({
      ...headline,
      source: {
        name: 'data.gov.in (Agmarknet)',
        resource: '9ef84268-d588-465a-a308-a864a43d0070',
        /** When the official resource was last refreshed, by its own report. */
        upstreamUpdatedAt: p?.upstreamUpdatedAt ?? null,
        /** Rows it held then; ours is lower by whatever the price gate drops. */
        upstreamTotal: p?.upstreamTotal ?? null,
        snapshotTakenAt: p?.builtAt ?? null,
        note:
          'Agmarknet publishes one snapshot a day and the data.gov.in mirror ' +
          'trails its website. Every price here states the market date it ' +
          'belongs to, and nothing is relabelled as today.',
      },
      byState,
    });
  });
}
