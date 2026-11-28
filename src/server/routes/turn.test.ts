/**
 * HTTP-level tests for the conversation endpoints, including the Phase 2 check
 * the brief asks for: curl /api/turn with the scripted Hindi question and get
 * a real record back.
 */

import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { Readiness } from '../readiness.js';
import { buildDataLayer } from '../dataLayer.js';
import { silentLogger } from '../../test/helpers.js';

/** The whole stack over an in-memory database, with no env and no refresher. */
async function appWithStack() {
  const logger = silentLogger();
  const { config } = loadConfig({});
  const readiness = new Readiness();
  const data = buildDataLayer({
    config,
    logger,
    readiness,
    dbPath: ':memory:',
    startRefresher: false,
  });

  const app = await buildApp({
    config,
    logger,
    readiness,
    getCapabilities: data.getCapabilities,
    conversation: { engine: data.engine, events: data.events },
    voice: { sarvam: data.sarvam, metrics: data.metrics },
    metrics: data.metrics,
    clientDir: '/nonexistent',
  });

  return { app, data };
}

describe('POST /api/turn', () => {
  it('answers the scripted question with a real record', async () => {
    const { app, data } = await appWithStack();

    const res = await app.inject({
      method: 'POST',
      url: '/api/turn',
      payload: { sessionId: 'http-1', text: 'लासलगाँव में प्याज़ का भाव' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();

    expect(body.status).toBe('ok');
    expect(body.reply).toContain('रुपये क्विंटल');
    // A real record from the committed seed, not a fixture.
    expect(body.record.commodity).toBe('Onion');
    expect(body.record.market).toContain('Lasalgaon');
    expect(body.record.unit).toBe('INR/quintal');
    expect(body.record.sourceName).toContain('data.gov.in');
    expect(body.record.arrivalDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Prices are real numbers above the plausibility floor.
    expect(body.record.modalPrice).toBeGreaterThan(50);
    expect(body.freshness).toBe('seed');

    await app.close();
    await data.shutdown();
  });

  it('keeps conversation state across requests in one session', async () => {
    const { app, data } = await appWithStack();

    await app.inject({
      method: 'POST',
      url: '/api/turn',
      payload: { sessionId: 'http-2', text: 'प्याज़ का भाव' },
    });

    // A bare mandi now completes the question, because the crop is remembered.
    const res = await app.inject({
      method: 'POST',
      url: '/api/turn',
      payload: { sessionId: 'http-2', text: 'लासलगाँव' },
    });

    expect(res.json().record?.commodity).toBe('Onion');

    await app.close();
    await data.shutdown();
  });

  it('accepts a keypad press', async () => {
    const { app, data } = await appWithStack();
    const res = await app.inject({
      method: 'POST',
      url: '/api/turn',
      payload: { sessionId: 'http-3', keypad: '1' },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
    await data.shutdown();
  });

  it('rejects a request with neither text nor keypad', async () => {
    const { app, data } = await appWithStack();
    const res = await app.inject({
      method: 'POST',
      url: '/api/turn',
      payload: { sessionId: 'http-4' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_request');
    await app.close();
    await data.shutdown();
  });

  it('rejects a missing session id', async () => {
    const { app, data } = await appWithStack();
    const res = await app.inject({
      method: 'POST',
      url: '/api/turn',
      payload: { text: 'प्याज़' },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
    await data.shutdown();
  });

  it('rejects an over-long utterance rather than feeding it to the parser', async () => {
    const { app, data } = await appWithStack();
    const res = await app.inject({
      method: 'POST',
      url: '/api/turn',
      payload: { sessionId: 'http-5', text: 'अ'.repeat(5_000) },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
    await data.shutdown();
  });

  it('rejects a multi-character keypad value', async () => {
    const { app, data } = await appWithStack();
    const res = await app.inject({
      method: 'POST',
      url: '/api/turn',
      payload: { sessionId: 'http-6', keypad: '12' },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
    await data.shutdown();
  });
});

describe('readiness with the full stack', () => {
  it('reports every subsystem it actually checked', async () => {
    const { app, data } = await appWithStack();
    const res = await app.inject({ method: 'GET', url: '/api/ready' });

    expect(res.statusCode).toBe(200);
    const names = res.json().checks.map((c: { name: string }) => c.name);
    expect(names).toEqual(
      expect.arrayContaining(['store', 'prices-available', 'commodities', 'market-index']),
    );

    await app.close();
    await data.shutdown();
  });
});

describe('GET /api/events', () => {
  it('rejects a request with no session id', async () => {
    const { app, data } = await appWithStack();
    const res = await app.inject({ method: 'GET', url: '/api/events' });
    expect(res.statusCode).toBe(400);
    await app.close();
    await data.shutdown();
  });

  it('records the turn steps for a session', async () => {
    // The SSE stream itself is long-lived and awkward to inject; the hub's
    // buffer is what the stream replays, so that is what is asserted.
    const { app, data } = await appWithStack();

    await app.inject({
      method: 'POST',
      url: '/api/turn',
      payload: { sessionId: 'sse-1', text: 'लासलगाँव में प्याज़ का भाव' },
    });

    const steps = data.events.history('sse-1');
    expect(steps.map((s) => s.stage)).toEqual([
      'heard',
      'understood',
      'fetching',
      'fetched',
      'answered',
    ]);

    await app.close();
    await data.shutdown();
  });
});

describe('speech endpoints without a key', () => {
  it('answers 501 {"error":"key not set"} rather than pretending', async () => {
    // The hackathon rule: a missing key disables a feature, never crashes and
    // never silently degrades into something that looks like it worked.
    const { app, data } = await appWithStack();

    const tts = await app.inject({
      method: 'POST',
      url: '/api/tts',
      payload: { text: 'नमस्ते' },
    });
    expect(tts.statusCode).toBe(501);
    expect(tts.json()).toEqual({ error: 'key not set' });

    await app.close();
    await data.shutdown();
  });
});

describe('metrics', () => {
  it('records a turn against its status and data source', async () => {
    const { app, data } = await appWithStack();

    await app.inject({
      method: 'POST',
      url: '/api/turn',
      payload: { sessionId: 'metric-1', text: 'लासलगाँव में प्याज़ का भाव' },
    });

    const res = await app.inject({ method: 'GET', url: '/api/metrics' });
    expect(res.statusCode).toBe(200);

    const body = res.body;
    expect(body).toContain('bolnet_turns_total');
    // The label carries which tier answered, which is the question worth
    // asking of a running instance.
    expect(body).toMatch(/bolnet_data_source_total\{source="seed"\}\s+1/);
    expect(body).toContain('bolnet_stage_duration_seconds');
    expect(body).toContain('bolnet_stored_records');

    await app.close();
    await data.shutdown();
  });
});

describe('security headers', () => {
  it('sets a policy that still leaves the mic and the step stream working', async () => {
    const { app, data } = await appWithStack();
    const res = await app.inject({ method: 'GET', url: '/api/health' });

    const csp = res.headers['content-security-policy'];
    expect(csp).toBeDefined();
    expect(String(csp)).toContain("default-src 'self'");
    // EventSource needs connect-src, and synthesised audio arrives as a blob.
    expect(String(csp)).toContain("connect-src 'self'");
    expect(String(csp)).toContain('blob:');
    expect(res.headers['x-content-type-options']).toBe('nosniff');

    await app.close();
    await data.shutdown();
  });
});
