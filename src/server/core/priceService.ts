/**
 * The request path — the single place that decides where a price comes from.
 *
 * Order, from the brief:
 *   1. hot cache (60s per query)                     → return
 *   2. store, if fetched within the refresh interval → return as `cache`
 *   3. live, through the breaker, then upsert        → return as `live`
 *   4. live failed or had nothing                    → store's newest, honestly
 *                                                       labelled `cache`/`seed`
 *
 * Every channel — web and phone — goes through here, which is what guarantees
 * the two never disagree about a price.
 *
 * Two deliberate properties:
 *
 *  - **An empty live result is not a failure.** Upstream holds only today, so
 *    "this mandi did not report today" is a normal answer. It still falls
 *    through to the store, because yesterday's real price with yesterday's date
 *    is far more useful to a farmer than silence.
 *  - **Live calls respect a budget.** The phone tool must answer inside 3s, so
 *    it passes the time it has left; if that is not enough for an 8s upstream
 *    call, the call is skipped rather than started and abandoned.
 */

import type { Logger } from 'pino';
import type { Freshness, PriceQuery, PriceRecord, PriceSource } from '../../shared/types.js';
import { HotCache } from '../cache/hotCache.js';
import { cacheKey } from '../sources/datagov.js';
import type { PriceStore } from '../sources/store.js';

/** How the answer was obtained. Drives the step log, metrics and the badge. */
export type ResolutionPath =
  | 'hot-cache'
  | 'store-fresh'
  | 'live'
  | 'store-fallback'
  | 'live-skipped-budget'
  /** The live call was still running when the budget ran out. */
  | 'live-timeout'
  | 'empty';

export interface PriceResult {
  records: PriceRecord[];
  /** Freshness of the records being returned; absent when there are none. */
  freshness: Freshness | null;
  path: ResolutionPath;
  /** Set when a live call was attempted and failed. Never shown to a caller. */
  upstreamError?: string;
  /** Wall-clock milliseconds spent resolving, for metrics. */
  elapsedMs: number;
}

export interface PriceServiceOptions {
  store: PriceStore;
  logger: Logger;
  /** Absent when no key is configured, or in DEMO_MODE. */
  live?: PriceSource | undefined;
  /** Stored records fetched more recently than this are served without a call. */
  refreshIntervalMin: number;
  hotCacheTtlMs?: number;
  /** Shortest window in which starting a live call is still worthwhile. */
  minLiveBudgetMs?: number;
  now?: () => number;
}

export interface ResolveOptions {
  /**
   * Milliseconds available for this resolution. The live tier is skipped when
   * what remains cannot plausibly fit an upstream round trip.
   */
  budgetMs?: number;
  /** Set by the refresher, which wants upstream and nothing else. */
  forceLive?: boolean;
}

/**
 * Relabels stored rows with the freshness they are being *delivered* with.
 *
 * The store records where a row originally came from, which is worth keeping:
 * a seeded row must go on identifying itself as seeded for its whole life. But
 * a row fetched from upstream two hours ago is no longer `live` when it is read
 * back from disk — it is `cache`. Passing the stored label straight through
 * would put a "Live" badge on stale data and imply a two-hour-old number is
 * this minute's, which is precisely the dishonesty the date-handling elsewhere
 * exists to prevent.
 *
 * So: `seed` stays `seed`, everything else served from disk becomes `cache`,
 * and only a fetch that just completed is allowed to call itself `live`.
 */
function asDelivered(records: readonly PriceRecord[]): PriceRecord[] {
  return records.map((r) => ({
    ...r,
    source: r.source === 'seed' ? ('seed' as const) : ('cache' as const),
  }));
}

/**
 * Returned instead of rows when the budget expired first. A distinct sentinel
 * rather than an empty array, because "upstream has nothing today" and "we
 * stopped waiting" lead to different answers.
 */
const TIMED_OUT = Symbol('live-timed-out');

export class PriceService {
  private readonly hot: HotCache<PriceResult>;
  private readonly now: () => number;
  private readonly minLiveBudgetMs: number;

  constructor(private readonly options: PriceServiceOptions) {
    this.hot = new HotCache<PriceResult>({ ttlMs: options.hotCacheTtlMs ?? 60_000 });
    this.now = options.now ?? Date.now;
    this.minLiveBudgetMs = options.minLiveBudgetMs ?? 1_500;
  }

  /** True when a live source is configured at all. */
  get liveEnabled(): boolean {
    return this.options.live !== undefined;
  }

  /**
   * Runs a live lookup under a hard deadline.
   *
   * The budget used to gate only whether a call was *started*: the await that
   * followed was unbounded, and the upstream client retries three times with
   * its own 8s per-attempt timeout. A real caller asking for onion in Pune
   * waited 9s, and another 16.9s, while the agent — which gives up at 8s —
   * said nothing at all. Dead air is the worst thing a phone line can do, so
   * the deadline is now enforced here.
   *
   * The fetch is deliberately not aborted. It is already in flight and its
   * result is still worth having: whatever it returns is written to the store
   * for the next caller. Only *waiting* for it is abandoned.
   */
  private async liveWithinBudget(
    live: PriceSource,
    q: PriceQuery,
    remainingMs: number,
  ): Promise<PriceRecord[] | typeof TIMED_OUT> {
    const fetchAndStore = async (): Promise<PriceRecord[]> => {
      const rows = await live.getPrices(q);
      if (rows.length > 0) this.options.store.upsertMany(rows);
      return rows;
    };

    // The refresher passes no budget, and a delay over 2^31-1 ms is clamped by
    // Node to 1ms — which would time out every background fetch instead of
    // none of them. An unbounded budget means "wait", so wait.
    if (!Number.isFinite(remainingMs)) return fetchAndStore();

    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), remainingMs);
    });

    const settled = fetchAndStore();
    // The race's loser is left running, so an eventual rejection would other-
    // wise be unhandled and crash the process.
    settled.catch(() => undefined);

    try {
      return await Promise.race([settled, deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Drops memoised answers. Called after a refresh writes new prices. */
  invalidateHotCache(): void {
    this.hot.clear();
  }

  async resolve(q: PriceQuery, opts: ResolveOptions = {}): Promise<PriceResult> {
    const startedAt = this.now();
    const key = cacheKey(q);

    // --- 1. hot cache ---
    if (opts.forceLive !== true) {
      const hit = this.hot.get(key);
      if (hit !== undefined) {
        return { ...hit, path: 'hot-cache', elapsedMs: this.now() - startedAt };
      }
    }

    // --- 2. store, if recently fetched ---
    const stored = this.options.store.find(q, 20);
    if (opts.forceLive !== true && stored.length > 0 && this.isFresh(stored[0])) {
      const delivered = asDelivered(stored);
      return this.remember(key, {
        records: delivered,
        freshness: delivered[0]?.source ?? 'cache',
        path: 'store-fresh',
        elapsedMs: this.now() - startedAt,
      });
    }

    // --- 3. live ---
    const live = this.options.live;
    if (live !== undefined) {
      const budget = opts.budgetMs;
      const spent = this.now() - startedAt;
      const remaining = budget === undefined ? Infinity : budget - spent;

      if (remaining < this.minLiveBudgetMs) {
        // Not enough time to be useful. Answer from what we hold rather than
        // starting a call the caller will never wait for.
        this.options.logger.debug({ remaining }, 'skipping live call: budget too small');
        return this.fallbackToStore(key, q, stored, startedAt, 'live-skipped-budget');
      }

      try {
        const fresh = await this.liveWithinBudget(live, q, remaining);
        if (fresh === TIMED_OUT) {
          // The budget ran out with the call still in flight. The caller is
          // waiting on a phone line, so answer from the store now and let the
          // fetch finish in the background — it still warms the store for
          // whoever asks next.
          this.options.logger.info(
            { commodity: q.commodity, market: q.market, budgetMs: budget },
            'live lookup exceeded the budget — answering from the store',
          );
          return this.fallbackToStore(key, q, stored, startedAt, 'live-timeout');
        }
        if (fresh.length > 0) {
          // Already written to the store by liveWithinBudget.
          return this.remember(key, {
            records: fresh,
            freshness: 'live',
            path: 'live',
            elapsedMs: this.now() - startedAt,
          });
        }
        // Upstream answered, and genuinely has nothing for this query today.
        // Fall through to whatever we stored on an earlier day.
        this.options.logger.debug(
          { commodity: q.commodity, market: q.market },
          'upstream had no rows for this query today',
        );
      } catch (err) {
        // Includes a refusal by the open breaker. Expected, not exceptional.
        const message = err instanceof Error ? err.message : 'upstream error';
        this.options.logger.warn(
          { commodity: q.commodity, market: q.market, err: message },
          'live lookup failed — falling back to the store',
        );
        return this.fallbackToStore(key, q, stored, startedAt, 'store-fallback', message);
      }
    }

    // --- 4. fall back ---
    return this.fallbackToStore(key, q, stored, startedAt, 'store-fallback');
  }

  /**
   * Answers from stored records.
   *
   * The freshness label is taken from the record itself, so a seeded row is
   * reported as `seed` and a previously-live row as `cache`. Lying here would
   * put a wrong badge on screen and, worse, imply a stale price is current.
   */
  private fallbackToStore(
    key: string,
    q: PriceQuery,
    alreadyRead: PriceRecord[],
    startedAt: number,
    path: ResolutionPath,
    upstreamError?: string,
  ): PriceResult {
    // `alreadyRead` was fetched before the live attempt; re-read only if the
    // first read came back empty, in case a concurrent refresh has since
    // written something.
    const records = asDelivered(
      alreadyRead.length > 0 ? alreadyRead : this.options.store.find(q, 20),
    );

    if (records.length === 0) {
      const result: PriceResult = {
        records: [],
        freshness: null,
        path: 'empty',
        elapsedMs: this.now() - startedAt,
        ...(upstreamError === undefined ? {} : { upstreamError }),
      };
      // Not cached: an empty answer should be retried promptly once the
      // refresher has run, not held for a minute.
      return result;
    }

    return this.remember(key, {
      records,
      freshness: records[0]?.source ?? 'cache',
      path,
      elapsedMs: this.now() - startedAt,
      ...(upstreamError === undefined ? {} : { upstreamError }),
    });
  }

  /** Current breaker-independent view of what the store holds, for readiness. */
  storeStats() {
    return this.options.store.stats();
  }

  /** Stored rows count as fresh while they are newer than a refresh cycle. */
  private isFresh(record: PriceRecord | undefined): boolean {
    if (record === undefined) return false;
    // Seeded rows are never "fresh": with a key configured we would rather
    // spend a call and get today's real price than serve a committed file.
    if (record.source === 'seed' && this.liveEnabled) return false;

    const fetchedAt = Date.parse(record.fetchedAt);
    if (Number.isNaN(fetchedAt)) return false;

    const ageMs = this.now() - fetchedAt;
    return ageMs >= 0 && ageMs < this.options.refreshIntervalMin * 60_000;
  }

  private remember(key: string, result: PriceResult): PriceResult {
    this.hot.set(key, result);
    return result;
  }
}
