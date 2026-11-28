/**
 * In-flight request de-duplication.
 *
 * Two farmers asking for onion at the same mandi in the same second should cost
 * upstream one request, not two. This also protects the retry budget: without
 * it, a slow upstream plus a dozen waiting callers turns into a dozen parallel
 * retry storms against a service that is already struggling.
 */

export class InFlightMap<T> {
  private readonly inFlight = new Map<string, Promise<T>>();

  /**
   * Runs `fn` for `key`, or joins the call already running for that key.
   *
   * The entry is removed in a `finally` so a rejected call does not poison the
   * key — the next caller gets a fresh attempt rather than the cached failure.
   */
  async run(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing !== undefined) return existing;

    // Start the call, then register it synchronously: nothing may await between
    // these two statements, or a concurrent caller could slip past the check
    // above and start a second upstream request.
    const promise = (async () => fn())().finally(() => {
      this.inFlight.delete(key);
    });

    this.inFlight.set(key, promise);
    return promise;
  }

  /** How many distinct calls are currently outstanding. For metrics. */
  get size(): number {
    return this.inFlight.size;
  }
}
