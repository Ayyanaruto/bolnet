/**
 * The conversation endpoints: POST /api/turn and GET /api/events.
 *
 * Both bodies are validated with zod, because this is a public endpoint and a
 * malformed request should produce a 400 rather than an exception inside the
 * engine.
 */

import type { FastifyInstance, RawServerDefault } from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { TurnEngine } from '../engine/turnEngine.js';
import type { EventHub } from '../events.js';
import type { Metrics } from '../metrics.js';

/**
 * The app is built with a pino `loggerInstance`, which parameterises the
 * Fastify instance with pino's own `Logger` rather than `FastifyBaseLogger`.
 * The bare `FastifyInstance` default is not assignable from it, so the logger
 * type is named explicitly here.
 */
type BolnetApp = FastifyInstance<
  RawServerDefault,
  IncomingMessage,
  ServerResponse<IncomingMessage>,
  Logger
>;

const TurnBody = z
  .object({
    sessionId: z.string().min(1).max(64),
    // Generous but bounded: real utterances are short, and the cap keeps a
    // hostile client from pushing a megabyte through the parser.
    text: z.string().max(500).optional(),
    keypad: z
      .string()
      .regex(/^[0-9*#]$/, 'keypad must be a single digit, * or #')
      .optional(),
  })
  .refine((body) => body.text !== undefined || body.keypad !== undefined, {
    message: 'provide text or keypad',
  });

const EventsQuery = z.object({
  sessionId: z.string().min(1).max(64),
});

export interface TurnRouteDeps {
  engine: TurnEngine;
  events: EventHub;
}

export function registerTurnRoutes(
  app: BolnetApp,
  deps: TurnRouteDeps,
  metrics?: Metrics,
): void {
  app.post('/api/turn', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
    const parsed = TurnBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'invalid_request',
        detail: parsed.error.issues.map((i) => i.message).join('; '),
      });
    }

    const { sessionId, text, keypad } = parsed.data;
    const startedAt = Date.now();

    const input = {
      sessionId,
      ...(text === undefined ? {} : { text }),
      ...(keypad === undefined ? {} : { keypad }),
    };
    const result =
      metrics === undefined
        ? await deps.engine.handle(input)
        : await metrics.time('turn', () => deps.engine.handle(input));

    metrics?.turns.inc({ status: result.status, freshness: result.freshness ?? 'none' });
    if (result.freshness !== undefined && result.freshness !== null) {
      metrics?.dataSource.inc({ source: result.freshness });
    }

    request.log.info(
      {
        sessionId,
        status: result.status,
        freshness: result.freshness,
        durationMs: Date.now() - startedAt,
      },
      'turn completed',
    );

    return reply.send(result);
  });

  /**
   * The step log.
   *
   * Headers disable proxy buffering explicitly: without `X-Accel-Buffering`,
   * a reverse proxy will hold the stream and the panel updates in one burst at
   * the end, which defeats the point of showing progress.
   */
  app.get('/api/events', async (request, reply) => {
    const parsed = EventsQuery.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }

    const { sessionId } = parsed.data;

    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    const send = (event: string, data: unknown): void => {
      if (reply.raw.writableEnded) return;
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    send('ready', { sessionId });

    const unsubscribe = deps.events.subscribe(sessionId, (step) => send('step', step));

    // A comment line every 25s keeps intermediaries from closing an idle
    // stream; it is ignored by EventSource.
    const heartbeat = setInterval(() => {
      if (!reply.raw.writableEnded) reply.raw.write(': ping\n\n');
    }, 25_000);
    heartbeat.unref();

    const cleanup = (): void => {
      clearInterval(heartbeat);
      unsubscribe();
    };

    request.raw.on('close', cleanup);
    request.raw.on('error', cleanup);

    // Returning the raw reply tells Fastify this response is handled manually.
    return reply;
  });
}
