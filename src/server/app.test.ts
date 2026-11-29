/**
 * Phase 1 smoke tests. The contract being protected here is the one the
 * hackathon rules care about most: the app boots and answers with no .env and
 * no keys of any kind.
 */

import { describe, expect, it } from 'vitest';
import { buildApp, capabilitiesFromConfig } from './app.js';
import { loadConfig } from './config.js';
import { Readiness } from './readiness.js';
import { createLogger } from './logger.js';
import { buildDataLayer } from './dataLayer.js';
import { silentLogger } from '../test/helpers.js';

/** Builds an app from a bare environment, the way a fresh clone runs. */
async function appWithEnv(env: NodeJS.ProcessEnv = {}) {
  const { config } = loadConfig(env);
  const readiness = new Readiness();
  readiness.register('server', () => ({ name: 'server', ok: true }));
  return buildApp({
    config,
    logger: createLogger({ ...config, LOG_LEVEL: 'silent' }),
    readiness,
    getCapabilities: () => capabilitiesFromConfig(config),
    clientDir: '/nonexistent-so-static-is-skipped',
  });
}

describe('config', () => {
  it('loads with a completely empty environment', () => {
    const { config } = loadConfig({});
    expect(config.PORT).toBe(3000);
    expect(config.liveDataEnabled).toBe(false);
  });

  it('treats a blank key as absent rather than present-but-empty', () => {
    const { config } = loadConfig({ DATAGOV_API_KEY: '   ' });
    expect(config.DATAGOV_API_KEY).toBeUndefined();
    expect(config.liveDataEnabled).toBe(false);
  });

  it('reports every disabled feature once, so running keyless is explicable', () => {
    const { notices } = loadConfig({});
    expect(notices.map((n) => n.feature)).toEqual(
      expect.arrayContaining(['live-data', 'nlu', 'voice', 'phone-tool']),
    );
  });

  it('fails fast on an invalid value instead of silently defaulting', () => {
    expect(() => loadConfig({ PORT: 'not-a-port' })).toThrow(/Invalid environment/);
  });

  it('does not enable live data in DEMO_MODE even with a key present', () => {
    const { config } = loadConfig({ DATAGOV_API_KEY: 'a'.repeat(20), DEMO_MODE: 'true' });
    expect(config.liveDataEnabled).toBe(false);
  });
});

describe('routes', () => {
  it('serves liveness', async () => {
    const app = await appWithEnv();
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok' });
    await app.close();
  });

  it('serves readiness with the checks that actually ran', async () => {
    const app = await appWithEnv();
    const res = await app.inject({ method: 'GET', url: '/api/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json().checks).toEqual([{ name: 'server', ok: true }]);
    await app.close();
  });

  it('reports 503 when a registered check fails', async () => {
    const { config } = loadConfig({});
    const readiness = new Readiness();
    readiness.register('store', () => ({ name: 'store', ok: false, detail: 'not open' }));
    const app = await buildApp({
      config,
      logger: createLogger({ ...config, LOG_LEVEL: 'silent' }),
      readiness,
      getCapabilities: () => capabilitiesFromConfig(config),
      clientDir: '/nonexistent',
    });
    const res = await app.inject({ method: 'GET', url: '/api/ready' });
    expect(res.statusCode).toBe(503);
    await app.close();
  });

  it('advertises keyless capabilities', async () => {
    const app = await appWithEnv();
    const res = await app.inject({ method: 'GET', url: '/api/capabilities' });
    expect(res.json()).toMatchObject({
      voice: 'browser',
      nlu: 'rules',
      data: 'seed',
      phoneTool: 'open',
    });
    await app.close();
  });

  it('switches advertised capabilities when keys are present', async () => {
    const app = await appWithEnv({
      SARVAM_API_KEY: 's'.repeat(20),
      OPENAI_API_KEY: 'o'.repeat(20),
      DATAGOV_API_KEY: 'd'.repeat(20),
      BOLNET_TOOL_TOKEN: 't'.repeat(20),
    });
    const res = await app.inject({ method: 'GET', url: '/api/capabilities' });
    expect(res.json()).toMatchObject({
      voice: 'sarvam',
      nlu: 'openai',
      data: 'live',
      phoneTool: 'secured',
    });
    await app.close();
  });

  it('404s unknown API paths as JSON', async () => {
    const app = await appWithEnv();
    const res = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: 'not_found' });
    await app.close();
  });
});

describe('the capability badge is a claim about the data', () => {
  /**
   * `data: "live"` was derived from DATAGOV_API_KEY being set, which says a
   * live call is permitted and nothing about whether one has ever worked.
   * Production flew that badge for a day while upstream refused every
   * connection from its host and every answer came from the seed.
   */
  it('reports what the store is serving, not what a key permits', async () => {
    const logger = silentLogger();
    const readiness = new Readiness();
    const { config } = loadConfig({ DATAGOV_API_KEY: 'a-key-long-enough-to-pass' });
    const data = buildDataLayer({
      config, logger, readiness, dbPath: ':memory:', startRefresher: false,
    });

    // A key is configured and no fetch has succeeded, so the seed is what is
    // being served and that is what must be said.
    expect(data.getCapabilities().data).toBe('seed');

    await data.shutdown();
  });
});
