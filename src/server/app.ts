/**
 * Fastify app construction.
 *
 * Kept separate from the process bootstrap in index.ts so tests can build an
 * app, inject it, and call routes without binding a port or starting timers.
 */

import path from 'node:path';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Logger } from 'pino';
import type { Config } from './config.js';
import type { Readiness } from './readiness.js';
import type { Capabilities } from '../shared/types.js';
import { registerTurnRoutes, type TurnRouteDeps } from './routes/turn.js';

export interface AppDeps {
  config: Config;
  logger: Logger;
  readiness: Readiness;
  /**
   * Provided by the caller because what the app can do depends on subsystems
   * (the breaker, the last refresh) that do not exist yet in early phases.
   */
  getCapabilities: () => Capabilities;
  /** Absolute path to the built client. Static serving is skipped if absent. */
  clientDir?: string;
  /**
   * The conversation routes. Optional so Phase 1's health-only app, and tests
   * that only exercise readiness, can be built without the whole engine.
   */
  conversation?: TurnRouteDeps;
}

/** Capabilities derivable from config alone — the baseline before data exists. */
export function capabilitiesFromConfig(config: Config): Capabilities {
  return {
    voice: config.SARVAM_API_KEY ? 'sarvam' : 'browser',
    nlu: config.OPENAI_API_KEY ? 'openai' : 'rules',
    data: config.liveDataEnabled ? 'live' : 'seed',
    breaker: 'closed',
    lastRefreshAt: null,
    phoneTool: config.BOLNET_TOOL_TOKEN ? 'secured' : 'open',
  };
}

// The return type is inferred rather than annotated as `FastifyInstance`: a
// custom `loggerInstance` parameterises the instance with pino's own Logger,
// which the bare default type does not accept.
export async function buildApp(deps: AppDeps) {
  const { logger, readiness, getCapabilities } = deps;

  const app = Fastify({
    loggerInstance: logger,
    // A request id on every line is what makes a production log searchable.
    // Honour an upstream id when one is supplied so a request can be followed
    // across Caddy and the app.
    genReqId: (req) => (req.headers['x-request-id'] as string | undefined) ?? randomUUID(),
    trustProxy: true,
    bodyLimit: 64 * 1024,
  });

  // Attach sessionId to every log line for a request that carries one, so a
  // whole conversation can be reconstructed from logs.
  app.addHook('onRequest', async (req) => {
    const sessionId =
      (req.headers['x-session-id'] as string | undefined) ??
      (typeof req.query === 'object' && req.query !== null
        ? (req.query as Record<string, unknown>).sessionId
        : undefined);
    if (typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 64) {
      req.log = req.log.child({ sessionId });
    }
  });

  /** Liveness: the event loop is turning. Deliberately does no work. */
  app.get('/api/health', async () => ({ status: 'ok', uptime: process.uptime() }));

  /** Readiness: this instance can actually answer a caller. */
  app.get('/api/ready', async (_req, reply) => {
    const { ready, checks } = await readiness.evaluate();
    return reply.code(ready ? 200 : 503).send({ status: ready ? 'ready' : 'not-ready', checks });
  });

  app.get('/api/capabilities', async () => getCapabilities());

  if (deps.conversation !== undefined) {
    registerTurnRoutes(app, deps.conversation);
  }

  // --- static client ---
  const clientDir = deps.clientDir ?? path.resolve(process.cwd(), 'dist/client');
  if (existsSync(clientDir)) {
    await app.register(fastifyStatic, { root: clientDir, index: ['index.html'] });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api')) {
        return reply.code(404).send({ error: 'not_found' });
      }
      // Single-page app: unknown non-API paths render the client.
      return reply.sendFile('index.html');
    });
  } else {
    // Normal in `npm run dev`, where Vite serves the client and proxies /api.
    logger.info({ clientDir }, 'no built client found — serving API only');
    app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not_found' }));
  }

  return app;
}
