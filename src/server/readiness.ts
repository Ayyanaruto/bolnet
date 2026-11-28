/**
 * Readiness tracking.
 *
 * Liveness ("the process is up") and readiness ("the process can answer a
 * caller") are genuinely different questions, and conflating them is how a
 * container ends up taking traffic before its data is loaded.
 *
 * Checks are registered rather than hard-coded so that each phase can add its
 * own — the store, the seed load, the market index — without this file growing
 * knowledge of them. A check that was never registered is never silently
 * reported as passing.
 */

export interface CheckResult {
  name: string;
  ok: boolean;
  /** Short, non-sensitive explanation shown in the /api/ready body. */
  detail?: string;
}

type CheckFn = () => CheckResult | Promise<CheckResult>;

export class Readiness {
  private readonly checks = new Map<string, CheckFn>();

  register(name: string, fn: CheckFn): void {
    this.checks.set(name, fn);
  }

  async evaluate(): Promise<{ ready: boolean; checks: CheckResult[] }> {
    const results = await Promise.all(
      [...this.checks.entries()].map(async ([name, fn]): Promise<CheckResult> => {
        try {
          return await fn();
        } catch (err) {
          // A check that throws is a failed check, not a failed request.
          return {
            name,
            ok: false,
            detail: err instanceof Error ? err.message : 'check threw',
          };
        }
      }),
    );

    return { ready: results.every((r) => r.ok), checks: results };
  }
}
