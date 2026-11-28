/**
 * One test per row of the brief's edge-case table.
 *
 * The rule each of these enforces is that a caller is never left without a
 * spoken way forward. Every failure says what went wrong *and* what to do
 * next — a farmer on a feature phone cannot read a stack trace, retry a
 * request, or guess why nothing happened.
 */

import { describe, expect, it } from 'vitest';
import { TurnEngine } from './turnEngine.js';
import { PriceService } from '../core/priceService.js';
import { PriceStore } from '../sources/store.js';
import { MarketIndex } from '../nlu/markets.js';
import { RuleParser } from '../nlu/parser.js';
import { MemorySessionStore } from '../session/store.js';
import { loadCommodityDictionary } from '../nlu/commodities.js';
import { CircuitBreaker } from '../sources/breaker.js';
import { DataGovSource } from '../sources/datagov.js';
import { makeRecord, silentLogger } from '../../test/helpers.js';
import type { PriceRecord, PriceSource } from '../../shared/types.js';

const dictionary = loadCommodityDictionary('data/commodities.json');
const TODAY = new Date('2026-11-28T10:00:00Z');

function records(): PriceRecord[] {
  return [
    makeRecord({
      market: 'Lasalgaon(Vinchur)', district: 'Nashik', commodity: 'Onion',
      modalPrice: 2800, minPrice: 1200, maxPrice: 3400, source: 'seed',
    }),
    makeRecord({
      market: 'APMC Yeola', district: 'Nashik', commodity: 'Onion',
      modalPrice: 2300, source: 'seed',
    }),
    makeRecord({
      market: 'APMC Yawal', district: 'Jalgaon', commodity: 'Onion',
      modalPrice: 2000, source: 'seed',
    }),
    // Pune trades tomato but not onion, which drives the "nearby" path.
    makeRecord({
      market: 'APMC Pune', district: 'Pune', commodity: 'Tomato',
      modalPrice: 1500, source: 'seed',
    }),
    makeRecord({
      market: 'Khed(Chakan)', district: 'Pune', commodity: 'Onion',
      modalPrice: 3600, source: 'seed',
    }),
  ];
}

function harness(rows: PriceRecord[] = records(), live?: PriceSource) {
  const logger = silentLogger();
  const store = new PriceStore({ path: ':memory:', logger });
  store.upsertMany(rows);

  const engine = new TurnEngine({
    store,
    service: new PriceService({ store, live, logger, refreshIntervalMin: 60 }),
    dictionary,
    markets: new MarketIndex(store.listMarkets()),
    parser: new RuleParser(dictionary),
    sessions: new MemorySessionStore(),
    logger,
    now: () => TODAY,
  });

  const sessionId = `s-${Math.random().toString(36).slice(2)}`;
  return {
    engine,
    store,
    say: (text: string) => engine.handle({ sessionId, text }),
    press: (keypad: string) => engine.handle({ sessionId, keypad }),
  };
}

/** Every reply must be speakable Devanagari, never empty and never a code. */
function expectSpeakable(reply: string): void {
  expect(reply.trim()).not.toBe('');
  expect(reply).toMatch(/[ऀ-ॿ]/);
  expect(reply).not.toMatch(/undefined|null|NaN|\[object/);
}

describe('speech not understood', () => {
  it.each(['%%%%', '...', '   ', '???'])(
    'answers %j with a way forward',
    async (input) => {
      // Nothing survives normalisation, so there is no half to name.
      const h = harness();
      const result = await h.say(input);
      expect(result.status).toBe('not_understood');
      expect(result.reply).toContain('समझ नहीं आया');
      expectSpeakable(result.reply);
    },
  );

  it('names both halves when a real word was heard but nothing matched', async () => {
    // "zzzzzzzz" is a word we cannot place. Telling the caller to re-say the
    // crop and the mandi is more use than "I did not understand".
    const h = harness();
    const result = await h.say('zzzzzzzz');
    expect(result.reply).toContain('फसल');
    expect(result.reply).toContain('मंडी');
    expectSpeakable(result.reply);
  });
});

describe('crop not recognised', () => {
  it('blames the crop when the mandi in the sentence is real', async () => {
    // "ड्रैगनफ्रूट का भाव लासलगाँव में" names a mandi we know, so the unknown
    // half is the crop. Saying "mandi not found" would send the caller off to
    // re-say the one part they got right.
    const h = harness();
    const result = await h.say('ड्रैगनफ्रूट का भाव लासलगाँव में');
    expect(result.reply).toContain('यह फसल नहीं मिली');
    expectSpeakable(result.reply);
  });

  it('says it could be either when nothing in the sentence is recognised', async () => {
    const h = harness();
    const result = await h.say('ड्रैगनफ्रूट का भाव');
    expect(result.reply).toContain('फसल');
    expectSpeakable(result.reply);
  });
});

describe('mandi not found', () => {
  it('asks for a nearby one', async () => {
    const h = harness();
    const result = await h.say('ढिंढोरा में प्याज़ का भाव');
    expect(result.status).toBe('not_found');
    expect(result.reply).toContain('यह मंडी नहीं मिली');
    expect(result.reply).toContain('पास की');
  });
});

describe('several mandis match', () => {
  it('reads a numbered menu of at most three', async () => {
    const h = harness();
    const result = await h.say('येवला में प्याज़ का भाव');

    expect(result.status).toBe('ambiguous');
    expect(result.options?.length).toBeGreaterThan(1);
    expect(result.options?.length).toBeLessThanOrEqual(3);
    expect(result.reply).toContain('1 दबाइए');
    // The phone channel cannot rely on DTMF, so the spoken route is offered too.
    expect(result.reply).toContain('नाम बोलिए');
  });

  it('accepts the keypad, and re-reads the menu for a bad key', async () => {
    const h = harness();
    const menu = await h.say('येवला में प्याज़ का भाव');

    expect((await h.press('9')).status).toBe('ambiguous');

    const chosen = await h.press('1');
    expect(chosen.status).toBe('ok');
    expect(chosen.record?.market).toBe(menu.options?.[0]);
  });
});

describe('no record for this crop at this mandi', () => {
  it('offers a named neighbour that actually holds data', async () => {
    const h = harness();
    const result = await h.say('पुणे में प्याज़ का भाव');

    expect(result.status).toBe('no_data');
    expect(result.reply).toContain('नहीं मिला');
    // The offer names a real nearby market in the same district.
    expect(result.reply).toContain('Khed');
    expect(result.reply).toContain('देखूँ?');
  });

  it('acts on "हाँ" instead of hearing it as a mandi name', async () => {
    // Before this was handled, answering "हाँ" fuzzy-matched mandis in three
    // unrelated states and offered them as a menu.
    const h = harness();
    await h.say('पुणे में प्याज़ का भाव');

    const accepted = await h.say('हाँ');
    expect(accepted.status).toBe('ok');
    expect(accepted.record?.market).toBe('Khed(Chakan)');
  });

  it('accepts "नहीं" and asks for another mandi', async () => {
    const h = harness();
    await h.say('पुणे में प्याज़ का भाव');

    const declined = await h.say('नहीं');
    expect(declined.status).toBe('need_market');
    expectSpeakable(declined.reply);
  });

  it('does not treat a bare "हाँ" as an answer when nothing was offered', async () => {
    const h = harness();
    expect((await h.say('हाँ')).status).toBe('not_understood');
  });

  it('still reads politeness attached to a real question as the question', async () => {
    const h = harness();
    const result = await h.say('हाँ, लासलगाँव में प्याज़ का भाव');
    expect(result.status).toBe('ok');
    expect(result.record?.market).toBe('Lasalgaon(Vinchur)');
  });

  it('names what the mandi does have when the crop asked for is missing', async () => {
    // Better than sending the caller to another village: they rang about
    // this market, and a list of real crops here is something they can act
    // on. On a real call this dead end was reached, and the caller then
    // asked twice what the mandi did carry.
    const h = harness([
      makeRecord({ market: 'APMC Pune', district: 'Pune', commodity: 'Tomato', source: 'seed' }),
    ]);
    const result = await h.say('पुणे में प्याज़ का भाव');
    expect(result.status).toBe('no_data');
    expect(result.reply).toContain('टमाटर');
    expect(result.reply).toContain('किसका बताऊँ');
  });
});

describe('the newest record is more than a week old', () => {
  it('announces it as unavailable rather than quoting it as current', async () => {
    const h = harness([
      makeRecord({
        market: 'Lasalgaon(Vinchur)', district: 'Nashik', commodity: 'Onion',
        arrivalDate: '2026-11-01', modalPrice: 2000, source: 'seed',
      }),
    ]);

    const result = await h.say('लासलगाँव में प्याज़ का भाव');
    expect(result.status).toBe('stale');
    expect(result.reply).toContain('ताज़ा भाव उपलब्ध नहीं है');
    expect(result.reply).toContain('1 नवंबर');
  });

  it('still quotes a record exactly a week old', async () => {
    const h = harness([
      makeRecord({
        market: 'Lasalgaon(Vinchur)', district: 'Nashik', commodity: 'Onion',
        arrivalDate: '2026-11-21', modalPrice: 2000, source: 'seed',
      }),
    ]);
    expect((await h.say('लासलगाँव में प्याज़ का भाव')).status).toBe('ok');
  });
});

describe('the live source is slow or down', () => {
  it('answers from the store, with the market\'s own date', async () => {
    const failing: PriceSource = {
      name: 'failing',
      getPrices: () => Promise.reject(new Error('upstream down')),
    };
    const h = harness(records(), failing);

    const result = await h.say('लासलगाँव में प्याज़ का भाव');
    expect(result.status).toBe('ok');
    expect(result.record?.modalPrice).toBe(2800);
    // The caller is never told about an upstream failure; they get a price.
    expect(result.reply).not.toContain('error');
    expectSpeakable(result.reply);
  });

  it('answers from the store while the breaker is open', async () => {
    const breaker = new CircuitBreaker({ threshold: 1, resetMs: 60_000 });
    const refusing: PriceSource = {
      name: 'refusing',
      getPrices: () => breaker.run(() => Promise.reject(new Error('down'))),
    };
    const h = harness(records(), refusing);

    await h.say('लासलगाँव में प्याज़ का भाव');
    expect(breaker.isOpen).toBe(true);

    // A second caller gets an answer without any upstream call at all.
    const second = await h.say('लासलगाँव में प्याज़ का भाव');
    expect(second.status).toBe('ok');
  });
});

describe('two callers ask the same thing at once', () => {
  it('makes one upstream request and answers both', async () => {
    // Driven through the real DataGovSource rather than a stand-in, because
    // the de-duplication being asserted lives in that source. A fake would
    // have proved only that the fake does not de-duplicate.
    let fetches = 0;
    const fetchImpl = (async () => {
      fetches += 1;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(
        JSON.stringify({
          records: [
            {
              state: 'Maharashtra', district: 'Nashik', market: 'Lasalgaon(Vinchur)',
              commodity: 'Onion', variety: 'Red', grade: 'FAQ',
              arrival_date: '28/11/2026',
              min_price: 1200, max_price: 3400, modal_price: 2800,
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const logger = silentLogger();
    const store = new PriceStore({ path: ':memory:', logger });
    store.upsertMany(records());

    const live = new DataGovSource({
      apiKey: 'test-key',
      resourceId: 'test-resource',
      logger,
      fetchImpl,
      sleep: async () => undefined,
    });

    // One service and one engine, two sessions — the shape of two phone calls
    // landing on the same instance at the same moment.
    const engine = new TurnEngine({
      store,
      service: new PriceService({ store, live, logger, refreshIntervalMin: 60 }),
      dictionary,
      markets: new MarketIndex(store.listMarkets()),
      parser: new RuleParser(dictionary),
      sessions: new MemorySessionStore(),
      logger,
      now: () => TODAY,
    });

    const [a, b] = await Promise.all([
      engine.handle({ sessionId: 'caller-a', text: 'लासलगाँव में प्याज़ का भाव' }),
      engine.handle({ sessionId: 'caller-b', text: 'लासलगाँव में प्याज़ का भाव' }),
    ]);

    expect(a.status).toBe('ok');
    expect(b.status).toBe('ok');
    expect(a.record?.modalPrice).toBe(2800);
    expect(b.record?.modalPrice).toBe(2800);
    expect(fetches).toBe(1);
  });
});

describe('every failure is still speakable', () => {
  it.each([
    '%%%%',
    'ड्रैगनफ्रूट का भाव',
    'ढिंढोरा में प्याज़ का भाव',
    'येवला में प्याज़ का भाव',
    'पुणे में प्याज़ का भाव',
    'प्याज़',
    'लासलगाँव',
    'हाँ',
    'नहीं',
    'फिर से बोलिए',
  ])('answers %j with Devanagari a voice can read', async (input) => {
    const h = harness();
    const result = await h.say(input);
    expectSpeakable(result.reply);
    // Never a dead end: every reply either answers or asks for something.
    expect(result.reply.length).toBeGreaterThan(10);
  });
});
