import { beforeEach, describe, expect, it } from 'vitest';
import { PriceStore } from './store.js';
import { makeRecord, silentLogger } from '../../test/helpers.js';

function newStore(): PriceStore {
  return new PriceStore({ path: ':memory:', logger: silentLogger() });
}

describe('PriceStore', () => {
  let store: PriceStore;
  beforeEach(() => {
    store = newStore();
  });

  it('starts empty', () => {
    expect(store.isEmpty).toBe(true);
    expect(store.count()).toBe(0);
  });

  it('stores and reads back a record unchanged', () => {
    const record = makeRecord();
    store.upsertMany([record]);
    expect(store.findLatest({ commodity: 'Onion', market: 'Lasalgaon' })).toEqual(record);
  });

  it('is idempotent: re-writing the same fetch changes nothing', () => {
    const records = [makeRecord(), makeRecord({ variety: 'White' })];
    store.upsertMany(records);
    store.upsertMany(records);
    store.upsertMany(records);
    expect(store.count()).toBe(2);
  });

  it('a newer read of the same market-day overwrites the older one', () => {
    store.upsertMany([makeRecord({ modalPrice: 1850, fetchedAt: '2026-11-28T06:00:00.000Z' })]);
    store.upsertMany([makeRecord({ modalPrice: 1920, fetchedAt: '2026-11-28T14:00:00.000Z' })]);

    expect(store.count()).toBe(1);
    expect(store.findLatest({ commodity: 'Onion' })?.modalPrice).toBe(1920);
  });

  it('collapses the spellings of one mandi into one row', () => {
    // Upstream really does send all of these for the same place.
    store.upsertMany([
      makeRecord({ market: 'APMC Pune' }),
      makeRecord({ market: 'apmc pune' }),
      makeRecord({ market: 'APMC  Pune ' }),
    ]);

    expect(store.count()).toBe(1);
    // The market index must offer one option, not three of the same place.
    expect(store.listMarkets()).toHaveLength(1);
  });

  it('keeps distinct varieties and grades apart on the same day', () => {
    store.upsertMany([
      makeRecord({ variety: 'Red', grade: 'FAQ' }),
      makeRecord({ variety: 'White', grade: 'FAQ' }),
      makeRecord({ variety: 'Red', grade: 'Local' }),
    ]);
    expect(store.count()).toBe(3);
  });

  it('keeps separate days, which is how history accumulates', () => {
    // Upstream only ever publishes today, so this is the mechanism that turns
    // a daily snapshot into a usable history.
    store.upsertMany([
      makeRecord({ arrivalDate: '2026-11-26', modalPrice: 1700 }),
      makeRecord({ arrivalDate: '2026-11-27', modalPrice: 1800 }),
      makeRecord({ arrivalDate: '2026-11-28', modalPrice: 1850 }),
    ]);

    expect(store.count()).toBe(3);
    expect(store.findLatest({ commodity: 'Onion' })?.arrivalDate).toBe('2026-11-28');
  });

  it('returns records newest first', () => {
    store.upsertMany([
      makeRecord({ arrivalDate: '2026-11-26' }),
      makeRecord({ arrivalDate: '2026-11-28' }),
      makeRecord({ arrivalDate: '2026-11-27' }),
    ]);
    expect(store.find({ commodity: 'Onion' }).map((r) => r.arrivalDate)).toEqual([
      '2026-11-28',
      '2026-11-27',
      '2026-11-26',
    ]);
  });

  it('filters by market and state', () => {
    store.upsertMany([
      makeRecord({ market: 'Lasalgaon', state: 'Maharashtra' }),
      makeRecord({ market: 'Pimpalgaon', state: 'Maharashtra' }),
      makeRecord({ market: 'Indore', state: 'Madhya Pradesh', district: 'Indore' }),
    ]);

    expect(store.find({ commodity: 'Onion' })).toHaveLength(3);
    expect(store.find({ commodity: 'Onion', market: 'Lasalgaon' })).toHaveLength(1);
    expect(store.find({ commodity: 'Onion', state: 'Maharashtra' })).toHaveLength(2);
  });

  it('matches a market however the caller-facing name is spelled', () => {
    store.upsertMany([makeRecord({ market: 'APMC Pune ' })]);
    expect(store.findLatest({ commodity: 'Onion', market: 'Pune' })).not.toBeNull();
    expect(store.findLatest({ commodity: 'Onion', market: 'pune apmc' })).not.toBeNull();
  });

  it('does not confuse similar commodities', () => {
    store.upsertMany([
      makeRecord({ commodity: 'Onion' }),
      makeRecord({ commodity: 'Onion Green' }),
    ]);
    expect(store.find({ commodity: 'Onion' })).toHaveLength(1);
    expect(store.find({ commodity: 'Onion Green' })).toHaveLength(1);
  });

  it('preserves the source label, so a seed row keeps saying it is a seed row', () => {
    store.upsertMany([makeRecord({ source: 'seed' })]);
    expect(store.findLatest({ commodity: 'Onion' })?.source).toBe('seed');
  });

  it('offers nearby markets in the same district that actually hold data', () => {
    store.upsertMany([
      makeRecord({ market: 'Lasalgaon', district: 'Nashik' }),
      makeRecord({ market: 'Pimpalgaon', district: 'Nashik' }),
      makeRecord({ market: 'Yeola', district: 'Nashik' }),
      makeRecord({ market: 'Pune', district: 'Pune' }),
    ]);

    const nearby = store.nearbyMarketsWithData('Onion', 'Nashik', 'Lasalgaon');
    const names = nearby.map((m) => m.market);

    expect(names).not.toContain('Lasalgaon');
    expect(names).not.toContain('Pune');
    expect(names.length).toBeLessThanOrEqual(3);
    expect(names).toContain('Pimpalgaon');
  });

  it('offers no nearby market for a commodity nobody nearby trades', () => {
    store.upsertMany([makeRecord({ market: 'Lasalgaon', district: 'Nashik' })]);
    expect(store.nearbyMarketsWithData('Tomato', 'Nashik', 'Lasalgaon')).toEqual([]);
  });

  it('lists markets and commodities for the matching index', () => {
    store.upsertMany([
      makeRecord({ market: 'Lasalgaon', commodity: 'Onion' }),
      makeRecord({ market: 'Pimpalgaon', commodity: 'Tomato' }),
    ]);

    expect(store.listMarkets().map((m) => m.market).sort()).toEqual(['Lasalgaon', 'Pimpalgaon']);
    expect(store.listCommodities().sort()).toEqual(['Onion', 'Tomato']);
  });

  it('reports stats for the freshness badge', () => {
    store.upsertMany([
      makeRecord({ arrivalDate: '2026-11-27', fetchedAt: '2026-11-27T06:00:00.000Z' }),
      makeRecord({ arrivalDate: '2026-11-28', fetchedAt: '2026-11-28T06:00:00.000Z' }),
    ]);

    const stats = store.stats();
    expect(stats.records).toBe(2);
    expect(stats.markets).toBe(1);
    expect(stats.newestArrival).toBe('2026-11-28');
    expect(stats.lastFetchedAt).toBe('2026-11-28T06:00:00.000Z');
    expect(stats.predominantSource).toBe('live');
  });

  it('writing nothing is a no-op', () => {
    expect(store.upsertMany([])).toBe(0);
    expect(store.isEmpty).toBe(true);
  });
});
