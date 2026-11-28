/**
 * A small circuit breaker.
 *
 * Hand-written rather than pulled in (opossum would do) for one reason that
 * matters more than the line count: the clock is injectable, so the test for
 * "the breaker closes again after 60 seconds" runs in microseconds instead of
 * sleeping for a minute. A breaker whose recovery path is too slow to test is a
 * breaker whose recovery path goes untested.
 *
 * States:
 *   closed    — calls pass through; consecutive failures are counted.
 *   open      — calls are refused immediately; the store answers instead.
 *   half-open — one trial call is allowed; success closes, failure re-opens.
 */

export type BreakerState = 'closed' | 'open' | 'half-open';

export interface BreakerOptions {
  /** Consecutive failures that trip the breaker. */
  threshold?: number;
  /** How long to stay open before allowing a trial call. */
  resetMs?: number;
  /** Injectable clock, so recovery is testable without waiting. */
  now?: () => number;
}

/** Thrown instead of calling upstream while the breaker is open. */
export class BreakerOpenError extends Error {
  constructor(public readonly retryAfterMs: number) {
    super('circuit breaker is open');
    this.name = 'BreakerOpenError';
  }
}

export class CircuitBreaker {
  private failures = 0;
  private openedAt: number | null = null;
  private trialInFlight = false;

  private readonly threshold: number;
  private readonly resetMs: number;
  private readonly now: () => number;

  constructor(options: BreakerOptions = {}) {
    this.threshold = options.threshold ?? 3;
    this.resetMs = options.resetMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  get state(): BreakerState {
    if (this.openedAt === null) return 'closed';
    if (this.now() - this.openedAt >= this.resetMs) return 'half-open';
    return 'open';
  }

  /** True when a call would be refused, so callers can skip work entirely. */
  get isOpen(): boolean {
    return this.state === 'open';
  }

  /**
   * Runs `fn` unless the breaker is open.
   *
   * In half-open only one trial is admitted; concurrent callers are refused so
   * a burst of waiting requests cannot all hammer a recovering upstream.
   */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const state = this.state;

    if (state === 'open') {
      const elapsed = this.now() - (this.openedAt ?? 0);
      throw new BreakerOpenError(Math.max(0, this.resetMs - elapsed));
    }

    if (state === 'half-open') {
      if (this.trialInFlight) throw new BreakerOpenError(0);
      this.trialInFlight = true;
    }

    try {
      const result = await fn();
      this.onSuccess();
      return result;
    } catch (err) {
      this.onFailure();
      throw err;
    } finally {
      this.trialInFlight = false;
    }
  }

  private onSuccess(): void {
    this.failures = 0;
    this.openedAt = null;
  }

  private onFailure(): void {
    this.failures += 1;
    if (this.failures >= this.threshold) {
      // Re-stamp on every failure at or past the threshold, so a failing trial
      // call in half-open starts a fresh cool-off rather than immediately
      // admitting another.
      this.openedAt = this.now();
    }
  }

  /** Current failure streak, for logs and metrics. */
  get consecutiveFailures(): number {
    return this.failures;
  }

  /** Test and admin hook: forget all state. */
  reset(): void {
    this.failures = 0;
    this.openedAt = null;
    this.trialInFlight = false;
  }
}
