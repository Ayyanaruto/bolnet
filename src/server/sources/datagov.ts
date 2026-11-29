/**
 * The live source: data.gov.in's Agmarknet daily mandi price resource.
 *
 * Every behaviour handled here was verified against real responses on
 * 2026-11-28 and is written down in docs/data-source.md. Two of them shape this
 * file completely:
 *
 *  1. **Filters are tokenised OR matches.** Asking for market `APMC Pune`
 *     returns 2,354 rows from 153 markets across 7 states, because they all
 *     share the `APMC` token — and `records[0]` is a different mandi entirely.
 *     So this source never filters by market upstream, and re-checks every row
 *     it is handed before letting it out. Serving an unchecked row would mean
 *     speaking a Gujarat price to a farmer asking about Pune.
 *
 *  2. **The feed holds only today.** There is no history to query; history is
 *     something the store accumulates. So this source is a "what is true now"
 *     source, and an empty result means "this mandi did not report today",
 *     which is different from a failure.
 */

import { z } from 'zod';
import type { Logger } from 'pino';
import type { PriceQuery, PriceRecord, PriceSource } from '../../shared/types.js';
import {
  checkPrices,
  clean,
  matchKey,
  parseArrivalDate,
  type RejectReason,
} from '../normalize.js';
import { CircuitBreaker } from './breaker.js';
import { InFlightMap } from './dedupe.js';

export const SOURCE_NAME = 'data.gov.in (Agmarknet)';

/**
 * One upstream row. Prices are `z.coerce.number()` because the feed returns
 * them as both JSON numbers and numeric strings depending on the row.
 */
const UpstreamRow = z.object({
  state: z.string(),
  district: z.string(),
  market: z.string(),
  commodity: z.string(),
  variety: z.string(),
  grade: z.string(),
  arrival_date: z.string(),
  min_price: z.coerce.number(),
  max_price: z.coerce.number(),
  modal_price: z.coerce.number(),
});

/**
 * The response envelope. `records` is tolerated as missing so an upstream
 * change of shape degrades to "no records" rather than throwing — the store
 * will answer instead.
 */
const UpstreamResponse = z.object({
  status: z.string().optional(),
  total: z.coerce.number().optional(),
  count: z.coerce.number().optional(),
  records: z.array(z.unknown()).optional(),
});

/** Counts of why rows were dropped, surfaced for logs and metrics. */
export interface FetchDiagnostics {
  received: number;
  kept: number;
  /** Rows dropped because the tokenised filter returned a different entity. */
  wrongEntity: number;
  /** Rows dropped because they failed zod validation. */
  malformed: number;
  /** Rows dropped because the date could not be parsed. */
  badDate: number;
  /** Rows dropped by the plausibility check, by reason. */
  implausible: Partial<Record<RejectReason, number>>;
}

export interface DataGovOptions {
  apiKey: string;
  resourceId: string;
  logger: Logger;
  /** Overridable for tests; defaults to the real endpoint. */
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  /** Rows requested per call. Today's feed is ~10k rows nationally. */
  limit?: number;
  breaker?: CircuitBreaker;
  fetchImpl?: typeof fetch;
  /** Injectable for deterministic backoff in tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** A retryable upstream failure, as opposed to a permanent one. */
class TransientUpstreamError extends Error {
  /**
   * Set when upstream asked us to slow down. Rate limiting needs a far longer
   * pause than a 500 does, and retrying it quickly is actively harmful.
   */
  constructor(
    message: string,
    public readonly rateLimited = false,
    public readonly retryAfterMs: number | null = null,
  ) {
    super(message);
  }
}

/**
 * Backoff base for ordinary transient faults, and for rate limiting.
 *
 * data.gov.in really does return 429 during a refresh cycle (observed while
 * pulling 30 crops), and its rate-limit headers are placeholders —
 * `X-Ratelimit-Limit: -1`, `X-Ratelimit-Remaining: 0` on every response,
 * including successful ones — so there is nothing to read and the only safe
 * response is to wait substantially longer than for a server error.
 */
const BACKOFF_BASE_MS = 250;
const RATE_LIMIT_BACKOFF_BASE_MS = 2_000;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class DataGovSource implements PriceSource {
  readonly name = SOURCE_NAME;

  private readonly breaker: CircuitBreaker;
  private readonly inFlight = new InFlightMap<PriceRecord[]>();
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly limit: number;

  private lastDiagnostics: FetchDiagnostics | null = null;

  constructor(private readonly options: DataGovOptions) {
    this.breaker = options.breaker ?? new CircuitBreaker({ threshold: 3, resetMs: 60_000 });
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.baseUrl = options.baseUrl ?? 'https://api.data.gov.in/resource';
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.limit = options.limit ?? 1_000;
  }

  get breakerState() {
    return this.breaker.state;
  }

  get diagnostics(): FetchDiagnostics | null {
    return this.lastDiagnostics;
  }

  /**
   * Fetches live prices for a query.
   *
   * Identical concurrent queries share one upstream call, and the breaker can
   * refuse the call outright — both errors propagate so the caller can fall
   * back to the store rather than this source inventing an empty result that
   * would be indistinguishable from "the mandi did not report".
   */
  async getPrices(q: PriceQuery): Promise<PriceRecord[]> {
    const key = cacheKey(q);
    return this.inFlight.run(key, () => this.breaker.run(() => this.fetchWithRetries(q)));
  }

  /**
   * Every row upstream holds right now, paged.
   *
   * `getPrices` must filter by commodity, and that shape quietly caps what
   * this service can know: the refresher looped the top 30 crops in one
   * state, so the store held 10,862 of the 14,912 rows upstream had for the
   * same day. A caller asking about the other 4,050 was told, truthfully but
   * uselessly, that no price had come in.
   *
   * Mandis also report through the day rather than at one moment, so the
   * day's set keeps growing after the first fetch. Sweeping it unfiltered is
   * both cheaper and more complete: about fifteen requests covers everything,
   * against thirty that covered two thirds.
   */
  async getAll(options: { maxPages?: number; spacingMs?: number } = {}): Promise<PriceRecord[]> {
    const maxPages = options.maxPages ?? 40;
    const spacingMs = options.spacingMs ?? 1_500;

    const all: PriceRecord[] = [];
    for (let page = 0; page < maxPages; page += 1) {
      const offset = page * this.limit;
      if (page > 0) await this.sleep(spacingMs);

      const rows = await this.breaker.run(() => this.fetchWithRetries(undefined, offset));
      all.push(...rows);

      // A short page is the last page.
      if (rows.length < this.limit) break;
    }

    return all;
  }

  private async fetchWithRetries(q: PriceQuery | undefined, offset?: number): Promise<PriceRecord[]> {
    let lastError: unknown;
    let waitMs = 0;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (attempt > 0) {
        // Exponential backoff with jitter: a herd of callers that failed
        // together must not retry together.
        await this.sleep(waitMs + Math.floor(this.random() * 250));
      }

      try {
        return await this.fetchOnce(q, offset);
      } catch (err) {
        lastError = err;
        // A bad key or a retired resource will fail identically forever;
        // retrying burns the breaker's budget and delays the caller for
        // nothing. Only transient faults are worth another attempt.
        if (!(err instanceof TransientUpstreamError)) throw err;

        const base = err.rateLimited ? RATE_LIMIT_BACKOFF_BASE_MS : BACKOFF_BASE_MS;
        waitMs = err.retryAfterMs ?? base * 2 ** attempt;

        this.options.logger.warn(
          {
            attempt: attempt + 1,
            err: err.message,
            rateLimited: err.rateLimited,
            nextWaitMs: waitMs,
          },
          'upstream attempt failed, will retry',
        );
      }
    }

    throw lastError instanceof Error ? lastError : new Error('upstream failed');
  }

  private async fetchOnce(q: PriceQuery | undefined, offset?: number): Promise<PriceRecord[]> {
    const url = this.buildUrl(q, offset);

    // AbortSignal.timeout gives the whole request a hard ceiling, including
    // the time spent reading a slow body.
    const controller = AbortSignal.timeout(this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        signal: controller,
        headers: { accept: 'application/json' },
      });
    } catch (err) {
      // Network errors and timeouts are both worth retrying.
      //
      // Node collapses every connection-level failure into the single word
      // "fetch failed" and hides the real reason on `cause`. Production spent
      // seven hours reporting "fetch failed: fetch failed" on every cycle,
      // which says nothing about whether the host was refusing us, timing us
      // out, or failing TLS. The cause is unwrapped here so the next outage
      // is diagnosable from the logs instead of by guesswork.
      const cause = err instanceof Error ? (err.cause as { code?: string; message?: string } | undefined) : undefined;
      const detail = [
        err instanceof Error ? err.message : 'fetch failed',
        cause?.code,
        cause?.message,
      ]
        .filter((part) => part !== undefined && part !== '')
        .join(' / ');

      throw new TransientUpstreamError(`fetch failed: ${detail}`);
    }

    if (!response.ok) {
      const message = `upstream HTTP ${response.status}`;

      if (response.status === 429) {
        // Honour Retry-After when sent. data.gov.in does not send it today,
        // but obeying it costs nothing and is the only correct behaviour if
        // it ever starts.
        const header = response.headers.get('retry-after');
        const seconds = header === null ? Number.NaN : Number(header);
        const retryAfterMs = Number.isFinite(seconds) ? seconds * 1_000 : null;
        throw new TransientUpstreamError(message, true, retryAfterMs);
      }

      if (response.status >= 500) throw new TransientUpstreamError(message);
      throw new Error(message);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      // A truncated body is a transport problem, so retry it.
      throw new TransientUpstreamError('upstream returned unparseable JSON');
    }

    const envelope = UpstreamResponse.safeParse(payload);
    if (!envelope.success) {
      // Shape changed in a way we cannot read at all. Not retryable, and the
      // store will answer instead.
      throw new Error('upstream response did not match the expected envelope');
    }

    return this.normalizeRows(envelope.data.records ?? [], q);
  }

  /**
   * Turns raw rows into `PriceRecord`s, dropping anything we must not speak.
   *
   * This is the correctness gate for the whole live path. Rows are discarded,
   * never repaired: a guessed value spoken as an official price is worse than
   * no answer.
   */
  private normalizeRows(rows: unknown[], q: PriceQuery | undefined): PriceRecord[] {
    const fetchedAt = new Date().toISOString();
    const diagnostics: FetchDiagnostics = {
      received: rows.length,
      kept: 0,
      wrongEntity: 0,
      malformed: 0,
      badDate: 0,
      implausible: {},
    };

    // A sweep has nothing to match against: it wants every row upstream
    // served, and the entity checks below exist only to catch the OR-matching
    // that a *filtered* query provokes.
    const wantCommodity = q === undefined ? null : matchKey(q.commodity);
    const wantMarket = q?.market === undefined ? null : matchKey(q.market);
    const wantState = q?.state === undefined ? null : matchKey(q.state);

    const out: PriceRecord[] = [];

    for (const raw of rows) {
      const parsed = UpstreamRow.safeParse(raw);
      if (!parsed.success) {
        diagnostics.malformed += 1;
        continue;
      }
      const row = parsed.data;

      // --- the tokenised-filter defence ---
      // Upstream matched these rows loosely; only exact entities may be served.
      if (wantCommodity !== null && matchKey(row.commodity) !== wantCommodity) {
        diagnostics.wrongEntity += 1;
        continue;
      }
      if (wantMarket !== null && matchKey(row.market) !== wantMarket) {
        diagnostics.wrongEntity += 1;
        continue;
      }
      if (wantState !== null && matchKey(row.state) !== wantState) {
        diagnostics.wrongEntity += 1;
        continue;
      }

      const arrivalDate = parseArrivalDate(row.arrival_date);
      if (arrivalDate === null) {
        diagnostics.badDate += 1;
        continue;
      }

      const prices = {
        minPrice: row.min_price,
        maxPrice: row.max_price,
        modalPrice: row.modal_price,
      };
      const reject = checkPrices(prices);
      if (reject !== null) {
        diagnostics.implausible[reject] = (diagnostics.implausible[reject] ?? 0) + 1;
        continue;
      }

      out.push({
        state: clean(row.state),
        district: clean(row.district),
        market: clean(row.market),
        commodity: clean(row.commodity),
        variety: clean(row.variety),
        grade: clean(row.grade),
        arrivalDate,
        ...prices,
        unit: 'INR/quintal',
        source: 'live',
        fetchedAt,
        sourceName: SOURCE_NAME,
      });
    }

    diagnostics.kept = out.length;
    this.lastDiagnostics = diagnostics;

    const dropped = diagnostics.received - diagnostics.kept;
    if (dropped > 0) {
      this.options.logger.debug(
        {
          commodity: q?.commodity ?? '(sweep)',
          market: q?.market,
          ...diagnostics,
        },
        'dropped upstream rows',
      );
    }

    // Newest first, so callers can take the latest without re-sorting.
    out.sort((a, b) => b.arrivalDate.localeCompare(a.arrivalDate));
    return out;
  }

  /**
   * Builds the request URL.
   *
   * Deliberately filters by commodity and state only. Market is matched in our
   * own code, because an upstream market filter widens the result to every
   * mandi sharing a token rather than narrowing it.
   */
  private buildUrl(q: PriceQuery | undefined, offset?: number): string {
    const url = new URL(`${this.baseUrl}/${this.options.resourceId}`);
    url.searchParams.set('api-key', this.options.apiKey);
    url.searchParams.set('format', 'json');
    url.searchParams.set('limit', String(this.limit));

    // No query means the full sweep: every row, paged, unfiltered.
    if (q !== undefined) {
      url.searchParams.set('filters[commodity]', clean(q.commodity));
      if (q.state !== undefined) url.searchParams.set('filters[state]', clean(q.state));
    }
    if (offset !== undefined && offset > 0) url.searchParams.set('offset', String(offset));

    return url.toString();
  }
}

/** Stable key for caching and de-duplication. */
export function cacheKey(q: PriceQuery): string {
  return [matchKey(q.commodity), q.market ? matchKey(q.market) : '*', q.state ? matchKey(q.state) : '*'].join(
    '|',
  );
}
