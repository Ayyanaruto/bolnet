/**
 * The endpoints the Sarvam phone agent calls.
 *
 * Auth is a bearer token compared in constant time. When BOLNET_TOOL_TOKEN is
 * unset these stay open for local testing and a warning is logged at boot —
 * the hackathon requires the app to run with no secrets at all, and refusing
 * to start without a token would break that.
 */

import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, RawServerDefault } from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import { z } from 'zod';
import {
  CropsAtMandiRequest,
  MandiPriceRequest,
  MarketsForCropRequest,
  type MandiPriceTool,
} from '../tools/mandiPrice.js';
import type { Metrics } from '../metrics.js';

type BolnetApp = FastifyInstance<
  RawServerDefault,
  IncomingMessage,
  ServerResponse<IncomingMessage>,
  Logger
>;

/**
 * The on_end hook's body.
 *
 * Deliberately narrow: call length and outcome only. The caller's number is
 * never accepted, let alone stored — a mandi price service has no business
 * holding a phone number, and the surest way not to leak one is not to have it.
 */
const CallEndBody = z.object({
  durationSeconds: z.coerce.number().min(0).max(7_200).optional(),
  outcome: z.string().max(64).optional(),
  turns: z.coerce.number().int().min(0).max(500).optional(),
});

export interface ToolRouteDeps {
  tool: MandiPriceTool;
  /** Absent means the endpoints are open; present means a bearer is required. */
  token?: string | undefined;
  metrics?: Metrics | undefined;
}

/**
 * Compares two secrets without leaking their contents through timing.
 *
 * Lengths are compared first via a hash-free guard: `timingSafeEqual` throws
 * on a length mismatch, and that throw would itself be a timing signal, so
 * both values are padded to a fixed width first.
 */
function tokensMatch(provided: string, expected: string): boolean {
  const width = Math.max(provided.length, expected.length, 32);
  const a = Buffer.alloc(width);
  const b = Buffer.alloc(width);
  a.write(provided);
  b.write(expected);
  // Still compare the real lengths, so padding cannot make them equal.
  return timingSafeEqual(a, b) && provided.length === expected.length;
}

function isAuthorised(request: FastifyRequest, token: string | undefined): boolean {
  if (token === undefined) return true; // open mode, warned about at boot

  const header = request.headers.authorization;
  if (typeof header !== 'string') return false;

  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (match === null) return false;

  return tokensMatch(match[1] as string, token);
}

export function registerToolRoutes(app: BolnetApp, deps: ToolRouteDeps): void {
  /** The price lookup the agent calls mid-conversation. */
  app.post(
    '/api/tools/mandi-price',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (request, reply) => {
      if (!isAuthorised(request, deps.token)) {
        // No detail: an unauthenticated caller learns nothing about why.
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const parsed = MandiPriceRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'invalid_request',
          detail: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        });
      }

      const startedAt = Date.now();
      try {
        const result = deps.metrics
          ? await deps.metrics.time('phone-tool', () => deps.tool.handle(parsed.data))
          : await deps.tool.handle(parsed.data);

        deps.metrics?.turns.inc({
          status: result.status,
          freshness: result.freshness ?? 'none',
        });

        request.log.info(
          { status: result.status, durationMs: Date.now() - startedAt },
          'mandi-price tool call',
        );
        return reply.send(result);
      } catch (err) {
        // The agent has its own failure line, so a 500 here is survivable —
        // but it must never hang, because a silent line is worse than a
        // spoken apology.
        request.log.error(
          { err: err instanceof Error ? err.message : err },
          'mandi-price tool failed',
        );
        return reply.code(500).send({ error: 'lookup_failed' });
      }
    },
  );

  /**
   * What a mandi currently carries.
   *
   * Separate from the price lookup because the agent decides which question
   * the caller asked, and conflating them would have it guess.
   */
  app.post(
    '/api/tools/crops-at-mandi',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (request, reply) => {
      if (!isAuthorised(request, deps.token)) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const parsed = CropsAtMandiRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request' });
      }

      try {
        const result = await deps.tool.cropsAtMandi(parsed.data);
        request.log.info({ status: result.status }, 'crops-at-mandi tool call');
        return reply.send(result);
      } catch (err) {
        request.log.error(
          { err: err instanceof Error ? err.message : err },
          'crops-at-mandi tool failed',
        );
        return reply.code(500).send({ error: 'lookup_failed' });
      }
    },
  );

  /**
   * Where a crop is being sold.
   *
   * The counterpart to crops-at-mandi: that one starts from a mandi, this one
   * starts from the crop. A caller who cannot name a mandi — which is most of
   * them — has no way in without it.
   */
  app.post(
    '/api/tools/markets-for-crop',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (request, reply) => {
      if (!isAuthorised(request, deps.token)) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const parsed = MarketsForCropRequest.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request' });
      }

      try {
        const result = await deps.tool.marketsForCrop(parsed.data);
        request.log.info({ status: result.status }, 'markets-for-crop tool call');
        return reply.send(result);
      } catch (err) {
        request.log.error(
          { err: err instanceof Error ? err.message : err },
          'markets-for-crop tool failed',
        );
        return reply.code(500).send({ error: 'lookup_failed' });
      }
    },
  );

  /** Optional on_end hook: anonymised call statistics. */
  app.post(
    '/api/tools/call-end',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (request, reply) => {
      if (!isAuthorised(request, deps.token)) {
        return reply.code(401).send({ error: 'unauthorized' });
      }

      const parsed = CallEndBody.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request' });
      }

      // Logged as aggregate facts about a call, with nothing identifying who
      // made it. Any unexpected field in the body is dropped by the schema.
      request.log.info(
        {
          durationSeconds: parsed.data.durationSeconds,
          outcome: parsed.data.outcome,
          turns: parsed.data.turns,
        },
        'call ended',
      );

      return reply.send({ ok: true });
    },
  );
}
