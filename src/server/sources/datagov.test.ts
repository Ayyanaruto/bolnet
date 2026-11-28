import { describe, expect, it } from 'vitest';
import { DataGovSource } from './datagov.js';
import { CircuitBreaker } from './breaker.js';
import { makeUpstreamRow, silentLogger, stubFetch } from '../../test/helpers.js';

function source(
  rows: Array<Record<string, unknown>>,
  overrides: Partial<Parameters<typeof makeSource>[1]> = {},
) {
  return makeSource(rows, overrides);
}

function makeSource(
  rows: Array<Record<string, unknown>>,
  overrides: Record<string, unknown> = {},
) {
  const { impl, calls } = stubFetch(rows);
  const src = new DataGovSource({
    apiKey: 'test-key',
    resourceId: 'test-resource',
    logger: silentLogger(),
    fetchImpl: impl,
    sleep: async () => undefined,
    random: () => 0,
    ...overrides,
  });
  return { src, calls };
}

describe('DataGovSource normalisation', () => {
  it('maps the real upstream shape onto PriceRecord', async () => {
    const { src } = source([makeUpstreamRow()]);
    const [record] = await src.getPrices({ commodity: 'Onion' });

    expect(record).toMatchObject({
      state: 'Maharashtra',
      market: 'Lasalgaon',
      commodity: 'Onion',
      arrivalDate: '2026-11-28',
      minPrice: 1200,
      maxPrice: 2100,
      modalPrice: 1850,
      unit: 'INR/quintal',
      source: 'live',
      sourceName: 'data.gov.in (Agmarknet)',
    });
    expect(record?.fetchedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('coerces prices that arrive as strings', async () => {
    const { src } = source([
      makeUpstreamRow({ min_price: '1200', max_price: '2100.5', modal_price: '1850' }),
    ]);
    const [record] = await src.getPrices({ commodity: 'Onion' });
    expect(record?.maxPrice).toBe(2100.5);
  });

  it('cleans the trailing spaces upstream sends', async () => {
    const { src } = source([makeUpstreamRow({ market: 'APMC Shrirampur ' })]);
    const [record] = await src.getPrices({ commodity: 'Onion' });
    expect(record?.market).toBe('APMC Shrirampur');
  });
});

describe('DataGovSource guards against tokenised filters', () => {
  it('drops the unrelated markets a market query drags in', async () => {
    // Exactly what the live API returns for filters[market]=APMC Pune.
    const { src } = source([
      makeUpstreamRow({ market: 'Pune(Moshi)', state: 'Maharashtra' }),
      makeUpstreamRow({ market: 'Fatehabad APMC', state: 'Haryana' }),
      makeUpstreamRow({ market: 'Morbi APMC', state: 'Gujarat' }),
      makeUpstreamRow({ market: 'APMC Pune', state: 'Maharashtra' }),
    ]);

    const records = await src.getPrices({ commodity: 'Onion', market: 'APMC Pune' });

    // Only the mandi actually asked for may be served. Serving records[0]
    // would have spoken a Pune(Moshi) price for a Pune request.
    expect(records).toHaveLength(1);
    expect(records[0]?.market).toBe('APMC Pune');
    expect(src.diagnostics?.wrongEntity).toBe(3);
  });

  it('drops commodities that merely share a token', async () => {
    const { src } = source([
      makeUpstreamRow({ commodity: 'Bengal Gram(Gram)(Whole)' }),
      makeUpstreamRow({ commodity: 'Black Gram(Urd Beans)(Whole)' }),
      makeUpstreamRow({ commodity: 'Green Gram Dal(Moong Dal)' }),
    ]);

    const records = await src.getPrices({ commodity: 'Bengal Gram(Gram)(Whole)' });
    expect(records).toHaveLength(1);
    expect(records[0]?.commodity).toBe('Bengal Gram(Gram)(Whole)');
  });

  it('drops rows from the wrong state', async () => {
    const { src } = source([
      makeUpstreamRow({ state: 'Maharashtra' }),
      makeUpstreamRow({ state: 'Gujarat' }),
    ]);
    const records = await src.getPrices({ commodity: 'Onion', state: 'Maharashtra' });
    expect(records).toHaveLength(1);
    expect(records[0]?.state).toBe('Maharashtra');
  });

  it('never sends a market filter upstream', async () => {
    const { src, calls } = source([makeUpstreamRow()]);
    await src.getPrices({ commodity: 'Onion', market: 'Lasalgaon', state: 'Maharashtra' });

    const url = calls[0] ?? '';
    expect(url).toContain('filters%5Bcommodity%5D=Onion');
    expect(url).toContain('filters%5Bstate%5D=Maharashtra');
    // A market filter would widen the result to every mandi sharing a token.
    expect(url).not.toContain('filters%5Bmarket%5D');
  });
});

describe('DataGovSource drops rows it must not speak', () => {
  it('skips implausible prices the official feed publishes', async () => {
    const { src } = source([
      makeUpstreamRow({ market: 'Good Mandi' }),
      makeUpstreamRow({ market: 'Rania APMC', min_price: 0.12, max_price: 0.12, modal_price: 0.12 }),
    ]);

    const records = await src.getPrices({ commodity: 'Onion' });
    expect(records).toHaveLength(1);
    expect(records[0]?.market).toBe('Good Mandi');
    expect(src.diagnostics?.implausible.below_floor).toBe(1);
  });

  it('skips rows with an unreadable date rather than guessing one', async () => {
    const { src } = source([makeUpstreamRow({ arrival_date: '31/02/2026' })]);
    const records = await src.getPrices({ commodity: 'Onion' });
    expect(records).toHaveLength(0);
    expect(src.diagnostics?.badDate).toBe(1);
  });

  it('skips malformed rows and keeps the good ones', async () => {
    const { src } = source([
      { nonsense: true },
      makeUpstreamRow(),
      { state: 'Maharashtra' },
    ]);
    const records = await src.getPrices({ commodity: 'Onion' });
    expect(records).toHaveLength(1);
    expect(src.diagnostics?.malformed).toBe(2);
  });

  it('returns newest first', async () => {
    const { src } = source([
      makeUpstreamRow({ arrival_date: '26/11/2026' }),
      makeUpstreamRow({ arrival_date: '28/11/2026', variety: 'Other' }),
      makeUpstreamRow({ arrival_date: '27/11/2026', variety: 'Local' }),
    ]);
    const records = await src.getPrices({ commodity: 'Onion' });
    expect(records.map((r) => r.arrivalDate)).toEqual([
      '2026-11-28',
      '2026-11-27',
      '2026-11-26',
    ]);
  });
});

describe('DataGovSource failure handling', () => {
  it('retries a 500 and then succeeds', async () => {
    let attempt = 0;
    const impl = (async () => {
      attempt += 1;
      if (attempt < 3) return new Response('boom', { status: 500 });
      return new Response(JSON.stringify({ records: [makeUpstreamRow()] }), { status: 200 });
    }) as unknown as typeof fetch;

    const { src } = makeSource([], { fetchImpl: impl });
    const records = await src.getPrices({ commodity: 'Onion' });
    expect(records).toHaveLength(1);
    expect(attempt).toBe(3);
  });

  it('does not retry a 401, because a bad key fails the same way forever', async () => {
    let attempts = 0;
    const impl = (async () => {
      attempts += 1;
      return new Response('unauthorized', { status: 401 });
    }) as unknown as typeof fetch;

    const { src } = makeSource([], { fetchImpl: impl });
    await expect(src.getPrices({ commodity: 'Onion' })).rejects.toThrow('HTTP 401');
    expect(attempts).toBe(1);
  });

  it('gives up after the retry budget and reports the failure', async () => {
    const impl = (async () => new Response('boom', { status: 503 })) as unknown as typeof fetch;
    const { src } = makeSource([], { fetchImpl: impl, maxRetries: 2 });
    await expect(src.getPrices({ commodity: 'Onion' })).rejects.toThrow('HTTP 503');
  });

  it('treats a network error as transient', async () => {
    let attempts = 0;
    const impl = (async () => {
      attempts += 1;
      throw new Error('ECONNRESET');
    }) as unknown as typeof fetch;

    const { src } = makeSource([], { fetchImpl: impl, maxRetries: 1 });
    await expect(src.getPrices({ commodity: 'Onion' })).rejects.toThrow(/ECONNRESET/);
    expect(attempts).toBe(2);
  });

  it('surfaces a breaker refusal instead of faking an empty result', async () => {
    const impl = (async () => new Response('boom', { status: 503 })) as unknown as typeof fetch;
    const breaker = new CircuitBreaker({ threshold: 1, resetMs: 60_000 });
    const { src } = makeSource([], { fetchImpl: impl, maxRetries: 0, breaker });

    await expect(src.getPrices({ commodity: 'Onion' })).rejects.toThrow();
    expect(src.breakerState).toBe('open');

    // An empty array here would be indistinguishable from "the mandi did not
    // report", so the refusal must propagate.
    await expect(src.getPrices({ commodity: 'Onion' })).rejects.toThrow(/circuit breaker/);
  });
});

describe('DataGovSource de-duplication', () => {
  it('two callers asking the same thing at once make one upstream call', async () => {
    let calls = 0;
    const impl = (async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify({ records: [makeUpstreamRow()] }), { status: 200 });
    }) as unknown as typeof fetch;

    const { src } = makeSource([], { fetchImpl: impl });
    const query = { commodity: 'Onion', market: 'Lasalgaon' };

    const [a, b, c] = await Promise.all([
      src.getPrices(query),
      src.getPrices(query),
      src.getPrices(query),
    ]);

    expect(calls).toBe(1);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
  });

  it('different queries are not merged', async () => {
    let calls = 0;
    const impl = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ records: [makeUpstreamRow()] }), { status: 200 });
    }) as unknown as typeof fetch;

    const { src } = makeSource([], { fetchImpl: impl });
    await Promise.all([
      src.getPrices({ commodity: 'Onion' }),
      src.getPrices({ commodity: 'Tomato' }),
    ]);
    expect(calls).toBe(2);
  });

  it('a failed call does not poison the key for the next caller', async () => {
    let calls = 0;
    const impl = (async () => {
      calls += 1;
      if (calls === 1) return new Response('boom', { status: 401 });
      return new Response(JSON.stringify({ records: [makeUpstreamRow()] }), { status: 200 });
    }) as unknown as typeof fetch;

    const { src } = makeSource([], { fetchImpl: impl });
    await expect(src.getPrices({ commodity: 'Onion' })).rejects.toThrow();
    await expect(src.getPrices({ commodity: 'Onion' })).resolves.toHaveLength(1);
  });
});

describe('DataGovSource timeouts', () => {
  // Real timers with a tiny budget rather than fake ones: AbortSignal.timeout
  // is driven by an internal timer that vitest's fake clock does not advance,
  // so faking time here would hang rather than test anything.
  it('abandons a request that never responds, and reports it as transient', async () => {
    let aborted = false;
    const impl = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('The operation was aborted'));
        });
      })) as unknown as typeof fetch;

    const { src } = makeSource([], { fetchImpl: impl, timeoutMs: 50, maxRetries: 0 });

    await expect(src.getPrices({ commodity: 'Onion' })).rejects.toThrow(/fetch failed/);
    // The signal really fired, so a hung upstream cannot pin a caller forever.
    expect(aborted).toBe(true);
  });

  it('retries a timeout, since a slow response is usually transient', async () => {
    let attempts = 0;
    const impl = ((_url: string, init?: RequestInit) => {
      attempts += 1;
      if (attempts > 1) {
        return Promise.resolve(
          new Response(JSON.stringify({ records: [makeUpstreamRow()] }), { status: 200 }),
        );
      }
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }) as unknown as typeof fetch;

    const { src } = makeSource([], { fetchImpl: impl, timeoutMs: 50, maxRetries: 1 });
    await expect(src.getPrices({ commodity: 'Onion' })).resolves.toHaveLength(1);
    expect(attempts).toBe(2);
  });
});

describe('DataGovSource rate limiting', () => {
  it('backs off far longer for a 429 than for a server error', async () => {
    // data.gov.in really does 429 mid-refresh, and retrying it briskly is what
    // provoked it in the first place.
    const waits: number[] = [];
    let attempts = 0;
    const impl = (async () => {
      attempts += 1;
      if (attempts < 3) return new Response('slow down', { status: 429 });
      return new Response(JSON.stringify({ records: [makeUpstreamRow()] }), { status: 200 });
    }) as unknown as typeof fetch;

    const { src } = makeSource([], {
      fetchImpl: impl,
      sleep: async (ms: number) => {
        waits.push(ms);
      },
      random: () => 0,
    });

    await expect(src.getPrices({ commodity: 'Onion' })).resolves.toHaveLength(1);
    // 2s then 4s, rather than the 250ms used for a 500.
    expect(waits).toEqual([2_000, 4_000]);
  });

  it('obeys Retry-After when upstream sends one', async () => {
    const waits: number[] = [];
    let attempts = 0;
    const impl = (async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response('slow down', { status: 429, headers: { 'retry-after': '7' } });
      }
      return new Response(JSON.stringify({ records: [makeUpstreamRow()] }), { status: 200 });
    }) as unknown as typeof fetch;

    const { src } = makeSource([], {
      fetchImpl: impl,
      sleep: async (ms: number) => {
        waits.push(ms);
      },
      random: () => 0,
    });

    await src.getPrices({ commodity: 'Onion' });
    expect(waits).toEqual([7_000]);
  });

  it('uses the short backoff for an ordinary 500', async () => {
    const waits: number[] = [];
    let attempts = 0;
    const impl = (async () => {
      attempts += 1;
      if (attempts === 1) return new Response('boom', { status: 500 });
      return new Response(JSON.stringify({ records: [makeUpstreamRow()] }), { status: 200 });
    }) as unknown as typeof fetch;

    const { src } = makeSource([], {
      fetchImpl: impl,
      sleep: async (ms: number) => {
        waits.push(ms);
      },
      random: () => 0,
    });

    await src.getPrices({ commodity: 'Onion' });
    expect(waits).toEqual([250]);
  });
});
