/**
 * Cold-start seed.
 *
 * The hackathon rule is that a fresh clone with no key and no network must
 * still answer a caller. That is what this file is for: `data/seed.json` is
 * committed, and loaded into an empty store on first start.
 *
 * It is also re-applied when the committed file is newer than the edition
 * already loaded. Guarding only on emptiness meant a container that had ever
 * started could never receive a better seed, which mattered the day the
 * snapshot grew from 10,862 rows and 997 markets to 14,863 and 1,623: the fix
 * was committed, deployed, and had no effect at all on the running store.
 *
 * Seeded rows keep `source: 'seed'` for their whole life in the store, so the
 * badge says "Seed · {date}" and the spoken answer still states the market's
 * own arrival date. The app never pretends a seeded price is today's price.
 */

import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Logger } from 'pino';
import type { PriceRecord } from '../../shared/types.js';
import { checkPrices } from '../normalize.js';
import { PriceStore } from './store.js';

/**
 * Seed rows omit `unit`, `source`, `sourceName` and `fetchedAt`, which are
 * identical across every row and are applied at load time. On a few thousand
 * records that repetition would otherwise dominate the file.
 */
const SeedRecord = z.object({
  state: z.string().min(1),
  district: z.string().min(1),
  market: z.string().min(1),
  commodity: z.string().min(1),
  variety: z.string(),
  grade: z.string(),
  arrivalDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  minPrice: z.number(),
  maxPrice: z.number(),
  modalPrice: z.number(),
});

const SeedFile = z.object({
  builtAt: z.string(),
  sourceName: z.string(),
  /** Free text describing where the rows came from, shown in diagnostics. */
  provenance: z.string().optional(),
  /** When data.gov.in last refreshed the resource, by its own report. */
  upstreamUpdatedAt: z.string().nullish(),
  /** How many rows it held then, before this app's plausibility gate. */
  upstreamTotal: z.number().nullish(),
  records: z.array(z.unknown()),
});

export interface SeedLoadResult {
  status: 'loaded' | 'refreshed' | 'store-not-empty' | 'missing' | 'unreadable';
  loaded: number;
  skipped: number;
  builtAt?: string;
  /** data.gov.in's own last-refreshed timestamp, when the seed recorded it. */
  upstreamUpdatedAt?: string | null;
  upstreamTotal?: number | null;
  detail?: string;
}

/**
 * Loads the seed when the store is empty, or when a newer seed is committed.
 *
 * The emptiness guard exists so a container restart cannot overwrite freshly
 * fetched live prices with older committed ones. The newer-seed exception is
 * narrow enough to keep that: a seed only replaces rows it has an entry for,
 * on the same uniqueness key, and only when the committed file was built
 * after the edition already in the store.
 */
export function loadSeedIfNeeded(
  store: PriceStore,
  seedPath: string,
  logger: Logger,
): SeedLoadResult {
  let text: string;
  try {
    text = readFileSync(seedPath, 'utf8');
  } catch {
    // A missing seed is survivable: with a key the refresher will fill the
    // store, and /api/ready reports the store as unseeded meanwhile.
    logger.warn({ seedPath }, 'no seed file found — store starts empty');
    return { status: 'missing', loaded: 0, skipped: 0 };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch (err) {
    logger.error({ seedPath, err }, 'seed file is not valid JSON');
    return { status: 'unreadable', loaded: 0, skipped: 0, detail: 'invalid JSON' };
  }

  const file = SeedFile.safeParse(parsedJson);
  if (!file.success) {
    logger.error({ seedPath }, 'seed file does not match the expected shape');
    return { status: 'unreadable', loaded: 0, skipped: 0, detail: 'unexpected shape' };
  }

  const fetchedAt = file.data.builtAt;

  // A non-empty store accepts a seed only to upgrade a seed it already has.
  // A store holding live prices and no seed was filled from upstream, and
  // burying that under committed rows is exactly what the emptiness guard
  // was written to prevent.
  const loadedEdition = store.newestSeedBuiltAt();
  const refreshing = !store.isEmpty;
  if (refreshing && (loadedEdition === null || loadedEdition >= fetchedAt)) {
    return {
      status: 'store-not-empty',
      loaded: 0,
      skipped: 0,
      builtAt: fetchedAt,
      upstreamUpdatedAt: file.data.upstreamUpdatedAt ?? null,
      upstreamTotal: file.data.upstreamTotal ?? null,
    };
  }

  const records: PriceRecord[] = [];
  let skipped = 0;

  for (const raw of file.data.records) {
    const row = SeedRecord.safeParse(raw);
    if (!row.success) {
      skipped += 1;
      continue;
    }
    // The same plausibility gate as the live path: a committed file is not a
    // reason to trust a price the live path would have refused.
    if (checkPrices(row.data) !== null) {
      skipped += 1;
      continue;
    }

    records.push({
      ...row.data,
      unit: 'INR/quintal',
      source: 'seed',
      fetchedAt,
      sourceName: file.data.sourceName,
    });
  }

  // Even when upgrading, a row fetched from upstream outranks a committed
  // one for the same mandi, crop, variety, grade and day.
  const protectedKeys = refreshing ? store.nonSeedKeys() : new Set<string>();
  const writable =
    protectedKeys.size === 0
      ? records
      : records.filter((r) => !protectedKeys.has(PriceStore.rowKey(r)));

  const loaded = store.upsertMany(writable);
  logger.info(
    {
      loaded,
      skipped,
      builtAt: file.data.builtAt,
      previousEdition: loadedEdition,
      provenance: file.data.provenance,
    },
    refreshing ? 'newer seed applied over the stored one' : 'seed loaded into empty store',
  );

  return {
    status: refreshing ? 'refreshed' : 'loaded',
    loaded,
    skipped,
    builtAt: file.data.builtAt,
    upstreamUpdatedAt: file.data.upstreamUpdatedAt ?? null,
    upstreamTotal: file.data.upstreamTotal ?? null,
  };
}
