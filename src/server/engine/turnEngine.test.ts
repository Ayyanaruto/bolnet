/**
 * The engine test the brief asks for: the whole conversation script of
 * section 3, driven through a fake channel with no HTTP and no audio.
 *
 * Data is seeded explicitly rather than read from data/seed.json, so the
 * script's assertions stay true tomorrow when today's real prices have moved.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { TurnEngine } from './turnEngine.js';
import { PriceService } from '../core/priceService.js';
import { PriceStore } from '../sources/store.js';
import { MarketIndex } from '../nlu/markets.js';
import { RuleParser } from '../nlu/parser.js';
import { MemorySessionStore } from '../session/store.js';
import { loadCommodityDictionary } from '../nlu/commodities.js';
import { EventHub } from '../events.js';
import { makeRecord, silentLogger } from '../../test/helpers.js';
import type { Step } from '../../shared/types.js';

const dictionary = loadCommodityDictionary('data/commodities.json');
const TODAY = new Date('2026-11-28T10:00:00Z');

/** Two Nashik onion mandis plus a Pune tomato mandi, as the real feed has. */
function seedRecords() {
  return [
    makeRecord({
      market: 'Lasalgaon(Vinchur)',
      district: 'Nashik',
      commodity: 'Onion',
      modalPrice: 2800,
      minPrice: 1200,
      maxPrice: 3400,
      arrivalDate: '2026-11-28',
      source: 'seed',
    }),
    makeRecord({
      market: 'APMC Yeola',
      district: 'Nashik',
      commodity: 'Onion',
      modalPrice: 2300,
      minPrice: 441,
      maxPrice: 2800,
      arrivalDate: '2026-11-28',
      source: 'seed',
    }),
    makeRecord({
      market: 'Dindori(Vani)',
      district: 'Nashik',
      commodity: 'Onion',
      modalPrice: 2925,
      arrivalDate: '2026-11-28',
      source: 'seed',
    }),
    makeRecord({
      market: 'APMC Pune',
      district: 'Pune',
      commodity: 'Tomato',
      modalPrice: 1500,
      arrivalDate: '2026-11-28',
      source: 'seed',
    }),
    // Yawal and Yeola are real mandis 200km apart whose names collide under
    // transliteration. Including both is what makes "येवला" ambiguous here,
    // exactly as it is against the live index.
    makeRecord({
      market: 'APMC Yawal',
      district: 'Jalgaon',
      commodity: 'Onion',
      modalPrice: 2000,
      arrivalDate: '2026-11-28',
      source: 'seed',
    }),
  ];
}

interface Harness {
  engine: TurnEngine;
  steps: Step[];
  store: PriceStore;
  say(text: string): ReturnType<TurnEngine['handle']>;
  press(key: string): ReturnType<TurnEngine['handle']>;
}

function harness(records = seedRecords()): Harness {
  const logger = silentLogger();
  const store = new PriceStore({ path: ':memory:', logger });
  store.upsertMany(records);

  const steps: Step[] = [];
  const engine = new TurnEngine({
    store,
    service: new PriceService({ store, logger, refreshIntervalMin: 60 }),
    dictionary,
    markets: new MarketIndex(store.listMarkets()),
    parser: new RuleParser(dictionary),
    sessions: new MemorySessionStore(),
    logger,
    onStep: (_id, step) => steps.push(step),
    now: () => TODAY,
  });

  const sessionId = 'test-session';
  return {
    engine,
    steps,
    store,
    say: (text) => engine.handle({ sessionId, text }),
    press: (keypad) => engine.handle({ sessionId, keypad }),
  };
}

describe('the conversation script from the brief', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it('runs end to end: greeting, price, follow-up mandi, comparison', async () => {
    // 1. caller greets
    const hello = await h.say('नमस्ते');
    expect(hello.status).toBe('greeting');
    expect(hello.reply).toContain('बोलनेट');

    // 2. caller asks the scripted question
    const price = await h.say('लासलगाँव मंडी में प्याज़ का भाव क्या है?');
    expect(price.status).toBe('ok');
    expect(price.record?.market).toBe('Lasalgaon(Vinchur)');
    expect(price.record?.commodity).toBe('Onion');
    // Real numbers from the record, never hard-coded in the answer.
    expect(price.reply).toContain('2,800 रुपये क्विंटल');
    expect(price.reply).toContain('लगभग 28 रुपये किलो');
    expect(price.reply).toContain('आज');

    // 3. caller names a second mandi only
    const second = await h.say('दिंडोरी का?');
    expect(second.status).toBe('ok');
    expect(second.record?.market).toBe('Dindori(Vani)');
    // The useful fact is the gap, not the second number alone.
    expect(second.reply).toContain('125 रुपये ज़्यादा');
    expect(second.reply).toContain('Lasalgaon');
  });

  it('asks which mandi when several match, then accepts a keypad press', async () => {
    // Asked cold, with no district established yet: Yeola (Nashik) and Yawal
    // (Jalgaon) are indistinguishable from the words alone.
    const ambiguous = await h.say('येवला में प्याज़ का भाव');
    expect(ambiguous.status).toBe('ambiguous');
    expect(ambiguous.options?.length).toBeGreaterThan(1);
    expect(ambiguous.options?.length).toBeLessThanOrEqual(3);

    const chosen = await h.press('1');
    expect(chosen.status).toBe('ok');
    expect(chosen.record?.market).toBe(ambiguous.options?.[0]);
  });

  it('accepts a spoken ordinal instead of a keypad press', async () => {
    // The phone channel cannot rely on DTMF, so voice must settle a menu too.
    const ambiguous = await h.say('येवला में प्याज़ का भाव');
    expect(ambiguous.status).toBe('ambiguous');

    const chosen = await h.say('दूसरा');
    expect(chosen.status).toBe('ok');
    expect(chosen.record?.market).toBe(ambiguous.options?.[1]);
  });

  it('re-reads the same menu when the choice is out of range', async () => {
    await h.say('येवला में प्याज़ का भाव');
    const bad = await h.press('9');
    expect(bad.status).toBe('ambiguous');
  });

  it('uses the district already under discussion to settle an ambiguous name', async () => {
    // Yeola and Yawal are different districts. Asked cold the caller must
    // choose, but once the conversation is in Nashik, "येवला" is the Nashik
    // one — which is how a person would hear it.
    await h.say('लासलगाँव में प्याज़ का भाव');

    const followup = await h.say('येवला का?');
    expect(followup.status).toBe('ok');
    expect(followup.record?.market).toBe('APMC Yeola');
    expect(followup.record?.district).toBe('Nashik');
    expect(followup.reply).toContain('500 रुपये कम');
  });

  it('surfaces a same-name mandi in another state rather than picking one', async () => {
    const two = harness([
      makeRecord({ market: 'Dindori APMC', district: 'Dindori', state: 'Madhya Pradesh', commodity: 'Onion', source: 'seed' }),
      makeRecord({ market: 'Dindori(Vani)', district: 'Nashik', state: 'Maharashtra', commodity: 'Onion', source: 'seed' }),
    ]);

    // Quoting a Madhya Pradesh price to a Maharashtra farmer as though it were
    // the next village is the failure this guards against.
    const result = await two.say('दिंडोरी में प्याज़ का भाव');
    expect(result.status).toBe('ambiguous');
    expect(result.options).toHaveLength(2);
  });

  it('repeats the last answer verbatim', async () => {
    await h.say('लासलगाँव में प्याज़ का भाव');
    const first = await h.say('दिंडोरी का?');

    const again = await h.say('फिर से बोलिए');
    // Byte-identical: a caller who missed a number needs that same number.
    expect(again.reply).toBe(first.reply);
  });

  it('asks for the missing half rather than guessing', async () => {
    const noMandi = await h.say('प्याज़ का भाव');
    expect(noMandi.status).toBe('need_market');

    // The crop is remembered, so a bare mandi now completes the question.
    const completed = await h.say('लासलगाँव');
    expect(completed.status).toBe('ok');
    expect(completed.record?.commodity).toBe('Onion');
  });

  it('switches crop while keeping the conversation going', async () => {
    await h.say('लासलगाँव में प्याज़ का भाव');

    const switched = await h.say('पुणे में टमाटर का भाव');
    expect(switched.status).toBe('ok');
    expect(switched.record?.commodity).toBe('Tomato');
    // A different crop is not a comparison: this is the full price line, and
    // it does not mention the onion mandi quoted a moment ago. (The line does
    // contain "सबसे ज़्यादा" for the max price, which is not a comparison.)
    expect(switched.reply).toContain('सबसे ज़्यादा');
    expect(switched.reply).not.toContain('Lasalgaon');
  });

  it('says goodbye', async () => {
    const bye = await h.say('धन्यवाद');
    expect(bye.status).toBe('bye');
  });
});

describe('dead ends always get a spoken way out', () => {
  it('offers a way forward when this mandi lacks the crop', async () => {
    const h = harness();
    // Pune has tomato but no onion. The caller leaves with something usable,
    // whether that is a neighbouring mandi or the crops Pune does carry.
    const result = await h.say('पुणे में प्याज़ का भाव');
    expect(result.status).toBe('no_data');
    expect(result.reply.length).toBeGreaterThan(20);
    expect(result.reply).toMatch(/देखूँ|बताऊँ/);
  });

  it('names what the mandi does have when no neighbour helps', async () => {
    const h = harness([
      makeRecord({ market: 'APMC Pune', district: 'Pune', commodity: 'Tomato', source: 'seed' }),
    ]);
    const result = await h.say('पुणे में प्याज़ का भाव');
    expect(result.status).toBe('no_data');
    // The crops actually available, rather than a dead end.
    expect(result.reply).toContain('टमाटर');
  });

  it('does not blame the mandi when the crop is the unknown part', async () => {
    const h = harness();
    const result = await h.say('ड्रैगनफ्रूट का भाव लासलगाँव में');
    expect(result.status).not.toBe('ok');
    // Must not assert the mandi was the problem when Lasalgaon is real.
    expect(result.reply).toContain('फसल');
  });

  it('asks again when it understood nothing', async () => {
    const h = harness();
    const result = await h.say('%%%%');
    expect(result.status).toBe('not_understood');
  });

  it('handles empty input without throwing', async () => {
    const h = harness();
    const result = await h.say('   ');
    expect(result.status).toBe('not_understood');
  });

  it('announces a stale price as unavailable', async () => {
    const h = harness([
      makeRecord({
        market: 'Lasalgaon(Vinchur)',
        district: 'Nashik',
        commodity: 'Onion',
        arrivalDate: '2026-11-01',
        modalPrice: 2000,
        source: 'seed',
      }),
    ]);
    const result = await h.say('लासलगाँव में प्याज़ का भाव');
    expect(result.status).toBe('stale');
    expect(result.reply).toContain('ताज़ा भाव उपलब्ध नहीं है');
    expect(result.reply).toContain('1 नवंबर');
  });
});

describe('the step log', () => {
  it('narrates the turn for the panel, in order', async () => {
    const h = harness();
    await h.say('लासलगाँव में प्याज़ का भाव');

    const stages = h.steps.map((s) => s.stage);
    expect(stages).toEqual(['heard', 'understood', 'fetching', 'fetched', 'answered']);

    expect(h.steps[0]?.text).toContain('सुना');
    expect(h.steps[1]?.text).toContain('Onion');
    expect(h.steps[3]?.text).toContain('2026-11-28');
    // Sequence numbers let the UI order and de-duplicate.
    expect(h.steps.map((s) => s.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('publishes through the hub, replaying to a late subscriber', async () => {
    const hub = new EventHub();
    const logger = silentLogger();
    const store = new PriceStore({ path: ':memory:', logger });
    store.upsertMany(seedRecords());

    const engine = new TurnEngine({
      store,
      service: new PriceService({ store, logger, refreshIntervalMin: 60 }),
      dictionary,
      markets: new MarketIndex(store.listMarkets()),
      parser: new RuleParser(dictionary),
      sessions: new MemorySessionStore(),
      logger,
      onStep: (id, step) => hub.publish(id, step),
      now: () => TODAY,
    });

    await engine.handle({ sessionId: 'late', text: 'लासलगाँव में प्याज़ का भाव' });

    // Subscribing after the turn still shows the whole turn, which is what
    // stops the panel from missing the first step on a fresh page load.
    const seen: Step[] = [];
    hub.subscribe('late', (step) => seen.push(step));
    expect(seen.length).toBe(5);
  });
});

describe('sessions stay separate', () => {
  it('does not leak one caller\'s crop into another\'s conversation', async () => {
    const logger = silentLogger();
    const store = new PriceStore({ path: ':memory:', logger });
    store.upsertMany(seedRecords());

    const engine = new TurnEngine({
      store,
      service: new PriceService({ store, logger, refreshIntervalMin: 60 }),
      dictionary,
      markets: new MarketIndex(store.listMarkets()),
      parser: new RuleParser(dictionary),
      sessions: new MemorySessionStore(),
      logger,
      now: () => TODAY,
    });

    await engine.handle({ sessionId: 'caller-a', text: 'लासलगाँव में प्याज़ का भाव' });
    // Caller B names only a mandi, with no crop of their own.
    const b = await engine.handle({ sessionId: 'caller-b', text: 'लासलगाँव' });
    expect(b.status).toBe('need_commodity');
  });
});
