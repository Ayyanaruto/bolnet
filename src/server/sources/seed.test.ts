import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadSeedIfNeeded } from './seed.js';
import { PriceStore } from './store.js';
import { makeRecord, silentLogger } from '../../test/helpers.js';

function writeSeed(contents: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'bolnet-seed-'));
  const path = join(dir, 'seed.json');
  writeFileSync(path, typeof contents === 'string' ? contents : JSON.stringify(contents));
  return path;
}

function seedRow(overrides: Record<string, unknown> = {}) {
  return {
    state: 'Maharashtra',
    district: 'Nashik',
    market: 'Lasalgaon',
    commodity: 'Onion',
    variety: 'Red',
    grade: 'FAQ',
    arrivalDate: '2026-11-28',
    minPrice: 1200,
    maxPrice: 2100,
    modalPrice: 1850,
    ...overrides,
  };
}

function seedFile(records: unknown[]) {
  return {
    builtAt: '2026-11-28T07:00:00.000Z',
    sourceName: 'data.gov.in (Agmarknet)',
    provenance: 'test',
    records,
  };
}

describe('loadSeedIfNeeded', () => {
  let store: PriceStore;
  beforeEach(() => {
    store = new PriceStore({ path: ':memory:', logger: silentLogger() });
  });

  it('loads into an empty store and labels every row as seed', () => {
    const path = writeSeed(seedFile([seedRow(), seedRow({ market: 'Pimpalgaon' })]));
    const result = loadSeedIfNeeded(store, path, silentLogger());

    expect(result.status).toBe('loaded');
    expect(result.loaded).toBe(2);
    expect(store.count()).toBe(2);

    const record = store.findLatest({ commodity: 'Onion', market: 'Lasalgaon' });
    expect(record?.source).toBe('seed');
    // fetchedAt is the build time, so the UI can say "Seed · {date}".
    expect(record?.fetchedAt).toBe('2026-11-28T07:00:00.000Z');
  });

  it('refuses to load into a store that already holds data', () => {
    // This guard is what stops a restart from burying fresh live prices under
    // months-old committed ones.
    store.upsertMany([makeRecord({ modalPrice: 1850, source: 'live' })]);

    const path = writeSeed(seedFile([seedRow({ modalPrice: 1 })]));
    const result = loadSeedIfNeeded(store, path, silentLogger());

    expect(result.status).toBe('store-not-empty');
    expect(result.loaded).toBe(0);
    expect(store.findLatest({ commodity: 'Onion' })?.modalPrice).toBe(1850);
    expect(store.findLatest({ commodity: 'Onion' })?.source).toBe('live');
  });

  it('skips implausible rows even though the file is committed', () => {
    const path = writeSeed(
      seedFile([
        seedRow(),
        seedRow({ market: 'Bad Mandi', minPrice: 0.12, maxPrice: 0.12, modalPrice: 0.12 }),
      ]),
    );
    const result = loadSeedIfNeeded(store, path, silentLogger());

    expect(result.loaded).toBe(1);
    expect(result.skipped).toBe(1);
    expect(store.findLatest({ commodity: 'Onion', market: 'Bad Mandi' })).toBeNull();
  });

  it('skips malformed rows and keeps the good ones', () => {
    const path = writeSeed(
      seedFile([{ junk: true }, seedRow(), { state: 'Maharashtra' }]),
    );
    const result = loadSeedIfNeeded(store, path, silentLogger());

    expect(result.loaded).toBe(1);
    expect(result.skipped).toBe(2);
  });

  it('rejects a non-ISO arrival date rather than storing an unspeakable one', () => {
    const path = writeSeed(seedFile([seedRow({ arrivalDate: '28/11/2026' })]));
    const result = loadSeedIfNeeded(store, path, silentLogger());
    expect(result.loaded).toBe(0);
    expect(result.skipped).toBe(1);
  });

  it('survives a missing seed file', () => {
    const result = loadSeedIfNeeded(store, '/nonexistent/seed.json', silentLogger());
    expect(result.status).toBe('missing');
    expect(store.isEmpty).toBe(true);
  });

  it('survives invalid JSON', () => {
    const path = writeSeed('{ not json');
    const result = loadSeedIfNeeded(store, path, silentLogger());
    expect(result.status).toBe('unreadable');
    expect(result.detail).toBe('invalid JSON');
  });

  it('survives a file of the wrong shape', () => {
    const path = writeSeed({ hello: 'world' });
    const result = loadSeedIfNeeded(store, path, silentLogger());
    expect(result.status).toBe('unreadable');
    expect(result.detail).toBe('unexpected shape');
  });
});

describe('the committed seed', () => {
  it('loads cleanly, which is what a keyless fresh clone depends on', () => {
    // Against the real data/seed.json, not a fixture: this is the acceptance
    // test for "fresh clone, no .env, still answers".
    const store = new PriceStore({ path: ':memory:', logger: silentLogger() });
    const result = loadSeedIfNeeded(store, 'data/seed.json', silentLogger());

    expect(result.status).toBe('loaded');
    expect(result.loaded).toBeGreaterThan(1_000);
    expect(store.listMarkets().length).toBeGreaterThan(100);

    // And a real query against it returns a real, speakable record.
    const onion = store.find({ commodity: 'Onion' });
    expect(onion.length).toBeGreaterThan(0);
    expect(onion[0]?.modalPrice).toBeGreaterThan(50);
    expect(onion[0]?.arrivalDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(onion[0]?.source).toBe('seed');
  });
});
