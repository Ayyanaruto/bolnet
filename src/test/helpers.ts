/**
 * Shared test fixtures. Not imported by any production path.
 */

import { pino, type Logger } from 'pino';
import type { PriceRecord } from '../shared/types.js';

export function silentLogger(): Logger {
  return pino({ level: 'silent' });
}

/** A valid record, overridable field by field. */
export function makeRecord(overrides: Partial<PriceRecord> = {}): PriceRecord {
  return {
    state: 'Maharashtra',
    district: 'Nashik',
    market: 'Lasalgaon',
    commodity: 'Onion',
    variety: 'Red',
    grade: 'FAQ',
    arrivalDate: '2026-11-28',
    minPrice: 1200,
    maxPrice: 2100,
    modalPrice: 1850,
    unit: 'INR/quintal',
    source: 'live',
    fetchedAt: '2026-11-28T06:00:00.000Z',
    sourceName: 'data.gov.in (Agmarknet)',
    ...overrides,
  };
}

/** One upstream row in the real snake_case shape, with DD/MM/YYYY dates. */
export function makeUpstreamRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    state: 'Maharashtra',
    district: 'Nashik',
    market: 'Lasalgaon',
    commodity: 'Onion',
    variety: 'Red',
    grade: 'FAQ',
    arrival_date: '28/11/2026',
    min_price: 1200,
    max_price: 2100,
    modal_price: 1850,
    ...overrides,
  };
}

/** Builds a `fetch` stand-in returning one upstream payload, counting calls. */
export function stubFetch(
  rows: Array<Record<string, unknown>>,
  init: { status?: number; total?: number } = {},
) {
  const calls: string[] = [];
  const impl = (async (url: string | URL) => {
    calls.push(String(url));
    const status = init.status ?? 200;
    return new Response(
      JSON.stringify({ status: 'ok', total: init.total ?? rows.length, records: rows }),
      { status, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  return { impl, calls };
}

/** A clock you can move by hand, for TTLs and breaker recovery. */
export function fakeClock(startMs = 1_700_000_000_000) {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}
