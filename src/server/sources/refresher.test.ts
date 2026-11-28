import { describe, expect, it } from 'vitest';
import { Refresher } from './refresher.js';
import { PriceStore } from './store.js';
import { CircuitBreaker } from './breaker.js';
import type { PriceQuery, PriceRecord, PriceSource } from '../../shared/types.js';
import { makeRecord, silentLogger } from '../../test/helpers.js';

class CountingLive implements PriceSource {
  readonly name = 'counting-live';
  calls: PriceQuery[] = [];

  constructor(private readonly handler: (q: PriceQuery) => Promise<PriceRecord[]>) {}

  async getPrices(q: PriceQuery): Promise<PriceRecord[]> {
    this.calls.push(q);
    return this.handler(q);
  }
}

function newStore(): PriceStore {
  return new PriceStore({ path: ':memory:', logger: silentLogger() });
}

describe('Refresher', () => {
  it('pulls every crop for every state and writes what it finds', async () => {
    const store = newStore();
    const live = new CountingLive(async (q) =>
      q.commodity === 'Onion' ? [makeRecord()] : [makeRecord({ commodity: q.commodity })],
    );

    const refresher = new Refresher({
      store,
      live,
      logger: silentLogger(),
      commodities: ['Onion', 'Tomato', 'Potato'],
      states: ['Maharashtra'],
      intervalMin: 60,
      sleep: async () => undefined,
    });

    const report = await refresher.runCycle();

    expect(report.queries).toBe(3);
    expect(report.recordsWritten).toBe(3);
    expect(report.failures).toBe(0);
    expect(live.calls.map((c) => c.commodity)).toEqual(['Onion', 'Tomato', 'Potato']);
    expect(live.calls.every((c) => c.state === 'Maharashtra')).toBe(true);
  });

  it('covers the cross product of states and crops', async () => {
    const live = new CountingLive(async () => []);
    const refresher = new Refresher({
      store: newStore(),
      live,
      logger: silentLogger(),
      commodities: ['Onion', 'Tomato'],
      states: ['Maharashtra', 'Gujarat'],
      intervalMin: 60,
      sleep: async () => undefined,
    });

    await refresher.runCycle();
    expect(live.calls).toHaveLength(4);
  });

  it('keeps going when one crop fails, and counts the failure', async () => {
    const live = new CountingLive(async (q) => {
      if (q.commodity === 'Tomato') throw new Error('upstream hiccup');
      return [makeRecord({ commodity: q.commodity })];
    });

    const refresher = new Refresher({
      store: newStore(),
      live,
      logger: silentLogger(),
      commodities: ['Onion', 'Tomato', 'Potato'],
      states: ['Maharashtra'],
      intervalMin: 60,
      sleep: async () => undefined,
    });

    const report = await refresher.runCycle();
    expect(report.queries).toBe(3);
    expect(report.failures).toBe(1);
    expect(report.recordsWritten).toBe(2);
  });

  it('skips the whole cycle while the breaker is open', async () => {
    const breaker = new CircuitBreaker({ threshold: 1 });
    await expect(breaker.run(() => Promise.reject(new Error('down')))).rejects.toThrow();
    expect(breaker.isOpen).toBe(true);

    const live = new CountingLive(async () => [makeRecord()]);
    const refresher = new Refresher({
      store: newStore(),
      live,
      logger: silentLogger(),
      commodities: ['Onion'],
      states: ['Maharashtra'],
      intervalMin: 60,
      breaker,
      sleep: async () => undefined,
    });

    const report = await refresher.runCycle();
    expect(report.skippedForBreaker).toBe(true);
    expect(live.calls).toHaveLength(0);
  });

  it('abandons the rest of a cycle once the breaker trips mid-way', async () => {
    const breaker = new CircuitBreaker({ threshold: 1, resetMs: 60_000 });
    let seen = 0;

    const live = new CountingLive(async () => {
      seen += 1;
      // Fail the first call through the breaker, which opens it.
      return breaker.run(async () => {
        if (seen === 1) throw new Error('down');
        return [makeRecord()];
      });
    });

    const refresher = new Refresher({
      store: newStore(),
      live,
      logger: silentLogger(),
      commodities: ['Onion', 'Tomato', 'Potato', 'Wheat'],
      states: ['Maharashtra'],
      intervalMin: 60,
      breaker,
      sleep: async () => undefined,
    });

    const report = await refresher.runCycle();
    // One failing call, then the breaker is open and the cycle stops rather
    // than making three more calls that would all be refused.
    expect(report.queries).toBe(1);
    expect(breaker.isOpen).toBe(true);
  });

  it('reports a cycle for the capabilities endpoint', async () => {
    const refresher = new Refresher({
      store: newStore(),
      live: new CountingLive(async () => [makeRecord()]),
      logger: silentLogger(),
      commodities: ['Onion'],
      states: ['Maharashtra'],
      intervalMin: 60,
      sleep: async () => undefined,
    });

    expect(refresher.lastRefreshAt).toBeNull();
    await refresher.runCycle();

    expect(refresher.lastRefreshAt).not.toBeNull();
    expect(refresher.lastCycle?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('invalidates memoised answers only when it actually wrote something', async () => {
    let invalidations = 0;
    const refresher = new Refresher({
      store: newStore(),
      live: new CountingLive(async () => []),
      logger: silentLogger(),
      commodities: ['Onion'],
      states: ['Maharashtra'],
      intervalMin: 60,
      sleep: async () => undefined,
      onCycleComplete: () => {
        invalidations += 1;
      },
    });

    await refresher.runCycle();
    expect(invalidations).toBe(0);
  });

  it('accumulates history across cycles, which is the whole point', async () => {
    // Upstream only ever publishes today. Three days of cycles must leave
    // three days in the store, so "yesterday's price" can be spoken honestly.
    const store = newStore();
    const days = ['2026-11-26', '2026-11-27', '2026-11-28'];
    let index = 0;

    const refresher = new Refresher({
      store,
      live: new CountingLive(async () => [
        makeRecord({ arrivalDate: days[index] as string, modalPrice: 1700 + index * 50 }),
      ]),
      logger: silentLogger(),
      commodities: ['Onion'],
      states: ['Maharashtra'],
      intervalMin: 60,
      sleep: async () => undefined,
    });

    for (index = 0; index < days.length; index += 1) {
      await refresher.runCycle();
    }

    expect(store.count()).toBe(3);
    expect(store.findLatest({ commodity: 'Onion' })?.arrivalDate).toBe('2026-11-28');
  });

  it('stops cleanly', async () => {
    const refresher = new Refresher({
      store: newStore(),
      live: new CountingLive(async () => [makeRecord()]),
      logger: silentLogger(),
      commodities: ['Onion'],
      states: ['Maharashtra'],
      intervalMin: 60,
      sleep: async () => undefined,
    });

    refresher.start();
    await refresher.stop();
    // A second stop must not hang or throw.
    await refresher.stop();
  });
});

describe('Refresher politeness', () => {
  it('spaces calls widely by default, because 30 back-to-back queries got 429d', async () => {
    const waits: number[] = [];
    const refresher = new Refresher({
      store: newStore(),
      live: new CountingLive(async () => [makeRecord()]),
      logger: silentLogger(),
      commodities: ['Onion', 'Tomato'],
      states: ['Maharashtra'],
      intervalMin: 60,
      sleep: async (ms: number) => {
        waits.push(ms);
      },
    });

    await refresher.runCycle();
    expect(waits.every((w) => w >= 1_000)).toBe(true);
  });

  it('slows down after a failure instead of repeating the mistake', async () => {
    const waits: number[] = [];
    let call = 0;
    const refresher = new Refresher({
      store: newStore(),
      live: new CountingLive(async () => {
        call += 1;
        if (call <= 2) throw new Error('upstream HTTP 429');
        return [makeRecord()];
      }),
      logger: silentLogger(),
      commodities: ['Onion', 'Tomato', 'Potato', 'Wheat'],
      states: ['Maharashtra'],
      intervalMin: 60,
      delayMs: 1_000,
      sleep: async (ms: number) => {
        waits.push(ms);
      },
    });

    await refresher.runCycle();
    // Doubling after each failure, then easing back once calls succeed.
    expect(waits[0]).toBe(2_000);
    expect(waits[1]).toBe(4_000);
    expect(waits[2]).toBeLessThan(4_000);
  });

  it('never slows beyond the ceiling', async () => {
    const waits: number[] = [];
    const refresher = new Refresher({
      store: newStore(),
      live: new CountingLive(async () => {
        throw new Error('upstream HTTP 429');
      }),
      logger: silentLogger(),
      commodities: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
      states: ['Maharashtra'],
      intervalMin: 60,
      delayMs: 1_000,
      maxDelayMs: 5_000,
      sleep: async (ms: number) => {
        waits.push(ms);
      },
    });

    await refresher.runCycle();
    expect(Math.max(...waits)).toBeLessThanOrEqual(5_000);
  });
});
