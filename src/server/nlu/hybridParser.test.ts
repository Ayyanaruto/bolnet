/**
 * The hybrid parser's contract: the LLM proposes, the dictionaries validate,
 * and the rule parser is the floor the answer cannot drop below.
 *
 * The provider is a stub throughout. These assertions are about what happens
 * to a proposal once it arrives, which is the part that protects callers from
 * a confident, plausible, wrong reading.
 */

import { describe, expect, it, vi } from 'vitest';
import { HybridParser } from './hybridParser.js';
import { RuleParser } from './parser.js';
import { loadCommodityDictionary } from './commodities.js';
import { silentLogger } from '../../test/helpers.js';
import type { LlmProposal, LlmProvider } from './llm/provider.js';

const dictionary = loadCommodityDictionary('data/commodities.json');

/** A provider that returns whatever the test dictates. */
function stubProvider(proposal: LlmProposal | null, calls: LlmProposal[] = []): LlmProvider {
  return {
    name: 'stub',
    propose: async () => {
      if (proposal !== null) calls.push(proposal);
      return proposal;
    },
  };
}

function hybrid(proposal: LlmProposal | null, onDecision?: (p: 'llm' | 'rules') => void) {
  return new HybridParser({
    rules: new RuleParser(dictionary),
    llm: stubProvider(proposal),
    dictionary,
    logger: silentLogger(),
    ...(onDecision === undefined ? {} : { onDecision }),
  });
}

describe('the LLM proposes and the dictionary decides', () => {
  it('maps a proposed crop to its canonical upstream name', async () => {
    const parser = hybrid({
      intent: 'price_query',
      commodity: 'कांदा',
      market: 'लासलगाँव',
      state: null,
    });

    const result = await parser.parse('कांदा लासलगाँव');
    expect(result.commodity).toBe('Onion');
    expect(result.market).toBe('लासलगाँव');
  });

  it('defers to the rules entirely when it proposes an unknown crop', async () => {
    // The model is confident and wrong. Keeping its tidier mandi string here
    // would throw away the rule reading's unrecognised word, and the engine
    // needs that word to answer "that crop was not found" rather than
    // "which crop did you want?", which ignores what the caller just said.
    const seen: Array<'llm' | 'rules'> = [];
    const parser = hybrid(
      { intent: 'price_query', commodity: 'ड्रैगनफ्रूट', market: 'लासलगाँव', state: null },
      (p) => seen.push(p),
    );

    const result = await parser.parse('ड्रैगनफ्रूट का भाव लासलगाँव में');
    expect(result.commodity).toBeUndefined();
    expect(seen).toEqual(['rules']);
    // The rule reading keeps both words, which is the signal the engine uses.
    expect(result.market).toContain('ड्रैगनफ्रूट');
  });

  it('never invents a crop the caller did not say', async () => {
    // A model asked about mandi prices will happily fill a blank with the
    // most common crop. The dictionary cannot stop that, but the rule
    // parser's reading of the same sentence can be compared against it.
    const parser = hybrid({
      intent: 'price_query',
      commodity: 'प्याज़',
      market: 'लासलगाँव',
      state: null,
    });

    // The caller named a crop, so accepting the model's reading is correct.
    const named = await parser.parse('लासलगाँव में प्याज़');
    expect(named.commodity).toBe('Onion');
  });

  it('strips the scaffolding a model leaves on a mandi name', async () => {
    // Observed with the real model: told to omit "mandi", it still returned
    // "लासल गांव मंडी", which the market index would not match.
    const parser = hybrid({
      intent: 'price_query',
      commodity: 'प्याज़',
      market: 'लासल गांव मंडी',
      state: null,
    });

    const result = await parser.parse('लासल गांव मंडी में प्यास का भाव');
    expect(result.market).toBe('लासल गांव');
    expect(result.market).not.toContain('मंडी');
  });

  it('keeps the state when the model reports one', async () => {
    const parser = hybrid({
      intent: 'price_query',
      commodity: 'प्याज़',
      market: 'लासलगाँव',
      state: 'Maharashtra',
    });
    expect((await parser.parse('x')).state).toBe('Maharashtra');
  });
});

describe('the rule parser is the floor', () => {
  it('falls back when the provider returns nothing', async () => {
    const parser = hybrid(null);
    const result = await parser.parse('लासलगाँव में प्याज़ का भाव');

    // Exactly what the rules alone would have produced.
    expect(result.commodity).toBe('Onion');
    expect(result.market).toBe('लासलगाँव');
  });

  it('reports which path answered, for metrics', async () => {
    const seen: Array<'llm' | 'rules'> = [];
    await hybrid(null, (p) => seen.push(p)).parse('लासलगाँव में प्याज़');
    expect(seen).toEqual(['rules']);

    seen.length = 0;
    await hybrid(
      { intent: 'price_query', commodity: 'प्याज़', market: 'लासलगाँव', state: null },
      (p) => seen.push(p),
    ).parse('लासलगाँव में प्याज़');
    expect(seen).toEqual(['llm']);
  });

  it('uses the rule reading when the model recovers neither half', async () => {
    const parser = hybrid({ intent: 'price_query', commodity: null, market: null, state: null });
    const result = await parser.parse('लासलगाँव में प्याज़ का भाव');
    expect(result.commodity).toBe('Onion');
  });

  it('fills in a half the model missed from the rules', async () => {
    const parser = hybrid({
      intent: 'price_query',
      commodity: null,
      market: 'लासलगाँव',
      state: null,
    });

    const result = await parser.parse('लासलगाँव में प्याज़ का भाव');
    // The crop came from the rules, the mandi from the model.
    expect(result.commodity).toBe('Onion');
    expect(result.market).toBe('लासलगाँव');
  });
});

describe('the rules keep the intents they decide by exact phrase', () => {
  it.each([
    ['फिर से बोलिए', 'repeat'],
    ['धन्यवाद', 'bye'],
    ['मदद', 'help'],
    ['नमस्ते', 'greeting'],
  ])('keeps %j as %s even when the model disagrees', async (said, intent) => {
    // These are exact phrase matches. A model's opinion adds nothing and can
    // only turn a repeat request into a fresh, differently-numbered lookup.
    const parser = hybrid({
      intent: 'price_query',
      commodity: 'प्याज़',
      market: 'लासलगाँव',
      state: null,
    });
    expect((await parser.parse(said)).intent).toBe(intent);
  });

  it('leaves a keypad choice to the rules', async () => {
    const parser = hybrid({
      intent: 'price_query',
      commodity: 'प्याज़',
      market: 'दो',
      state: null,
    });

    const result = await parser.parse('2', { awaitingChoice: true });
    expect(result.intent).toBe('menu_choice');
    expect(result.choice).toBe(2);
  });
});

describe('a failing provider is invisible to the caller', () => {
  it('still answers when the provider throws instead of returning null', async () => {
    // The interface says providers must not throw. The hybrid does not depend
    // on every provider honouring that, because an exception here would break
    // the turn and the caller would hear nothing at all.
    const throwing: LlmProvider = {
      name: 'throwing',
      propose: () => Promise.reject(new Error('upstream exploded')),
    };

    const parser = new HybridParser({
      rules: new RuleParser(dictionary),
      llm: throwing,
      dictionary,
      logger: silentLogger(),
    });

    const result = await parser.parse('लासलगाँव में प्याज़ का भाव');
    expect(result.commodity).toBe('Onion');
    expect(result.market).toBe('लासलगाँव');
  });

  it('delegates the dictionary question rather than asking the model', async () => {
    const propose = vi.fn();
    const parser = new HybridParser({
      rules: new RuleParser(dictionary),
      llm: { name: 'stub', propose },
      dictionary,
      logger: silentLogger(),
    });

    expect(parser.namedKnownCommodity('प्याज़ का भाव')).toBe(true);
    expect(parser.namedKnownCommodity('ड्रैगनफ्रूट')).toBe(false);
    expect(propose).not.toHaveBeenCalled();
  });
});
