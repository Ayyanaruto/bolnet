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
import fastifyHelmet from '@fastify/helmet';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifyMultipart from '@fastify/multipart';
import type { Logger } from 'pino';
import type { Config } from './config.js';
import type { Readiness } from './readiness.js';
import type { Capabilities } from '../shared/types.js';
import { registerTurnRoutes, type TurnRouteDeps } from './routes/turn.js';
import { registerVoiceRoutes, type VoiceRouteDeps } from './routes/voice.js';
import { registerToolRoutes, type ToolRouteDeps } from './routes/tools.js';
import { registerDataRoutes, type DataRouteDeps } from './routes/data.js';
import { BREAKER_STATE_VALUES, type Metrics } from './metrics.js';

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
  /** Speech endpoints. Absent means /api/stt and /api/tts answer 501. */
  voice?: VoiceRouteDeps;
  /** The phone agent's endpoints. */
  tools?: ToolRouteDeps;
  /** The public data browser. */
  data?: DataRouteDeps;
  /** Absent in tests that do not care about instrumentation. */
  metrics?: Metrics | undefined;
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

  // --- security headers ---
  // The policy is tight but has to leave three things working: microphone
  // capture, the SSE stream, and audio played back from a blob URL. A policy
  // that breaks the mic would disable the entire product.
  await app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // Mantine injects styles at runtime, so inline styles must be allowed.
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        // 'self' covers the EventSource step stream.
        connectSrc: ["'self'"],
        // Synthesised audio arrives as a blob URL.
        mediaSrc: ["'self'", 'blob:', 'data:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
      },
    },
    // Lets the page use the microphone while denying everything else by default.
    crossOriginEmbedderPolicy: false,
  });

  // Audio uploads for /api/stt.
  await app.register(fastifyMultipart);

  // --- rate limiting ---
  // Per IP, applied only to the routes that cost money or upstream quota.
  // Health and readiness stay unlimited so a load balancer is never throttled.
  await app.register(fastifyRateLimit, {
    global: false,
    max: 60,
    timeWindow: '1 minute',
    // A caller who hits the limit still gets a spoken Hindi sentence rather
    // than a bare 429 their phone cannot read out.
    errorResponseBuilder: () => ({
      statusCode: 429,
      error: 'too_many_requests',
      reply: 'बहुत ज़्यादा सवाल आ गए। थोड़ी देर बाद कोशिश कीजिए।',
      status: 'not_understood',
    }),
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

  const metrics = deps.metrics;
  if (metrics !== undefined) {
    app.get('/api/metrics', async (_req, reply) => {
      // Sampled at scrape time so the gauge is never stale.
      metrics.breakerState.set(BREAKER_STATE_VALUES[getCapabilities().breaker]);
      return reply.header('content-type', metrics.contentType).send(await metrics.render());
    });
  }

  if (deps.conversation !== undefined) {
    registerTurnRoutes(app, deps.conversation, metrics);
  }

  if (deps.voice !== undefined) {
    registerVoiceRoutes(app, deps.voice);
  }

  if (deps.tools !== undefined) {
    registerToolRoutes(app, deps.tools);
  }

  if (deps.data !== undefined) {
    registerDataRoutes(app, deps.data);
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
