/**
 * Cold-start seed.
 *
 * The hackathon rule is that a fresh clone with no key and no network must
 * still answer a caller. That is what this file is for: `data/seed.json` is
 * committed, and loaded once into an empty store on first start.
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
import type { PriceStore } from './store.js';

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
  records: z.array(z.unknown()),
});

export interface SeedLoadResult {
  status: 'loaded' | 'store-not-empty' | 'missing' | 'unreadable';
  loaded: number;
  skipped: number;
  builtAt?: string;
  detail?: string;
}

/**
 * Loads the seed into the store, but only when the store is empty.
 *
 * Guarding on emptiness is what stops a container restart from overwriting
 * freshly fetched live prices with months-old committed ones.
 */
export function loadSeedIfEmpty(
  store: PriceStore,
  seedPath: string,
  logger: Logger,
): SeedLoadResult {
  if (!store.isEmpty) {
    return { status: 'store-not-empty', loaded: 0, skipped: 0 };
  }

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

  const loaded = store.upsertMany(records);
  logger.info(
    { loaded, skipped, builtAt: file.data.builtAt, provenance: file.data.provenance },
    'seed loaded into empty store',
  );

  return { status: 'loaded', loaded, skipped, builtAt: file.data.builtAt };
}
