/**
 * Process bootstrap: load config, build the app, listen, and shut down cleanly.
 *
 * Shutdown matters more than usual here. A turn in flight is someone waiting on
 * the phone for a price, so SIGTERM stops new work, lets running turns finish,
 * then releases the database — rather than dropping the call mid-sentence.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { Readiness } from './readiness.js';
import { buildApp } from './app.js';
import { buildDataLayer } from './dataLayer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** How long in-flight work gets before the process exits regardless. */
const SHUTDOWN_GRACE_MS = 10_000;

async function main(): Promise<void> {
  const { config, notices } = loadConfig();
  const logger = createLogger(config);

  logger.info(
    {
      nodeEnv: config.NODE_ENV,
      port: config.PORT,
      liveData: config.liveDataEnabled,
      demoMode: config.DEMO_MODE,
    },
    'bolnet starting',
  );

  // Each disabled feature is announced exactly once, at boot, so that running
  // without keys is an understood state rather than a mystery.
  for (const notice of notices) {
    logger.info({ feature: notice.feature }, notice.message);
  }

  const readiness = new Readiness();
  readiness.register('server', () => ({ name: 'server', ok: true }));

  // Opens the database, seeds it if empty, builds the dictionary, and starts
  // the refresher when a key is configured.
  const data = buildDataLayer({ config, logger, readiness });

  const app = await buildApp({
    config,
    logger,
    readiness,
    getCapabilities: data.getCapabilities,
    conversation: { engine: data.engine, events: data.events },
    voice: { sarvam: data.sarvam, metrics: data.metrics },
    tools: {
      tool: data.mandiPriceTool,
      token: config.BOLNET_TOOL_TOKEN,
      metrics: data.metrics,
    },
    data: {
      store: data.store,
      dictionary: data.dictionary,
      provenance: {
        builtAt: data.seedResult.builtAt,
        upstreamUpdatedAt: data.seedResult.upstreamUpdatedAt,
        upstreamTotal: data.seedResult.upstreamTotal,
      },
    },
    metrics: data.metrics,
    // In the built image the server sits at dist/server/, the client at
    // dist/client/ — resolve relative to this file rather than the cwd.
    clientDir: path.resolve(__dirname, '../client'),
  });

  const shutdownHooks: Array<() => Promise<void> | void> = [() => data.shutdown()];

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');

    // Hard deadline, so a wedged upstream call cannot hold the container open.
    const killer = setTimeout(() => {
      logger.error('graceful shutdown timed out — exiting');
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    killer.unref();

    try {
      // Stop accepting connections and let in-flight requests drain first,
      // then release resources the requests were using.
      await app.close();
      for (const hook of shutdownHooks.reverse()) await hook();
      logger.info('shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: config.PORT, host: config.HOST });
}

main().catch((err: unknown) => {
  // Config and bind errors land here. Use console because the logger may be
  // exactly what failed to build.
  console.error('bolnet failed to start:', err instanceof Error ? err.message : err);
  process.exit(1);
});
