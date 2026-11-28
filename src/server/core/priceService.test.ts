/**
 * The request path is where a wrong decision becomes a wrong price spoken to a
 * farmer, so these tests pin the tier order and every fallback.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { PriceService } from './priceService.js';
import { PriceStore } from '../sources/store.js';
import type { PriceQuery, PriceRecord, PriceSource } from '../../shared/types.js';
import { fakeClock, makeRecord, silentLogger } from '../../test/helpers.js';

/** A live source whose behaviour each test dictates, counting its calls. */
class FakeLive implements PriceSource {
  readonly name = 'fake-live';
  calls: PriceQuery[] = [];

  constructor(
    private behaviour:
      | { kind: 'records'; records: PriceRecord[] }
      | { kind: 'empty' }
      | { kind: 'throws'; error: Error }
      | { kind: 'slow'; delayMs: number; records: PriceRecord[] },
  ) {}

  setBehaviour(next: FakeLive['behaviour']): void {
    this.behaviour = next;
  }

  async getPrices(q: PriceQuery): Promise<PriceRecord[]> {
    this.calls.push(q);
    switch (this.behaviour.kind) {
      case 'records':
        return this.behaviour.records;
      case 'empty':
        return [];
      case 'throws':
        throw this.behaviour.error;
      case 'slow': {
        const { delayMs, records } = this.behaviour;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return records;
      }
    }
  }
}

const ONION: PriceQuery = { commodity: 'Onion', market: 'Lasalgaon' };

describe('PriceService tier order', () => {
  let store: PriceStore;
  beforeEach(() => {
    store = new PriceStore({ path: ':memory:', logger: silentLogger() });
  });

  it('1. serves the hot cache without touching the store or upstream', async () => {
    const live = new FakeLive({ kind: 'records', records: [makeRecord()] });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
    });

    const first = await service.resolve(ONION);
    expect(first.path).toBe('live');

    const second = await service.resolve(ONION);
    expect(second.path).toBe('hot-cache');
    // Still one upstream call for two resolutions.
    expect(live.calls).toHaveLength(1);
  });

  it('2. serves the store when its rows were fetched inside the refresh interval', async () => {
    const clock = fakeClock();
    store.upsertMany([
      makeRecord({ fetchedAt: new Date(clock.now() - 10 * 60_000).toISOString() }),
    ]);

    const live = new FakeLive({ kind: 'records', records: [makeRecord({ modalPrice: 9999 })] });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
      now: clock.now,
    });

    const result = await service.resolve(ONION);
    expect(result.path).toBe('store-fresh');
    // Served from disk, so `cache` — the row's live origin does not make this
    // delivery live.
    expect(result.freshness).toBe('cache');
    expect(live.calls).toHaveLength(0);
  });

  it('3. calls upstream when the store is stale, and writes the result back', async () => {
    const clock = fakeClock();
    store.upsertMany([
      makeRecord({
        modalPrice: 1700,
        // Older than the refresh interval, so it no longer counts as fresh.
        fetchedAt: new Date(clock.now() - 120 * 60_000).toISOString(),
      }),
    ]);

    const fresh = makeRecord({ modalPrice: 1850, arrivalDate: '2026-11-28' });
    const live = new FakeLive({ kind: 'records', records: [fresh] });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
      now: clock.now,
    });

    const result = await service.resolve(ONION);
    expect(result.path).toBe('live');
    expect(result.freshness).toBe('live');
    expect(result.records[0]?.modalPrice).toBe(1850);

    // Persisted, so the next restart can still answer.
    expect(store.findLatest(ONION)?.modalPrice).toBe(1850);
  });

  it('4. falls back to the store when upstream fails', async () => {
    store.upsertMany([
      makeRecord({ modalPrice: 1700, arrivalDate: '2026-11-27', fetchedAt: '2020-01-01T00:00:00.000Z' }),
    ]);

    const live = new FakeLive({ kind: 'throws', error: new Error('upstream down') });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
    });

    const result = await service.resolve(ONION);
    expect(result.path).toBe('store-fallback');
    expect(result.freshness).toBe('cache');
    expect(result.records[0]?.modalPrice).toBe(1700);
    // The caller still learns the market's own date, which is the honest part.
    expect(result.records[0]?.arrivalDate).toBe('2026-11-27');
    expect(result.upstreamError).toMatch(/upstream down/);
  });

  it('falls back to the store when a breaker refusal arrives', async () => {
    store.upsertMany([makeRecord({ fetchedAt: '2020-01-01T00:00:00.000Z' })]);
    const live = new FakeLive({
      kind: 'throws',
      error: new Error('circuit breaker is open'),
    });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
    });

    const result = await service.resolve(ONION);
    expect(result.path).toBe('store-fallback');
    expect(result.records).toHaveLength(1);
  });
});

describe('PriceService honesty about where a number came from', () => {
  let store: PriceStore;
  beforeEach(() => {
    store = new PriceStore({ path: ':memory:', logger: silentLogger() });
  });

  it('reports a row fetched live hours ago as cache, never still as live', async () => {
    // The badge must not say "Live" over a two-hour-old number. The store
    // remembers the row's origin; what the caller is told is how it arrived.
    store.upsertMany([makeRecord({ source: 'live', fetchedAt: '2020-01-01T00:00:00.000Z' })]);
    const service = new PriceService({ store, logger: silentLogger(), refreshIntervalMin: 60 });

    const result = await service.resolve(ONION);
    expect(result.freshness).toBe('cache');
    // The record handed out agrees with the badge, so the UI cannot contradict itself.
    expect(result.records[0]?.source).toBe('cache');
    // The store still knows where it originally came from.
    expect(store.findLatest(ONION)?.source).toBe('live');
  });

  it('reports a seeded row as seed, not as cache', async () => {
    store.upsertMany([makeRecord({ source: 'seed', fetchedAt: '2020-01-01T00:00:00.000Z' })]);
    const service = new PriceService({ store, logger: silentLogger(), refreshIntervalMin: 60 });

    const result = await service.resolve(ONION);
    expect(result.freshness).toBe('seed');
  });

  it('prefers a live call over a seeded row when a key is configured', async () => {
    // A committed file is never "fresh enough" to skip a call we could make.
    const clock = fakeClock();
    store.upsertMany([makeRecord({ source: 'seed', fetchedAt: new Date(clock.now()).toISOString() })]);

    const live = new FakeLive({ kind: 'records', records: [makeRecord({ modalPrice: 1850 })] });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
      now: clock.now,
    });

    const result = await service.resolve(ONION);
    expect(result.path).toBe('live');
    expect(live.calls).toHaveLength(1);
  });

  it('serves a seeded row directly when no live source exists', async () => {
    const clock = fakeClock();
    store.upsertMany([makeRecord({ source: 'seed', fetchedAt: new Date(clock.now()).toISOString() })]);
    const service = new PriceService({
      store,
      logger: silentLogger(),
      refreshIntervalMin: 60,
      now: clock.now,
    });

    const result = await service.resolve(ONION);
    expect(result.path).toBe('store-fresh');
    expect(result.freshness).toBe('seed');
    expect(service.liveEnabled).toBe(false);
  });
});

describe('PriceService when upstream has nothing', () => {
  let store: PriceStore;
  beforeEach(() => {
    store = new PriceStore({ path: ':memory:', logger: silentLogger() });
  });

  it('treats an empty live result as "did not report today", not a failure', async () => {
    // Upstream holds only today, so a silent mandi returns zero rows. The
    // store's older record is still the right answer to speak.
    store.upsertMany([
      makeRecord({ arrivalDate: '2026-11-21', modalPrice: 1600, fetchedAt: '2020-01-01T00:00:00.000Z' }),
    ]);

    const live = new FakeLive({ kind: 'empty' });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
    });

    const result = await service.resolve(ONION);
    expect(result.path).toBe('store-fallback');
    expect(result.records[0]?.arrivalDate).toBe('2026-11-21');
    // Not an upstream error — upstream answered correctly with nothing.
    expect(result.upstreamError).toBeUndefined();
  });

  it('returns an empty result when nothing anywhere has the answer', async () => {
    const live = new FakeLive({ kind: 'empty' });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
    });

    const result = await service.resolve(ONION);
    expect(result.path).toBe('empty');
    expect(result.records).toEqual([]);
    expect(result.freshness).toBeNull();
  });

  it('does not cache an empty result, so a refresh can fix it immediately', async () => {
    const live = new FakeLive({ kind: 'empty' });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
    });

    await service.resolve(ONION);
    live.setBehaviour({ kind: 'records', records: [makeRecord()] });

    const second = await service.resolve(ONION);
    expect(second.path).toBe('live');
    expect(second.records).toHaveLength(1);
  });
});

describe('PriceService latency budget', () => {
  let store: PriceStore;
  beforeEach(() => {
    store = new PriceStore({ path: ':memory:', logger: silentLogger() });
  });

  it('skips the live call when too little of the budget remains', async () => {
    // The phone tool must answer within 3s; starting an 8s upstream call with
    // 200ms left would guarantee the caller hears the failure line.
    store.upsertMany([makeRecord({ fetchedAt: '2020-01-01T00:00:00.000Z' })]);
    const live = new FakeLive({ kind: 'records', records: [makeRecord()] });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
      minLiveBudgetMs: 1_500,
    });

    const result = await service.resolve(ONION, { budgetMs: 200 });
    expect(result.path).toBe('live-skipped-budget');
    expect(live.calls).toHaveLength(0);
    expect(result.records).toHaveLength(1);
  });

  it('still calls live when the budget is generous', async () => {
    const live = new FakeLive({ kind: 'records', records: [makeRecord()] });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
    });

    const result = await service.resolve(ONION, { budgetMs: 3_000 });
    expect(result.path).toBe('live');
  });

  /**
   * The defect this pins cost a real caller two silences, of 9s and 16.9s,
   * on the first question of the call. The budget gated whether a live call
   * was *started* and then awaited it without limit — and the upstream client
   * retries three times with its own 8s timeout, so a 3s "budget" could take
   * 25s. The Sarvam agent gives up at 8s and says nothing at all.
   */
  it('stops waiting on a slow live call once the budget runs out', async () => {
    store.upsertMany([makeRecord({ modalPrice: 2_800, fetchedAt: '2020-01-01T00:00:00.000Z' })]);
    const live = new FakeLive({ kind: 'slow', delayMs: 5_000, records: [makeRecord()] });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
      minLiveBudgetMs: 10,
    });

    const startedAt = Date.now();
    const result = await service.resolve(ONION, { budgetMs: 150 });
    const waited = Date.now() - startedAt;

    expect(live.calls).toHaveLength(1);
    // Answered from the store instead of waiting out the upstream call.
    expect(result.path).toBe('live-timeout');
    expect(result.records[0]?.modalPrice).toBe(2_800);
    // The point of the fix: the caller is not left listening to silence.
    expect(waited).toBeLessThan(1_000);
  });

  it('waits for the live call when no budget is set, as the refresher needs', async () => {
    // An unbounded budget must not be fed to setTimeout: Node clamps a delay
    // above 2^31-1 to 1ms, which would time out every background refresh.
    const live = new FakeLive({ kind: 'slow', delayMs: 50, records: [makeRecord()] });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
    });

    const result = await service.resolve(ONION);
    expect(result.path).toBe('live');
    expect(result.freshness).toBe('live');
  });

  it('reports elapsed time for metrics', async () => {
    const service = new PriceService({ store, logger: silentLogger(), refreshIntervalMin: 60 });
    const result = await service.resolve(ONION);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
  });
});

describe('PriceService cache invalidation', () => {
  it('forgets memoised answers once a refresh writes new prices', async () => {
    const store = new PriceStore({ path: ':memory:', logger: silentLogger() });
    const live = new FakeLive({ kind: 'records', records: [makeRecord({ modalPrice: 1850 })] });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
    });

    await service.resolve(ONION);
    expect((await service.resolve(ONION)).path).toBe('hot-cache');

    service.invalidateHotCache();
    live.setBehaviour({ kind: 'records', records: [makeRecord({ modalPrice: 1920 })] });

    const after = await service.resolve(ONION);
    expect(after.path).toBe('live');
    expect(after.records[0]?.modalPrice).toBe(1920);
  });

  it('forceLive bypasses both caches, which is what the refresher needs', async () => {
    const clock = fakeClock();
    const store = new PriceStore({ path: ':memory:', logger: silentLogger() });
    store.upsertMany([makeRecord({ fetchedAt: new Date(clock.now()).toISOString() })]);

    const live = new FakeLive({ kind: 'records', records: [makeRecord({ modalPrice: 1920 })] });
    const service = new PriceService({
      store,
      live,
      logger: silentLogger(),
      refreshIntervalMin: 60,
      now: clock.now,
    });

    const result = await service.resolve(ONION, { forceLive: true });
    expect(result.path).toBe('live');
    expect(live.calls).toHaveLength(1);
  });
});

describe('PriceService with no configuration at all', () => {
  it('answers from the store with no live source and no env', async () => {
    const store = new PriceStore({ path: ':memory:', logger: silentLogger() });
    store.upsertMany([makeRecord({ source: 'seed' })]);

    const service = new PriceService({ store, logger: silentLogger(), refreshIntervalMin: 60 });
    const result = await service.resolve(ONION);

    expect(result.records).toHaveLength(1);
    expect(result.freshness).toBe('seed');
  });
});
