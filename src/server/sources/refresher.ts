/**
 * Background refresher.
 *
 * Upstream publishes one day at a time and overwrites itself, so this job is
 * what turns a disposable snapshot into the history the store serves from. Run
 * daily for a week and the store holds a week; a mandi that stops reporting
 * keeps its last real price, with its real date.
 *
 * It is deliberately unhurried. Prices update roughly once a day upstream, so
 * there is nothing to win by hammering it: crops are pulled sequentially with a
 * pause between calls, and a cycle is skipped entirely while the breaker is
 * open.
 */

import type { Logger } from 'pino';
import type { PriceStore } from './store.js';
import type { PriceSource } from '../../shared/types.js';
import { CircuitBreaker } from './breaker.js';

export interface RefresherOptions {
  store: PriceStore;
  live: PriceSource;
  logger: Logger;
  /** Canonical commodity names to keep warm, in priority order. */
  commodities: readonly string[];
  /** States to pull, from REFRESH_STATES. */
  states: readonly string[];
  intervalMin: number;
  /**
   * Pause between upstream calls.
   *
   * 1.5s rather than something brisk because data.gov.in really does answer
   * 429 when 30 crops are pulled back to back — observed cutting a cycle short
   * after 13 queries. The feed updates about once a day, so a cycle taking a
   * minute costs nothing and keeps us a well-behaved client.
   */
  delayMs?: number;
  /** Ceiling for the adaptive slowdown after upstream pushes back. */
  maxDelayMs?: number;
  breaker?: CircuitBreaker;
  /** Called after a cycle writes rows, so memoised answers are dropped. */
  onCycleComplete?: () => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface CycleReport {
  startedAt: string;
  durationMs: number;
  queries: number;
  recordsWritten: number;
  failures: number;
  skippedForBreaker: boolean;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class Refresher {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  private lastReport: CycleReport | null = null;

  private readonly sleep: (ms: number) => Promise<void>;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;

  constructor(private readonly options: RefresherOptions) {
    this.sleep = options.sleep ?? defaultSleep;
    this.baseDelayMs = options.delayMs ?? 1_500;
    this.maxDelayMs = options.maxDelayMs ?? 10_000;
  }

  get lastRefreshAt(): string | null {
    return this.lastReport?.startedAt ?? null;
  }

  get lastCycle(): CycleReport | null {
    return this.lastReport;
  }

  /**
   * Runs a cycle now, then every interval.
   *
   * The first cycle is not awaited: readiness must not wait on upstream, since
   * the store and seed can already answer callers.
   */
  start(): void {
    void this.runCycle();
    this.timer = setInterval(
      () => void this.runCycle(),
      this.options.intervalMin * 60_000,
    );
    // Never hold the process open for a refresh; shutdown owns the lifecycle.
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // Let an in-flight cycle finish its current write so the store is never
    // left mid-transaction.
    while (this.running) await defaultSleep(25);
  }

  /** One pass over the configured crops and states. */
  async runCycle(): Promise<CycleReport> {
    const startedAt = new Date().toISOString();
    const begun = Date.now();

    if (this.running) {
      // A slow cycle overlapping the next tick would double upstream load.
      this.options.logger.debug('refresh cycle already running — skipping this tick');
      return {
        startedAt,
        durationMs: 0,
        queries: 0,
        recordsWritten: 0,
        failures: 0,
        skippedForBreaker: false,
      };
    }

    const breaker = this.options.breaker;
    if (breaker !== undefined && breaker.isOpen) {
      this.options.logger.info('breaker open — skipping refresh cycle');
      const report: CycleReport = {
        startedAt,
        durationMs: 0,
        queries: 0,
        recordsWritten: 0,
        failures: 0,
        skippedForBreaker: true,
      };
      this.lastReport = report;
      return report;
    }

    this.running = true;
    let queries = 0;
    let recordsWritten = 0;
    let failures = 0;
    // Adaptive spacing: upstream pushing back is information, so the rest of
    // the cycle slows down instead of repeating the mistake 17 more times.
    let delayMs = this.baseDelayMs;

    try {
      // One unfiltered sweep first, which is both cheaper and far more
      // complete than the per-crop loop below: about fifteen requests brings
      // back every row upstream holds, where thirty filtered ones brought
      // back two thirds of them. Mandis also report through the day, so the
      // day's set keeps growing long after the first fetch.
      if (this.options.live.getAll !== undefined) {
        queries += 1;
        try {
          const everything = await this.options.live.getAll({ spacingMs: delayMs });
          recordsWritten += this.options.store.upsertMany(everything);
          this.options.logger.info(
            { rows: everything.length },
            'full sweep complete',
          );
        } catch (err) {
          failures += 1;
          this.options.logger.warn(
            { err: err instanceof Error ? err.message : err },
            'full sweep failed — falling back to the per-crop pass',
          );
        }
      }

      for (const state of this.options.states) {
        for (const commodity of this.options.commodities) {
          if (this.stopped) break;
          // Once the breaker trips mid-cycle there is no point continuing:
          // every remaining call would be refused anyway.
          if (breaker !== undefined && breaker.isOpen) {
            this.options.logger.info(
              { queries },
              'breaker opened mid-cycle — abandoning the rest',
            );
            break;
          }

          queries += 1;
          try {
            const records = await this.options.live.getPrices({ commodity, state });
            if (records.length > 0) {
              recordsWritten += this.options.store.upsertMany(records);
            }
            // Earned back gradually, so one blip does not slow the cycle down
            // permanently.
            delayMs = Math.max(this.baseDelayMs, Math.floor(delayMs * 0.8));
          } catch (err) {
            failures += 1;
            delayMs = Math.min(this.maxDelayMs, delayMs * 2);
            this.options.logger.warn(
              {
                commodity,
                state,
                err: err instanceof Error ? err.message : err,
                nextDelayMs: delayMs,
              },
              'refresh query failed',
            );
          }

          await this.sleep(delayMs);
        }
      }
    } finally {
      this.running = false;
    }

    const report: CycleReport = {
      startedAt,
      durationMs: Date.now() - begun,
      queries,
      recordsWritten,
      failures,
      skippedForBreaker: false,
    };
    this.lastReport = report;

    this.options.logger.info(
      {
        queries,
        recordsWritten,
        failures,
        durationMs: report.durationMs,
        storedRecords: this.options.store.count(),
        storedMarkets: this.options.store.stats().markets,
      },
      'refresh cycle complete',
    );

    if (recordsWritten > 0) this.options.onCycleComplete?.();
    return report;
  }
}
