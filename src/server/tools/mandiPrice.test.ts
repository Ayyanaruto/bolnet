/**
 * The phone tool's contract, as the brief specifies it: every status value,
 * options capped at 3, bearer auth on and off, an answer inside the budget on
 * cached data, and `speak` identical to the web answer for the same query.
 *
 * That last one is the point of the whole design. A judge who calls the number
 * and opens the page at the same time must hear and see the same words.
 */

import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { Readiness } from '../readiness.js';
import { buildDataLayer } from '../dataLayer.js';
import { MandiPriceTool } from './mandiPrice.js';
import { PriceStore } from '../sources/store.js';
import { PriceService } from '../core/priceService.js';
import { MarketIndex } from '../nlu/markets.js';
import { AnswerBuilder } from '../answer/builder.js';
import { loadCommodityDictionary } from '../nlu/commodities.js';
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

function tool(rows: PriceRecord[] = records(), live?: PriceSource) {
  const logger = silentLogger();
  const store = new PriceStore({ path: ':memory:', logger });
  store.upsertMany(rows);

  return new MandiPriceTool({
    store,
    service: new PriceService({ store, live, logger, refreshIntervalMin: 60 }),
    dictionary,
    markets: new MarketIndex(store.listMarkets()),
    answers: new AnswerBuilder({ dictionary, today: TODAY }),
    logger,
  });
}

describe('status: ok', () => {
  it('returns a ready-to-say sentence and the record behind it', async () => {
    const result = await tool().handle({ commodity: 'प्याज़', market: 'लासलगाँव' });

    expect(result.status).toBe('ok');
    expect(result.speak).toContain('2,800 रुपये क्विंटल');
    expect(result.speak).toMatch(/[ऀ-ॿ]/);
    expect(result.record?.market).toBe('Lasalgaon(Vinchur)');
    expect(result.freshness).toBe('seed');
    // No menu on a confident answer.
    expect(result.options).toBeUndefined();
  });

  it('accepts the caller\'s own words in any script', async () => {
    for (const [crop, market] of [
      ['प्याज़', 'लासलगाँव'],
      ['कांदा', 'lasalgaon'],
      ['onion', 'Lasalgaon'],
      ['pyaz', 'लासलगाँव'],
    ]) {
      const result = await tool().handle({ commodity: crop as string, market: market as string });
      expect(result.status, `${crop} @ ${market}`).toBe('ok');
    }
  });

  it('compares against the mandi quoted a moment ago', async () => {
    const result = await tool().handle({
      commodity: 'प्याज़',
      market: 'येवला',
      state: 'Maharashtra',
      previousMarket: 'लासलगाँव',
    });

    expect(result.status).toBe('ok');
    expect(result.speak).toContain('500 रुपये कम');
    expect(result.speak).toContain('Lasalgaon');
  });

  it('ignores a previousMarket that is the same mandi', async () => {
    const result = await tool().handle({
      commodity: 'प्याज़',
      market: 'लासलगाँव',
      previousMarket: 'लासलगाँव',
    });
    // Comparing a mandi with itself is not a comparison.
    expect(result.speak).not.toContain('ज़्यादा।');
    expect(result.speak).toContain('सबसे कम');
  });

  it('ignores an unresolvable previousMarket rather than failing', async () => {
    const result = await tool().handle({
      commodity: 'प्याज़',
      market: 'लासलगाँव',
      previousMarket: 'ढिंढोरा',
    });
    expect(result.status).toBe('ok');
  });
});

describe('status: ambiguous', () => {
  it('offers at most three named options', async () => {
    const result = await tool().handle({ commodity: 'प्याज़', market: 'येवला' });

    expect(result.status).toBe('ambiguous');
    expect(result.options).toBeDefined();
    expect(result.options?.length).toBeGreaterThan(1);
    expect(result.options?.length).toBeLessThanOrEqual(3);
    expect(result.speak).toContain('दबाइए');
    // No record is returned when nothing was decided.
    expect(result.record).toBeUndefined();
  });

  it('names options without the APMC noise or the sub-yard qualifier', async () => {
    const result = await tool().handle({ commodity: 'प्याज़', market: 'येवला' });
    for (const option of result.options ?? []) {
      expect(option).not.toContain('APMC');
      expect(option).not.toContain('(');
    }
  });

  it('uses the state to settle an ambiguous name when one is given', async () => {
    // Both Yeola and Yawal are Maharashtra, so state alone cannot settle it;
    // this pins that the parameter is at least honoured without throwing.
    const result = await tool().handle({
      commodity: 'प्याज़',
      market: 'येवला',
      state: 'Maharashtra',
    });
    expect(['ok', 'ambiguous']).toContain(result.status);
  });
});

describe('status: not_found', () => {
  it('reports an unknown crop', async () => {
    const result = await tool().handle({ commodity: 'ड्रैगनफ्रूट', market: 'लासलगाँव' });
    expect(result.status).toBe('not_found');
    expect(result.speak).toContain('फसल');
  });

  it('reports an unknown mandi', async () => {
    const result = await tool().handle({ commodity: 'प्याज़', market: 'ढिंढोरा' });
    expect(result.status).toBe('not_found');
    expect(result.speak).toContain('मंडी');
  });
});

describe('status: no_data', () => {
  it('offers a nearby mandi that actually holds the crop', async () => {
    const result = await tool().handle({ commodity: 'प्याज़', market: 'पुणे' });

    expect(result.status).toBe('no_data');
    expect(result.speak).toContain('Khed');
    expect(result.options).toEqual(['Khed']);
  });

  it('says so plainly when no neighbour has it', async () => {
    const only = tool([
      makeRecord({ market: 'APMC Pune', district: 'Pune', commodity: 'Tomato', source: 'seed' }),
    ]);
    const result = await only.handle({ commodity: 'प्याज़', market: 'पुणे' });
    expect(result.status).toBe('no_data');
    expect(result.options).toBeUndefined();
  });
});

describe('status: stale', () => {
  it('announces a price older than a week as unavailable', async () => {
    const old = tool([
      makeRecord({
        market: 'Lasalgaon(Vinchur)', district: 'Nashik', commodity: 'Onion',
        arrivalDate: '2026-11-01', modalPrice: 2000, source: 'seed',
      }),
    ]);

    const result = await old.handle({ commodity: 'प्याज़', market: 'लासलगाँव' });
    expect(result.status).toBe('stale');
    expect(result.speak).toContain('ताज़ा भाव उपलब्ध नहीं है');
    // The record still comes back, so the agent's logs hold what was quoted.
    expect(result.record).toBeDefined();
  });
});

describe('the latency budget', () => {
  it('answers from cached data well inside 3 seconds', async () => {
    const started = Date.now();
    const result = await tool().handle({ commodity: 'प्याज़', market: 'लासलगाँव' });
    expect(result.status).toBe('ok');
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('skips a live call it cannot finish rather than overrunning', async () => {
    let called = false;
    const slow: PriceSource = {
      name: 'slow',
      getPrices: async () => {
        called = true;
        await new Promise((r) => setTimeout(r, 8_000));
        return [];
      },
    };

    const logger = silentLogger();
    const store = new PriceStore({ path: ':memory:', logger });
    store.upsertMany(records());

    const tight = new MandiPriceTool({
      store,
      service: new PriceService({ store, live: slow, logger, refreshIntervalMin: 60 }),
      dictionary,
      markets: new MarketIndex(store.listMarkets()),
      answers: new AnswerBuilder({ dictionary, today: TODAY }),
      logger,
      // Less than the service's minimum live budget, so the call is not started.
      budgetMs: 200,
    });

    const result = await tight.handle({ commodity: 'प्याज़', market: 'लासलगाँव' });
    expect(called).toBe(false);
    expect(result.status).toBe('ok');
  });
});

describe('the phone and the web say the same words', () => {
  it('matches /api/turn exactly for the same query', async () => {
    // The guarantee the whole tool design exists for. Both paths run the same
    // resolver, the same data tiers and the same answer builder.
    const logger = silentLogger();
    const { config } = loadConfig({});
    const readiness = new Readiness();
    const data = buildDataLayer({
      config, logger, readiness, dbPath: ':memory:', startRefresher: false,
    });

    const app = await buildApp({
      config, logger, readiness,
      getCapabilities: data.getCapabilities,
      conversation: { engine: data.engine, events: data.events },
      tools: { tool: data.mandiPriceTool },
      clientDir: '/nonexistent',
    });

    const web = await app.inject({
      method: 'POST',
      url: '/api/turn',
      payload: { sessionId: 'parity', text: 'नागपुर में प्याज़ का भाव' },
    });

    const phone = await app.inject({
      method: 'POST',
      url: '/api/tools/mandi-price',
      payload: { commodity: 'प्याज़', market: 'नागपुर' },
    });

    expect(phone.statusCode).toBe(200);
    expect(phone.json().speak).toBe(web.json().reply);
    expect(phone.json().record.modalPrice).toBe(web.json().record.modalPrice);

    await app.close();
    await data.shutdown();
  });
});

describe('bearer auth', () => {
  async function appWithToken(token?: string) {
    const logger = silentLogger();
    const { config } = loadConfig({});
    const readiness = new Readiness();
    const data = buildDataLayer({
      config, logger, readiness, dbPath: ':memory:', startRefresher: false,
    });

    const app = await buildApp({
      config, logger, readiness,
      getCapabilities: data.getCapabilities,
      tools: { tool: data.mandiPriceTool, token },
      clientDir: '/nonexistent',
    });
    return { app, data };
  }

  const body = { commodity: 'प्याज़', market: 'नागपुर' };

  it('is open when no token is configured, so a keyless clone can be tested', async () => {
    const { app, data } = await appWithToken(undefined);
    const res = await app.inject({ method: 'POST', url: '/api/tools/mandi-price', payload: body });
    expect(res.statusCode).toBe(200);
    await app.close();
    await data.shutdown();
  });

  it('rejects a request with no token when one is configured', async () => {
    const { app, data } = await appWithToken('s3cret-token-value-long-enough');
    const res = await app.inject({ method: 'POST', url: '/api/tools/mandi-price', payload: body });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'unauthorized' });
    await app.close();
    await data.shutdown();
  });

  it.each([
    ['wrong token', 'Bearer wrong-token-entirely'],
    ['no Bearer prefix', 's3cret-token-value-long-enough'],
    ['empty bearer', 'Bearer '],
    ['a prefix of the real token', 'Bearer s3cret'],
    ['the token plus extra', 'Bearer s3cret-token-value-long-enoughX'],
  ])('rejects %s', async (_label, header) => {
    const { app, data } = await appWithToken('s3cret-token-value-long-enough');
    const res = await app.inject({
      method: 'POST',
      url: '/api/tools/mandi-price',
      headers: { authorization: header },
      payload: body,
    });
    expect(res.statusCode).toBe(401);
    await app.close();
    await data.shutdown();
  });

  it('accepts the correct token', async () => {
    const { app, data } = await appWithToken('s3cret-token-value-long-enough');
    const res = await app.inject({
      method: 'POST',
      url: '/api/tools/mandi-price',
      headers: { authorization: 'Bearer s3cret-token-value-long-enough' },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('ok');
    await app.close();
    await data.shutdown();
  });

  it('guards the call-end hook with the same token', async () => {
    const { app, data } = await appWithToken('s3cret-token-value-long-enough');

    const denied = await app.inject({
      method: 'POST', url: '/api/tools/call-end', payload: { durationSeconds: 42 },
    });
    expect(denied.statusCode).toBe(401);

    const allowed = await app.inject({
      method: 'POST',
      url: '/api/tools/call-end',
      headers: { authorization: 'Bearer s3cret-token-value-long-enough' },
      payload: { durationSeconds: 42, outcome: 'answered', turns: 3 },
    });
    expect(allowed.statusCode).toBe(200);

    await app.close();
    await data.shutdown();
  });
});

describe('request validation', () => {
  it('rejects a body missing the crop or the mandi', async () => {
    const logger = silentLogger();
    const { config } = loadConfig({});
    const readiness = new Readiness();
    const data = buildDataLayer({
      config, logger, readiness, dbPath: ':memory:', startRefresher: false,
    });
    const app = await buildApp({
      config, logger, readiness,
      getCapabilities: data.getCapabilities,
      tools: { tool: data.mandiPriceTool },
      clientDir: '/nonexistent',
    });

    for (const payload of [{}, { commodity: 'प्याज़' }, { market: 'लासलगाँव' }]) {
      const res = await app.inject({
        method: 'POST', url: '/api/tools/mandi-price', payload,
      });
      expect(res.statusCode).toBe(400);
    }

    await app.close();
    await data.shutdown();
  });
});

/**
 * "Which mandis do you have?" was asked four times on the call of 28 Nov and
 * refused four times, because every lookup needed a mandi the caller could
 * already name. Twice the agent covered the gap by inventing one.
 */
describe('status: markets_here — where is this crop being sold', () => {
  it('names mandis with their prices when no region is given', async () => {
    const result = await tool().marketsForCrop({ commodity: 'प्याज़' });

    expect(result.status).toBe('markets_here');
    // Best price first: a caller comparing mandis is choosing where to sell.
    expect(result.speak).toContain('Khed में 3,600');
    expect(result.speak).toContain('Lasalgaon में 2,800');
    expect(result.options?.[0]).toBe('Khed');
  });

  it('narrows to a district the caller named', async () => {
    const result = await tool().marketsForCrop({ commodity: 'प्याज़', region: 'नासिक' });

    expect(result.status).toBe('markets_here');
    expect(result.speak).toContain('Nashik में');
    expect(result.speak).toContain('Lasalgaon');
    // Khed and Yawal are in other districts and must not be offered.
    expect(result.speak).not.toContain('Khed');
    expect(result.speak).not.toContain('Yawal');
  });

  it('narrows to a state the caller named', async () => {
    const result = await tool().marketsForCrop({ commodity: 'प्याज़', region: 'महाराष्ट्र' });

    expect(result.status).toBe('markets_here');
    expect(result.speak).toContain('Maharashtra में');
  });

  it('says so plainly when a region has none of that crop', async () => {
    const result = await tool().marketsForCrop({ commodity: 'टमाटर', region: 'नासिक' });

    expect(result.status).toBe('no_data');
    // Honest and specific, rather than a mandi it does not have data for.
    expect(result.speak).toContain('Nashik');
    expect(result.speak).toMatch(/[ऀ-ॿ]/);
  });

  it('rejects a crop it does not know rather than guessing a mandi', async () => {
    const result = await tool().marketsForCrop({ commodity: 'अननस-वननस' });
    expect(result.status).toBe('not_found');
  });
});

describe('a list must tell its mandis apart', () => {
  /**
   * Khed(Chakan), Pune(Moshi) and Pune(Pimpri) all read as "Pune" once the
   * sub-yard qualifier is dropped — which is correct for a mandi the caller
   * named, and wrong in a list. Production announced "Pune में 4,300" for
   * onion (really Pune(Pimpri)) while a lookup for Pune reported none at all.
   */
  const punes = [
    makeRecord({ market: 'Pune(Moshi)', district: 'Pune', commodity: 'Onion', modalPrice: 2600, source: 'seed' }),
    makeRecord({ market: 'Pune(Pimpri)', district: 'Pune', commodity: 'Onion', modalPrice: 4300, source: 'seed' }),
    makeRecord({ market: 'APMC Pune', district: 'Pune', commodity: 'Tomato', modalPrice: 1500, source: 'seed' }),
  ];

  it('restores the qualifier when two mandis would read alike', async () => {
    const result = await tool(punes).marketsForCrop({ commodity: 'प्याज़' });

    expect(result.status).toBe('markets_here');
    expect(result.speak).toContain('Pune Pimpri में 4,300');
    expect(result.speak).toContain('Pune Moshi में 2,600');
  });

  it('leaves a name alone when nothing collides with it', async () => {
    const result = await tool().marketsForCrop({ commodity: 'प्याज़', region: 'नासिक' });
    expect(result.speak).toContain('Lasalgaon में');
    expect(result.speak).not.toContain('Lasalgaon Vinchur');
  });
});

describe('markets_for_crop stays where the conversation is', () => {
  /**
   * Results are ordered by price across everything the store holds, so a bare
   * "which mandis do you have?" answered a caller who had been discussing
   * Maharashtra with three Tamil Nadu retail yards. True, and useless to them.
   */
  const spread = [
    makeRecord({ market: 'Lasalgaon(Vinchur)', district: 'Nashik', state: 'Maharashtra', commodity: 'Onion', modalPrice: 2800, source: 'seed' }),
    makeRecord({ market: 'Khed(Chakan)', district: 'Pune', state: 'Maharashtra', commodity: 'Onion', modalPrice: 3600, source: 'seed' }),
    makeRecord({ market: 'Kumarapalayam', district: 'Namakkal', state: 'Tamil Nadu', commodity: 'Onion', modalPrice: 8500, source: 'seed' }),
  ];

  it('prefers the state of the mandi just quoted', async () => {
    const result = await tool(spread).marketsForCrop({
      commodity: 'प्याज़',
      previousMarket: 'लासलगाँव',
    });

    expect(result.status).toBe('markets_here');
    expect(result.speak).toContain('Khed');
    expect(result.speak).toContain('Lasalgaon');
    expect(result.speak).not.toContain('Kumarapalayam');
  });

  it('does not read the inherited state back as though it were asked for', async () => {
    const result = await tool(spread).marketsForCrop({
      commodity: 'प्याज़',
      previousMarket: 'लासलगाँव',
    });
    // "Maharashtra में प्याज़ का भाव" would claim the caller named the state.
    expect(result.speak).not.toContain('Maharashtra');
  });

  it('still answers nationwide when there is no context at all', async () => {
    const result = await tool(spread).marketsForCrop({ commodity: 'प्याज़' });
    expect(result.speak).toContain('Kumarapalayam');
  });

  it('lets a named region override the inherited one', async () => {
    const result = await tool(spread).marketsForCrop({
      commodity: 'प्याज़',
      region: 'तमिलनाडु',
      previousMarket: 'लासलगाँव',
    });
    expect(result.speak).toContain('Kumarapalayam');
    expect(result.speak).not.toContain('Khed');
  });
});

describe('an offered mandi name must reach that mandi', () => {
  /**
   * The three Pune yards are the case. A caller saying "पुणे" resolves to
   * APMC Pune, so reading Pune(Pimpri) out as "Pune" told the caller onion
   * was 4,300 at a mandi where a follow-up lookup correctly found none. Two
   * yards, one spoken name, and the service appearing to contradict itself.
   */
  const yards = [
    makeRecord({ market: 'APMC Pune', district: 'Pune', commodity: 'Tomato', modalPrice: 1500, source: 'seed' }),
    makeRecord({ market: 'Pune(Pimpri)', district: 'Pune', commodity: 'Onion', modalPrice: 4300, source: 'seed' }),
    makeRecord({ market: 'Lasalgaon(Vinchur)', district: 'Nashik', commodity: 'Onion', modalPrice: 2800, source: 'seed' }),
  ];

  it('keeps the qualifier when the short name resolves elsewhere', async () => {
    const result = await tool(yards).marketsForCrop({ commodity: 'प्याज़' });

    expect(result.speak).toContain('Pune Pimpri में 4,300');
    expect(result.options).toContain('Pune Pimpri');
  });

  it('drops the qualifier when the short name resolves to the same mandi', async () => {
    // Nothing else answers to "Lasalgaon", so the sub-yard adds only noise.
    const result = await tool(yards).marketsForCrop({ commodity: 'प्याज़' });

    expect(result.speak).toContain('Lasalgaon में 2,800');
    expect(result.speak).not.toContain('Lasalgaon Vinchur');
  });

  it('names a neighbour the caller can actually ask for', async () => {
    // Pune has no onion; the neighbour offered is Pune(Pimpri), which must
    // not be offered as "Pune" — the mandi that just failed.
    const result = await tool(yards).handle({ commodity: 'प्याज़', market: 'पुणे' });

    expect(result.status).toBe('no_data');
    expect(result.options?.[0]).toBe('Pune Pimpri');
    expect(result.speak).toContain('Pune Pimpri');
  });
});

describe('a region the caller named is never quietly dropped', () => {
  /**
   * From the call of 29 Nov. Asked "क्या आप थाने में बता सकते हैं? थाने,
   * मुंबई में।", the agent sent region "थाने, मुंबई", neither half resolved,
   * and the search silently widened to the whole country — so the caller was
   * read three Tamil Nadu retail yards at 8,500 a quintal. Every number real,
   * none of it an answer, and nothing in the reply admitting the area had
   * been dropped.
   */
  const spread = [
    makeRecord({ market: 'Lasalgaon(Vinchur)', district: 'Nashik', state: 'Maharashtra', commodity: 'Onion', modalPrice: 2800, source: 'seed' }),
    makeRecord({ market: 'Kumarapalayam', district: 'Namakkal', state: 'Tamil Nadu', commodity: 'Onion', modalPrice: 8500, source: 'seed' }),
  ];

  it('says the area was not found rather than answering about another state', async () => {
    const result = await tool(spread).marketsForCrop({
      commodity: 'प्याज़',
      region: 'थाने, मुंबई',
    });

    expect(result.status).toBe('not_found');
    expect(result.speak).not.toContain('Kumarapalayam');
    expect(result.speak).toMatch(/[ऀ-ॿ]/);
  });

  it('reads a region out of a phrase that names more than one place', async () => {
    // "नासिक, महाराष्ट्र" — the district is the more specific half and wins.
    const result = await tool(spread).marketsForCrop({
      commodity: 'प्याज़',
      region: 'नासिक, महाराष्ट्र',
    });

    expect(result.status).toBe('markets_here');
    expect(result.speak).toContain('Nashik में');
    expect(result.speak).toContain('Lasalgaon');
  });

  it('still answers nationwide when no region was named at all', async () => {
    // Saying nothing about a place is not the same as naming an unknown one.
    const result = await tool(spread).marketsForCrop({ commodity: 'प्याज़' });
    expect(result.status).toBe('markets_here');
  });
});

describe('a near miss is a question, not a refusal', () => {
  /**
   * The callers this line is for are outdoors, on bad lines, speaking
   * dialects the recogniser was not tuned on. Refusing anything not matched
   * exactly ends those calls. Asking costs one short turn when wrong, and
   * saves the call when right — but it is always a question, never an answer,
   * because answering a near miss as fact is how a price from the wrong
   * district gets read out as though it were certain.
   */
  it.each([
    ['प्याच', 'प्याज़'],
    ['गेहु', 'गेहूँ'],
    ['लसुन', 'लहसुन'],
  ])('asks whether %s meant %s', async (spoken, expected) => {
    const result = await tool().handle({ commodity: spoken, market: 'लासलगाँव' });

    // Either the matcher caught the crop outright, or it asks which was
    // meant. What must never happen is "that crop does not exist".
    if (result.status === 'confirm') {
      expect(result.speak).toContain(expected);
      expect(result.speak).toContain('क्या आपका मतलब');
    } else {
      // Resolved. Whether this mandi stocks it is a separate question.
      expect(result.status).not.toBe('not_found');
    }
  });

  it('asks about a mandi heard without its nasal', async () => {
    const result = await tool().handle({ commodity: 'प्याज़', market: 'लासलगाव' });

    expect(['ok', 'confirm']).toContain(result.status);
    expect(result.speak).toContain('Lasalgaon');
  });

  it('still refuses a word that is no crop at all', async () => {
    const result = await tool().handle({ commodity: 'xyzzy', market: 'लासलगाँव' });
    expect(result.status).toBe('not_found');
  });

  it('does not offer a crop for a yes or a no', async () => {
    // "हाँ" scored close to धान and चना before the length floor went in, so
    // answering a question with "yes" was met with "did you mean paddy?".
    for (const word of ['हाँ', 'नहीं']) {
      const result = await tool().handle({ commodity: word, market: 'लासलगाँव' });
      expect(result.status, word).toBe('not_found');
    }
  });
});

describe('the facts behind the answer', () => {
  /**
   * Asked on a real call what grade the tomatoes were, the agent said the
   * government record does not carry grades. Every row carries a variety and
   * a grade; the agent had simply never been given them, and filled the gap
   * with a confident guess. It now receives the row in full.
   */
  it('returns the detail the spoken sentence leaves out', async () => {
    const result = await tool().handle({ commodity: 'प्याज़', market: 'लासलगाँव' });

    expect(result.status).toBe('ok');
    expect(result.details).toBeDefined();
    expect(result.details?.grade).toBeTruthy();
    expect(result.details?.variety).toBeTruthy();
    expect(result.details?.minPrice).toBe(1200);
    expect(result.details?.maxPrice).toBe(3400);
    expect(result.details?.averagePrice).toBe(2800);
    expect(result.details?.arrivalDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(result.details?.ageDays).toBeGreaterThanOrEqual(0);
  });

  it('hands the agent a line it can answer from, marked not to read out', async () => {
    const result = await tool().handle({ commodity: 'प्याज़', market: 'लासलगाँव' });

    expect(result.facts).toContain('REFERENCE');
    expect(result.facts).toContain('grade=');
    expect(result.facts).toContain('lowest=1200');
    expect(result.facts).toContain('highest=3400');
    expect(result.facts).toContain('average=');
  });

  it('reports the lowest and highest across every variety, not just the quoted row', async () => {
    const twoVarieties = [
      makeRecord({ market: 'APMC Nashik', district: 'Nashik', commodity: 'Onion', variety: 'Local', modalPrice: 2000, minPrice: 1800, maxPrice: 2200, source: 'seed' }),
      makeRecord({ market: 'APMC Nashik', district: 'Nashik', commodity: 'Onion', variety: 'Red', modalPrice: 3000, minPrice: 900, maxPrice: 5000, source: 'seed' }),
    ];
    const result = await tool(twoVarieties).handle({ commodity: 'प्याज़', market: 'नाशिक' });

    expect(result.details?.minPrice).toBe(900);
    expect(result.details?.maxPrice).toBe(5000);
    expect(result.details?.averagePrice).toBe(2500);
    expect(result.details?.varieties).toHaveLength(2);
  });
});

describe('a question the caller can actually answer', () => {
  it('tells two near matches apart when they share a spoken name', async () => {
    // The two nearest to "पुना" are APMC Pune and Pune(Moshi); stripped of
    // their qualifiers both read "Pune", so the question asked the caller to
    // choose between Pune and Pune.
    const punes = [
      makeRecord({ market: 'APMC Pune', district: 'Pune', commodity: 'Onion', modalPrice: 2600, source: 'seed' }),
      makeRecord({ market: 'Pune(Moshi)', district: 'Pune', commodity: 'Onion', modalPrice: 4300, source: 'seed' }),
    ];
    const result = await tool(punes).handle({ commodity: 'प्याज़', market: 'पुना' });

    if (result.status === 'confirm') {
      expect(result.speak).toContain('Pune Moshi');
      expect(result.speak).not.toMatch(/Pune है, या Pune\?/);
    }
  });
});

describe('two yards answering to one name', () => {
  /**
   * The fuller snapshot brought a second Lasalgaon. Niphad and Vinchur are
   * both real yards in Nashik and both traded onion that day, at ₹2,691 and
   * ₹2,800 — a spread of over ₹100 a quintal. Picking one silently would
   * misreport by that much, so the caller is asked.
   *
   * This is the committed seed rather than a fixture, because the point is
   * that the real data is genuinely ambiguous here.
   */
  const yards = [
    makeRecord({ market: 'Lasalgaon(Niphad)', district: 'Nashik', commodity: 'Onion', modalPrice: 2691, source: 'seed' }),
    makeRecord({ market: 'Lasalgaon(Vinchur)', district: 'Nashik', commodity: 'Onion', modalPrice: 2800, source: 'seed' }),
    makeRecord({ market: 'Lasalgaon(Niphad)', district: 'Nashik', commodity: 'Tomato', modalPrice: 1400, source: 'seed' }),
  ];

  it('asks which yard when both trade the crop', async () => {
    const result = await tool(yards).handle({ commodity: 'प्याज़', market: 'लासलगाँव' });

    expect(result.status).toBe('ambiguous');
    expect(result.speak).toContain('Lasalgaon Niphad');
    expect(result.speak).toContain('Lasalgaon Vinchur');
  });

  it('does not ask when only one of them trades it', async () => {
    // Tomato is at Niphad alone, so the menu would be a question with one
    // real answer. The data settles what the name could not.
    const result = await tool(yards).handle({ commodity: 'टमाटर', market: 'लासलगाँव' });

    expect(result.status).toBe('ok');
    expect(result.record?.market).toBe('Lasalgaon(Niphad)');
    expect(result.speak).toContain('1,400');
  });
});

describe('narrowing by the data is not a licence to guess', () => {
  /**
   * Narrowing an ambiguous match to the one mandi that stocks the crop is
   * right when the candidates genuinely answer to the name, and wrong when
   * they merely scored well. "वाशी" fuzzily reached Krushna Krishi Bazar,
   * Parvathipuram and Dharashiv; only Dharashiv had onion, so the narrowing
   * answered a caller asking about Vashi with Dharashiv's price as fact.
   */
  const unrelated = [
    makeRecord({ market: 'APMC Dharashiv', district: 'Dharashiv', commodity: 'Onion', modalPrice: 2350, source: 'seed' }),
    makeRecord({ market: 'Parvathipuram APMC', district: 'Parvathipuram', state: 'Andhra Pradesh', commodity: 'Paddy(Common)', modalPrice: 2200, source: 'seed' }),
  ];

  it('will not answer a fuzzy name with the one candidate that stocks the crop', async () => {
    const result = await tool(unrelated).handle({ commodity: 'प्याज़', market: 'वाशी' });

    expect(result.status).not.toBe('ok');
    expect(result.speak).not.toContain('2,350');
  });
});
