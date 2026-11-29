/**
 * The durable price store.
 *
 * This is the component that makes Bolnet answerable at all. Upstream publishes
 * only *today* and overwrites itself daily (docs/data-source.md), so a mandi
 * that stops reporting simply vanishes from the feed. Every successful fetch is
 * written here, which means:
 *
 *   - history exists, because we accumulate it one day at a time;
 *   - a caller still gets an answer when upstream is slow, down, or has nothing;
 *   - the answer carries the market's own date, so "last Tuesday's price" is
 *     spoken as last Tuesday's price and never as today's.
 *
 * Matching keys are stored alongside display values. Upstream spells the same
 * mandi `'APMC Shrirampur '`, `'APMC  Shrirampur'` and `'apmc shrirampur'`, and
 * without a normalised key the same mandi would occupy several rows and the
 * market index would offer the caller duplicates of one place.
 */

import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
import Database, { type Database as Db } from 'better-sqlite3';
import type { Logger } from 'pino';
import type { Freshness, MarketRef, PriceQuery, PriceRecord } from '../../shared/types.js';
import { matchKey } from '../normalize.js';

/** A row as held in SQLite. Display values and match keys both persist. */
interface StoredRow {
  state: string;
  district: string;
  market: string;
  commodity: string;
  variety: string;
  grade: string;
  arrival_date: string;
  min_price: number;
  max_price: number;
  modal_price: number;
  source: string;
  fetched_at: string;
  source_name: string;
}

export interface StoreOptions {
  /** File path, or `:memory:` for tests. */
  path: string;
  logger: Logger;
}

export class PriceStore {
  private readonly db: Db;

  constructor(private readonly options: StoreOptions) {
    if (options.path !== ':memory:') {
      // The Docker volume mounts an empty directory on first run.
      mkdirSync(dirname(options.path), { recursive: true });
    }

    this.db = new Database(options.path);

    // WAL lets the background refresher write while callers read, which is the
    // normal state of affairs here.
    this.db.pragma('journal_mode = WAL');
    // Durability matters less than latency for a cache of public data that can
    // always be refetched; NORMAL avoids an fsync on every upsert.
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');

    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS prices (
        -- Match keys come first because every query path uses them.
        commodity_key TEXT NOT NULL,
        market_key    TEXT NOT NULL,
        state_key     TEXT NOT NULL,

        state         TEXT NOT NULL,
        district      TEXT NOT NULL,
        market        TEXT NOT NULL,
        commodity     TEXT NOT NULL,
        variety       TEXT NOT NULL,
        grade         TEXT NOT NULL,
        arrival_date  TEXT NOT NULL,

        min_price     REAL NOT NULL,
        max_price     REAL NOT NULL,
        modal_price   REAL NOT NULL,

        source        TEXT NOT NULL,
        fetched_at    TEXT NOT NULL,
        source_name   TEXT NOT NULL,

        -- The brief's uniqueness rule, expressed on normalised keys so that
        -- two spellings of one mandi cannot become two rows. Variety and grade
        -- are part of the identity: one mandi genuinely lists several on a day.
        PRIMARY KEY (state_key, district, market_key, commodity_key, variety, grade, arrival_date)
      ) WITHOUT ROWID;

      -- The two shapes the request path actually asks for.
      CREATE INDEX IF NOT EXISTS idx_prices_commodity_market
        ON prices (commodity_key, market_key, arrival_date DESC);
      CREATE INDEX IF NOT EXISTS idx_prices_commodity_state
        ON prices (commodity_key, state_key, arrival_date DESC);
      -- Serves the market index used for mandi matching.
      CREATE INDEX IF NOT EXISTS idx_prices_market
        ON prices (market_key);
    `);
  }

  /**
   * Inserts or replaces records.
   *
   * Idempotent by construction: re-running the same fetch rewrites the same
   * primary keys with the same values. A later fetch of the same market-day
   * legitimately overwrites an earlier one, because upstream revises prices
   * during the day and the newer read is the better one.
   *
   * Runs in a single transaction so a partial write cannot leave the store
   * holding half a refresh cycle.
   */
  upsertMany(records: readonly PriceRecord[]): number {
    if (records.length === 0) return 0;

    const statement = this.db.prepare(`
      INSERT INTO prices (
        commodity_key, market_key, state_key,
        state, district, market, commodity, variety, grade, arrival_date,
        min_price, max_price, modal_price,
        source, fetched_at, source_name
      ) VALUES (
        @commodity_key, @market_key, @state_key,
        @state, @district, @market, @commodity, @variety, @grade, @arrival_date,
        @min_price, @max_price, @modal_price,
        @source, @fetched_at, @source_name
      )
      ON CONFLICT (state_key, district, market_key, commodity_key, variety, grade, arrival_date)
      DO UPDATE SET
        min_price   = excluded.min_price,
        max_price   = excluded.max_price,
        modal_price = excluded.modal_price,
        source      = excluded.source,
        fetched_at  = excluded.fetched_at,
        source_name = excluded.source_name,
        -- Keep the newest spelling for display, now that the key has collapsed
        -- the variants together.
        state       = excluded.state,
        district    = excluded.district,
        market      = excluded.market,
        commodity   = excluded.commodity
    `);

    const insertAll = this.db.transaction((batch: readonly PriceRecord[]) => {
      let written = 0;
      for (const r of batch) {
        statement.run({
          commodity_key: matchKey(r.commodity),
          market_key: matchKey(r.market),
          state_key: matchKey(r.state),
          state: r.state,
          district: r.district,
          market: r.market,
          commodity: r.commodity,
          variety: r.variety,
          grade: r.grade,
          arrival_date: r.arrivalDate,
          min_price: r.minPrice,
          max_price: r.maxPrice,
          modal_price: r.modalPrice,
          source: r.source,
          fetched_at: r.fetchedAt,
          source_name: r.sourceName,
        });
        written += 1;
      }
      return written;
    });

    return insertAll(records);
  }

  /**
   * Reads the newest stored records for a query, newest arrival date first.
   *
   * `source` is reported as stored rather than overwritten: a record that came
   * from the committed seed stays labelled `seed`, so the UI badge and the
   * spoken answer can be honest about where the number came from.
   */
  find(q: PriceQuery, limit = 20): PriceRecord[] {
    const commodityKey = matchKey(q.commodity);

    let sql = `SELECT * FROM prices WHERE commodity_key = @commodityKey`;
    const params: Record<string, string | number> = { commodityKey };

    if (q.market !== undefined) {
      sql += ` AND market_key = @marketKey`;
      params.marketKey = matchKey(q.market);
    }
    if (q.state !== undefined) {
      sql += ` AND state_key = @stateKey`;
      params.stateKey = matchKey(q.state);
    }

    sql += ` ORDER BY arrival_date DESC, fetched_at DESC LIMIT @limit`;
    params.limit = limit;

    const rows = this.db.prepare(sql).all(params) as StoredRow[];
    return rows.map(toPriceRecord);
  }

  /**
   * The newest record for a query, or null. Convenience for the request path,
   * which almost always wants exactly one price to speak.
   */
  findLatest(q: PriceQuery): PriceRecord | null {
    return this.find(q, 1)[0] ?? null;
  }

  /**
   * Markets in the same district that do hold data for a commodity.
   *
   * Backs the "no record at this mandi — shall I check a nearby one?" path, and
   * only ever offers a market that genuinely has a price to give.
   */
  nearbyMarketsWithData(
    commodity: string,
    district: string,
    excludeMarket: string,
    limit = 3,
  ): MarketRef[] {
    const rows = this.db
      .prepare(
        `SELECT market, district, state
           FROM prices
          WHERE commodity_key = @commodityKey
            AND district = @district
            AND market_key != @excludeKey
          GROUP BY market_key
          ORDER BY MAX(arrival_date) DESC
          LIMIT @limit`,
      )
      .all({
        commodityKey: matchKey(commodity),
        district,
        excludeKey: matchKey(excludeMarket),
        limit,
      }) as Array<{ market: string; district: string; state: string }>;

    return rows;
  }

  /**
   * Every known market, for the fuzzy mandi index.
   *
   * Built from stored data rather than a fixed list, so a market that appears
   * in a live refresh becomes matchable on the phone without a code change.
   */
  listMarkets(): MarketRef[] {
    return this.db
      .prepare(
        `SELECT market, district, state
           FROM prices
          GROUP BY market_key
          ORDER BY market`,
      )
      .all() as MarketRef[];
  }

  /**
   * The crops this market has prices for, most recent first.
   *
   * Added because the dead end it fixes is the commonest one on a real call:
   * a caller reached a mandi that had no onion, asked twice which crops it
   * *did* have, and was told both times that only a named crop can be looked
   * up. The data to answer was already in the store.
   */
  commoditiesAtMarket(market: string, limit = 12): Array<{ commodity: string; arrivalDate: string }> {
    return this.db
      .prepare(
        `SELECT commodity, MAX(arrival_date) AS arrivalDate
           FROM prices
          WHERE market_key = @marketKey
          GROUP BY commodity_key
          ORDER BY arrivalDate DESC, commodity
          LIMIT @limit`,
      )
      .all({ marketKey: matchKey(market), limit }) as Array<{
      commodity: string;
      arrivalDate: string;
    }>;
  }

  /**
   * Mandis that have a price for this crop, best price first.
   *
   * The question this answers was asked four times on one real call — "आपके
   * पास कौन कौन सी मंडी है?", "राजस्थान में कौन सी?", "थाने डिस्ट्रिक्ट में
   * दो-तीन बता सकती हैं?" — and refused every time, because the agent could
   * only look up a mandi the caller could already name. A farmer who does not
   * know which mandis report is exactly the farmer this service is for.
   *
   * Ordered by modal price descending, because a caller choosing between
   * mandis is choosing where to sell.
   */
  marketsWithCommodity(
    commodity: string,
    options: { state?: string; district?: string; limit?: number } = {},
  ): Array<MarketRef & { modalPrice: number; arrivalDate: string }> {
    const { state, district, limit = 5 } = options;

    return this.db
      .prepare(
        `SELECT market, district, state,
                MAX(arrival_date) AS arrivalDate,
                modal_price      AS modalPrice
           FROM prices
          WHERE commodity_key = @commodityKey
            AND (@stateKey    IS NULL OR state_key = @stateKey)
            AND (@districtKey IS NULL OR district  = @districtKey)
          GROUP BY market_key
          ORDER BY modalPrice DESC
          LIMIT @limit`,
      )
      .all({
        commodityKey: matchKey(commodity),
        stateKey: state === undefined ? null : matchKey(state),
        districtKey: district ?? null,
        limit,
      }) as Array<MarketRef & { modalPrice: number; arrivalDate: string }>;
  }

  /**
   * When the seed currently in the store was built.
   *
   * Seeded rows carry the seed file's `builtAt` as their `fetched_at`, so
   * this answers "which edition of the committed seed is loaded" and lets a
   * newer one be recognised on boot.
   */
  newestSeedBuiltAt(): string | null {
    const row = this.db
      .prepare(`SELECT MAX(fetched_at) AS newest FROM prices WHERE source = 'seed'`)
      .get() as { newest: string | null } | undefined;
    return row?.newest ?? null;
  }

  /**
   * Keys of every row that did not come from the seed.
   *
   * Used when a newer seed is applied over an existing store: those rows were
   * fetched from upstream and are at least as current as anything committed,
   * so the seed must not bury them.
   */
  nonSeedKeys(): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT state_key, district, market_key, commodity_key, variety, grade, arrival_date
           FROM prices
          WHERE source != 'seed'`,
      )
      .all() as Array<Record<string, string>>;

    return new Set(
      rows.map((r) =>
        [
          r.state_key,
          r.district,
          r.market_key,
          r.commodity_key,
          r.variety,
          r.grade,
          r.arrival_date,
        ].join('|'),
      ),
    );
  }

  /** The same key shape, for a record not yet stored. */
  static rowKey(r: PriceRecord): string {
    return [
      matchKey(r.state),
      r.district,
      matchKey(r.market),
      matchKey(r.commodity),
      r.variety,
      r.grade,
      r.arrivalDate,
    ].join('|');
  }

  /** Distinct commodities held, for diagnostics and the refresher's planning. */
  listCommodities(): string[] {
    const rows = this.db
      .prepare(`SELECT commodity FROM prices GROUP BY commodity_key ORDER BY commodity`)
      .all() as Array<{ commodity: string }>;
    return rows.map((r) => r.commodity);
  }

  get isEmpty(): boolean {
    return this.count() === 0;
  }

  count(): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM prices`).get() as { n: number };
    return row.n;
  }

  /** Freshness summary for /api/capabilities and the UI badge. */
  stats(): { records: number; markets: number; newestArrival: string | null; lastFetchedAt: string | null; predominantSource: Freshness | null } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS records,
                COUNT(DISTINCT market_key) AS markets,
                MAX(arrival_date) AS newestArrival,
                MAX(fetched_at) AS lastFetchedAt
           FROM prices`,
      )
      .get() as {
      records: number;
      markets: number;
      newestArrival: string | null;
      lastFetchedAt: string | null;
    };

    const sourceRow = this.db
      .prepare(
        `SELECT source FROM prices GROUP BY source ORDER BY COUNT(*) DESC LIMIT 1`,
      )
      .get() as { source: string } | undefined;

    return {
      ...row,
      predominantSource: (sourceRow?.source as Freshness | undefined) ?? null,
    };
  }

  /**
   * A filterable page of everything held, for the data browser.
   *
   * Exists so a caller, a judge, or whoever is debugging a bad call can see
   * what is actually answerable instead of guessing crop and mandi pairs.
   */
  browse(options: {
    q?: string;
    state?: string;
    commodity?: string;
    limit: number;
    offset: number;
  }): { total: number; rows: PriceRecord[] } {
    const where: string[] = [];
    const params: Record<string, string | number> = {
      limit: options.limit,
      offset: options.offset,
    };

    if (options.q !== undefined && options.q.trim() !== '') {
      // One box over the four fields a person would actually search by.
      where.push(
        `(market LIKE @q OR district LIKE @q OR state LIKE @q OR commodity LIKE @q)`,
      );
      params.q = `%${options.q.trim()}%`;
    }
    if (options.state !== undefined) {
      where.push(`state_key = @stateKey`);
      params.stateKey = matchKey(options.state);
    }
    if (options.commodity !== undefined) {
      where.push(`commodity_key = @commodityKey`);
      params.commodityKey = matchKey(options.commodity);
    }

    const clause = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`;

    const { n } = this.db
      .prepare(`SELECT COUNT(*) AS n FROM prices ${clause}`)
      .get(params) as { n: number };

    const rows = this.db
      .prepare(
        `SELECT * FROM prices ${clause}
          ORDER BY arrival_date DESC, state, market, commodity
          LIMIT @limit OFFSET @offset`,
      )
      .all(params) as StoredRow[];

    return { total: n, rows: rows.map(toPriceRecord) };
  }

  /** Headline counts, so the browser can say how much there is. */
  summary(): {
    records: number;
    markets: number;
    commodities: number;
    states: number;
    dates: string[];
    byState: Array<{ state: string; markets: number; records: number }>;
  } {
    const head = this.db
      .prepare(
        `SELECT COUNT(*) AS records,
                COUNT(DISTINCT market_key) AS markets,
                COUNT(DISTINCT commodity_key) AS commodities,
                COUNT(DISTINCT state_key) AS states
           FROM prices`,
      )
      .get() as { records: number; markets: number; commodities: number; states: number };

    const dates = (
      this.db
        .prepare(`SELECT DISTINCT arrival_date AS d FROM prices ORDER BY d DESC LIMIT 14`)
        .all() as Array<{ d: string }>
    ).map((r) => r.d);

    const byState = this.db
      .prepare(
        `SELECT state, COUNT(DISTINCT market_key) AS markets, COUNT(*) AS records
           FROM prices GROUP BY state_key ORDER BY records DESC`,
      )
      .all() as Array<{ state: string; markets: number; records: number }>;

    return { ...head, dates, byState };
  }

  close(): void {
    try {
      this.db.close();
    } catch (err) {
      this.options.logger.warn({ err }, 'error closing price store');
    }
  }
}

function toPriceRecord(row: StoredRow): PriceRecord {
  return {
    state: row.state,
    district: row.district,
    market: row.market,
    commodity: row.commodity,
    variety: row.variety,
    grade: row.grade,
    arrivalDate: row.arrival_date,
    minPrice: row.min_price,
    maxPrice: row.max_price,
    modalPrice: row.modal_price,
    unit: 'INR/quintal',
    // Trust what was stored: a seed row must keep saying it is a seed row.
    source: (row.source as Freshness) ?? 'cache',
    fetchedAt: row.fetched_at,
    sourceName: row.source_name,
  };
}
