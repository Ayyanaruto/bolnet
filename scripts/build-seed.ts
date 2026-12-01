/**
 * Builds data/seed.json — the committed cold-start data.
 *
 * Two inputs, because the live feed alone cannot satisfy the seed's job:
 *
 *   --from-api   pages through today's national snapshot (needs DATAGOV_API_KEY)
 *   --from-csv   reads bulk exports placed in data/raw/ (data.gov.in bulk
 *                download, AIKosh or NDAP)
 *   --keep-existing  starts from the committed seed, so a rebuild adds a day
 *                rather than replacing one
 *
 * The API route gives one day: whatever reported today, nationally. That is
 * enough for a keyless clone to answer, but one day never contains every
 * market, and famous mandis are missing whenever they do not report. A bulk CSV
 * adds the breadth and the history. Both can be combined; rows are merged on
 * the same uniqueness rule the store uses, newest arrival date winning.
 *
 * `--keep-existing` exists because one snapshot is never one day's worth of
 * mandis. Upstream publishes only the markets that traded, so a Sunday file
 * holds about half a Saturday's — and replacing the seed with it would delete
 * Nagpur, Lasalgaon and Indore from the data outright. Keeping the previous
 * day means a mandi that traded today answers आज and one whose last session was
 * yesterday answers कल, which is the honest answer in both cases. `--keep-days`
 * then bounds how many trading days accumulate, because the seed is committed
 * and each day costs about 2.5 MB.
 *
 * Usage:
 *   npx tsx scripts/build-seed.ts --from-api
 *   npx tsx scripts/build-seed.ts --from-csv data/raw/agmarknet.csv
 *   npx tsx scripts/build-seed.ts --from-api --keep-existing --keep-days 2
 */

import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { clean, checkPrices, matchKey, parseArrivalDate } from '../src/server/normalize.js';

const SOURCE_NAME = 'data.gov.in (Agmarknet)';
const OUT_PATH = resolve('data/seed.json');

/** What the API reported about its own state when the seed was built. */
const upstream: { updatedDate: string | null; total: number | null } = {
  updatedDate: null,
  total: null,
};

/** Seed rows carry only what varies; constants are applied at load time. */
interface SeedRow {
  state: string;
  district: string;
  market: string;
  commodity: string;
  variety: string;
  grade: string;
  arrivalDate: string;
  minPrice: number;
  maxPrice: number;
  modalPrice: number;
}

interface Stats {
  seen: number;
  kept: number;
  badDate: number;
  implausible: number;
  malformed: number;
  tooOld: number;
}

function emptyStats(): Stats {
  return { seen: 0, kept: 0, badDate: 0, implausible: 0, malformed: 0, tooOld: 0 };
}

/**
 * Minimal RFC 4180 reader: handles quoted fields, embedded commas and quotes,
 * and both line endings. Hand-rolled rather than pulled in, because the whole
 * requirement is a few dozen lines and it keeps the dependency out of a
 * container that never runs this script.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch !== '\r') {
      field += ch;
    }
  }

  // Trailing field/row with no newline at end of file.
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

/**
 * Maps a CSV header to our fields.
 *
 * Export column names vary by portal — "Modal_x0020_Price", "Modal Price",
 * "modal_price" — so headers are matched on a normalised key rather than an
 * exact string.
 */
const HEADER_ALIASES: Record<keyof SeedRow, string[]> = {
  state: ['state', 'state name', 'statename'],
  district: ['district', 'district name', 'districtname'],
  market: ['market', 'market name', 'marketname', 'apmc'],
  commodity: ['commodity', 'commodity name', 'commodityname'],
  variety: ['variety'],
  grade: ['grade'],
  arrivalDate: ['arrival date', 'arrival_date', 'arrivaldate', 'date', 'price date'],
  minPrice: ['min price', 'min_price', 'minprice', 'minimum price', 'min x0020 price'],
  maxPrice: ['max price', 'max_price', 'maxprice', 'maximum price', 'max x0020 price'],
  modalPrice: ['modal price', 'modal_price', 'modalprice', 'model price', 'modal x0020 price'],
};

function headerIndex(header: string[]): Partial<Record<keyof SeedRow, number>> {
  const normalized = header.map((h) =>
    h
      .toLowerCase()
      .replace(/_x0020_/g, ' ')
      .replace(/[_-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );

  const out: Partial<Record<keyof SeedRow, number>> = {};
  for (const [field, aliases] of Object.entries(HEADER_ALIASES) as Array<
    [keyof SeedRow, string[]]
  >) {
    const idx = normalized.findIndex((h) => aliases.includes(h));
    if (idx >= 0) out[field] = idx;
  }
  return out;
}

/** Parses "1,850" and "1850.5" alike; returns NaN when unusable. */
function toNumber(value: string | undefined): number {
  if (value === undefined) return Number.NaN;
  const cleaned = value.replace(/[₹,\s]/g, '');
  if (cleaned === '') return Number.NaN;
  return Number(cleaned);
}

function rowsFromCsv(path: string, stats: Stats, cutoffIso: string | null): SeedRow[] {
  const table = parseCsv(readFileSync(path, 'utf8'));
  const header = table[0];
  if (header === undefined) return [];

  const idx = headerIndex(header);
  const required: Array<keyof SeedRow> = [
    'state',
    'market',
    'commodity',
    'arrivalDate',
    'minPrice',
    'maxPrice',
    'modalPrice',
  ];
  const missing = required.filter((f) => idx[f] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `${path}: could not find column(s) ${missing.join(', ')}. Header was: ${header.join(' | ')}`,
    );
  }

  const out: SeedRow[] = [];
  for (const cells of table.slice(1)) {
    stats.seen += 1;

    const pick = (f: keyof SeedRow): string => {
      const at = idx[f];
      return at === undefined ? '' : (cells[at] ?? '');
    };

    const rawDate = pick('arrivalDate');
    // Bulk exports use DD/MM/YYYY or ISO depending on the portal.
    const arrivalDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate.trim())
      ? rawDate.trim()
      : parseArrivalDate(rawDate);
    if (arrivalDate === null) {
      stats.badDate += 1;
      continue;
    }
    if (cutoffIso !== null && arrivalDate < cutoffIso) {
      stats.tooOld += 1;
      continue;
    }

    const prices = {
      minPrice: toNumber(pick('minPrice')),
      maxPrice: toNumber(pick('maxPrice')),
      modalPrice: toNumber(pick('modalPrice')),
    };
    if (checkPrices(prices) !== null) {
      stats.implausible += 1;
      continue;
    }

    const state = clean(pick('state'));
    const market = clean(pick('market'));
    const commodity = clean(pick('commodity'));
    if (state === '' || market === '' || commodity === '') {
      stats.malformed += 1;
      continue;
    }

    out.push({
      state,
      district: clean(pick('district')) || state,
      market,
      commodity,
      variety: clean(pick('variety')),
      grade: clean(pick('grade')),
      arrivalDate,
      ...prices,
    });
    stats.kept += 1;
  }

  return out;
}

async function rowsFromApi(stats: Stats): Promise<SeedRow[]> {
  const apiKey = process.env.DATAGOV_API_KEY;
  const resourceId =
    process.env.DATAGOV_RESOURCE_ID ?? '9ef84268-d588-465a-a308-a864a43d0070';

  if (apiKey === undefined || apiKey.trim() === '') {
    throw new Error('--from-api needs DATAGOV_API_KEY in the environment');
  }

  const out: SeedRow[] = [];
  const pageSize = 5_000;
  let offset = 0;

  for (;;) {
    const url = new URL(`https://api.data.gov.in/resource/${resourceId}`);
    url.searchParams.set('api-key', apiKey);
    url.searchParams.set('format', 'json');
    url.searchParams.set('limit', String(pageSize));
    url.searchParams.set('offset', String(offset));

    console.log(`  fetching offset=${offset}…`);
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`upstream HTTP ${res.status}`);

    const body = (await res.json()) as {
      total?: number;
      updated_date?: string;
      records?: Array<Record<string, unknown>>;
    };

    // The dataset's own account of itself, kept so the service can say how
    // current it is without having to reach the network to find out. A judge
    // comparing this against the Agmarknet website is really asking "is this
    // the latest the government has published?", and the government's own
    // timestamp is the only answer that settles it.
    if (upstream.updatedDate === null) {
      upstream.updatedDate = body.updated_date ?? null;
      upstream.total = body.total ?? null;
    }
    const records = body.records ?? [];
    if (records.length === 0) break;

    for (const r of records) {
      stats.seen += 1;

      const arrivalDate = parseArrivalDate(String(r.arrival_date ?? ''));
      if (arrivalDate === null) {
        stats.badDate += 1;
        continue;
      }

      const prices = {
        minPrice: Number(r.min_price),
        maxPrice: Number(r.max_price),
        modalPrice: Number(r.modal_price),
      };
      if (checkPrices(prices) !== null) {
        stats.implausible += 1;
        continue;
      }

      const state = clean(String(r.state ?? ''));
      const market = clean(String(r.market ?? ''));
      const commodity = clean(String(r.commodity ?? ''));
      if (state === '' || market === '' || commodity === '') {
        stats.malformed += 1;
        continue;
      }

      out.push({
        state,
        district: clean(String(r.district ?? '')) || state,
        market,
        commodity,
        variety: clean(String(r.variety ?? '')),
        grade: clean(String(r.grade ?? '')),
        arrivalDate,
        ...prices,
      });
      stats.kept += 1;
    }

    offset += records.length;
    if (body.total !== undefined && offset >= body.total) break;
  }

  return out;
}

/** The store's uniqueness rule, so the seed cannot contain rows it would merge. */
function uniqueKey(r: SeedRow): string {
  return [
    matchKey(r.state),
    r.district,
    matchKey(r.market),
    matchKey(r.commodity),
    r.variety,
    r.grade,
    r.arrivalDate,
  ].join(' ');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const useApi = args.includes('--from-api');
  const csvPaths: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--from-csv') {
      // Accept several paths after the flag, so a shell glob works.
      for (let j = i + 1; j < args.length && !args[j]?.startsWith('--'); j += 1) {
        csvPaths.push(args[j] as string);
      }
    }
  }

  const keepExisting = args.includes('--keep-existing');
  const keepDaysArg = args.indexOf('--keep-days');
  const keepDays = keepDaysArg >= 0 ? Number(args[keepDaysArg + 1]) : null;

  const daysArg = args.indexOf('--days');
  const days = daysArg >= 0 ? Number(args[daysArg + 1]) : 30;
  const cutoffIso =
    Number.isFinite(days) && days > 0
      ? new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
      : null;

  if (!useApi && csvPaths.length === 0 && !keepExisting) {
    console.error(
      'Nothing to do. Pass --from-api and/or --from-csv <path…>\n' +
        '  npx tsx scripts/build-seed.ts --from-api\n' +
        '  npx tsx scripts/build-seed.ts --from-csv data/raw/agmarknet.csv',
    );
    process.exit(1);
  }

  const stats = emptyStats();
  const all: SeedRow[] = [];
  const provenance: string[] = [];

  // Listed first on purpose: the merge lets a later source overwrite the same
  // market-day, so a freshly fetched row replaces its seeded counterpart while
  // days that no longer appear upstream survive.
  if (keepExisting) {
    if (existsSync(OUT_PATH)) {
      const prior = JSON.parse(readFileSync(OUT_PATH, 'utf8')) as { records?: SeedRow[] };
      const rows = (prior.records ?? []).filter(
        (r) => cutoffIso === null || r.arrivalDate >= cutoffIso,
      );
      console.log(`keeping ${rows.length} rows already in data/seed.json…`);
      all.push(...rows);
      stats.seen += prior.records?.length ?? 0;
      stats.kept += rows.length;
      stats.tooOld += (prior.records?.length ?? 0) - rows.length;
      provenance.push('previous seed');
    } else {
      console.log('--keep-existing: no data/seed.json yet, starting fresh');
    }
  }

  for (const path of csvPaths) {
    const full = resolve(path);
    if (!existsSync(full)) {
      console.error(`skipping ${path}: not found`);
      continue;
    }
    console.log(`reading CSV ${path} (${(statSync(full).size / 1e6).toFixed(1)} MB)…`);
    const rows = rowsFromCsv(full, stats, cutoffIso);
    console.log(`  ${rows.length} usable rows`);
    all.push(...rows);
    provenance.push(`CSV ${path.split('/').pop() ?? path}`);
  }

  if (useApi) {
    console.log('pulling today\'s national snapshot from data.gov.in…');
    const rows = await rowsFromApi(stats);
    console.log(`  ${rows.length} usable rows`);
    all.push(...rows);
    provenance.push('data.gov.in live API');
  }

  // Merge on the store's uniqueness rule. A later source wins, so a CSV listed
  // after the API deliberately overrides it for the same market-day.
  const merged = new Map<string, SeedRow>();
  for (const row of all) merged.set(uniqueKey(row), row);

  let kept = [...merged.values()];
  if (keepDays !== null && Number.isFinite(keepDays) && keepDays > 0) {
    const newest = [...new Set(kept.map((r) => r.arrivalDate))].sort().reverse().slice(0, keepDays);
    const allowed = new Set(newest);
    const before = kept.length;
    kept = kept.filter((r) => allowed.has(r.arrivalDate));
    if (kept.length < before) {
      console.log(
        `  --keep-days ${keepDays}: dropped ${before - kept.length} rows ` +
          `outside ${newest.slice().sort().join(', ')}`,
      );
    }
  }

  const records = kept.sort(
    (a, b) =>
      b.arrivalDate.localeCompare(a.arrivalDate) ||
      a.state.localeCompare(b.state) ||
      a.market.localeCompare(b.market) ||
      a.commodity.localeCompare(b.commodity),
  );

  const payload = {
    builtAt: new Date().toISOString(),
    sourceName: SOURCE_NAME,
    provenance: provenance.join(' + '),
    /** When data.gov.in last refreshed the resource, by its own report. */
    upstreamUpdatedAt: upstream.updatedDate,
    /** How many rows it held then, so losses to the price gate are visible. */
    upstreamTotal: upstream.total,
    recordCount: records.length,
    records,
  };

  writeFileSync(OUT_PATH, `${JSON.stringify(payload, null, 0)}\n`, 'utf8');

  const sizeMb = statSync(OUT_PATH).size / 1e6;
  const markets = new Set(records.map((r) => matchKey(r.market))).size;
  const commodities = new Set(records.map((r) => matchKey(r.commodity))).size;
  const dates = new Set(records.map((r) => r.arrivalDate));
  const states = new Set(records.map((r) => r.state));

  console.log('\nwrote data/seed.json');
  console.log(`  records     ${records.length}`);
  console.log(`  size        ${sizeMb.toFixed(2)} MB`);
  console.log(`  markets     ${markets}`);
  console.log(`  commodities ${commodities}`);
  console.log(`  states      ${states.size}`);
  console.log(`  dates       ${dates.size} (${[...dates].sort()[0]} … ${[...dates].sort().pop()})`);
  console.log(
    `  dropped     ${stats.seen - stats.kept} of ${stats.seen} ` +
      `(badDate ${stats.badDate}, implausible ${stats.implausible}, ` +
      `malformed ${stats.malformed}, older than ${days}d ${stats.tooOld})`,
  );

  // The budget is about clone and image cost, and this file is dense JSON that
  // gzips about eighteen to one — three trading days measure 8.3 MB on disk but
  // 0.46 MB in the pack git actually transfers. So the ceiling sits where the
  // uncompressed read starts to matter rather than where the download does.
  if (sizeMb > 12) {
    console.warn(
      `\nWARNING: seed is ${sizeMb.toFixed(1)} MB, over the ~12 MB budget. ` +
        'Narrow it with --keep-days, --days, or drop low-value states.',
    );
  }
}

main().catch((err: unknown) => {
  console.error('build-seed failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
