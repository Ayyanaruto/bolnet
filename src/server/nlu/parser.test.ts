/**
 * Parser tests.
 *
 * The brief asks for at least 25 utterances across Hindi, Marathi and Hinglish
 * in both scripts. They are listed as data rather than prose because the value
 * here is breadth: a farmer in Nashik and one in Indore phrase the same
 * question differently, and the rule parser is the no-key path that has to
 * carry both.
 */

import { describe, expect, it } from 'vitest';
import { RuleParser } from './parser.js';
import { loadCommodityDictionary } from './commodities.js';

const dictionary = loadCommodityDictionary('data/commodities.json');
const parser = new RuleParser(dictionary);

describe('price queries across languages and scripts', () => {
  const cases: Array<{ said: string; crop: string | null; marketHas?: string; note: string }> = [
    // --- Devanagari Hindi ---
    { said: 'लासलगाँव मंडी में प्याज़ का भाव क्या है?', crop: 'Onion', marketHas: 'लासलगाँव', note: 'the scripted question' },
    { said: 'पुणे में टमाटर का भाव', crop: 'Tomato', marketHas: 'पुणे', note: 'bare form' },
    { said: 'इंदौर में आलू कितने का है', crop: 'Potato', marketHas: 'इंदौर', note: 'kitne ka' },
    { said: 'नागपुर मंडी में गेहूं का रेट बताइए', crop: 'Wheat', marketHas: 'नागपुर', note: 'rate bataiye' },
    { said: 'सोयाबीन का भाव नागपुर में', crop: 'Soyabean', marketHas: 'नागपुर', note: 'crop first' },
    { said: 'मुझे चना का दाम जानना है पुणे मंडी का', crop: 'Bengal Gram(Gram)(Whole)', note: 'daam' },
    { said: 'हरी मिर्च का भाव पुणे', crop: 'Green Chilli', note: 'two-word crop beats "mirch" alone' },
    { said: 'लाल मिर्च का भाव', crop: 'Dry Chillies', note: 'distinguished from green' },
    { said: 'कपास का भाव क्या चल रहा है', crop: 'Cotton', note: 'no mandi named' },
    { said: 'लहसुन का भाव इंदौर में', crop: 'Garlic', marketHas: 'इंदौर', note: 'garlic' },
    { said: 'अरहर का भाव', crop: 'Red gram/Arhar/Tur(whole)', note: 'arhar/tur' },

    // --- Marathi words, as spoken in Maharashtra ---
    { said: 'लासलगाँव मध्ये कांदा भाव काय आहे', crop: 'Onion', marketHas: 'लासलगाँव', note: 'Marathi: kanda, madhye, kay ahe' },
    { said: 'बटाटा चा भाव पुणे', crop: 'Potato', note: 'Marathi: batata' },
    { said: 'हरभरा भाव सांगा', crop: 'Bengal Gram(Gram)(Whole)', note: 'Marathi: harbhara, sanga' },
    { said: 'कापूस चा भाव किती आहे', crop: 'Cotton', note: 'Marathi: kapus, kiti' },
    { said: 'गहू भाव नागपुर', crop: 'Wheat', marketHas: 'नागपुर', note: 'Marathi: gahu' },

    // --- Romanised Hinglish, as typed or mis-transcribed ---
    { said: 'lasalgaon me pyaz ka bhav', crop: 'Onion', marketHas: 'lasalgaon', note: 'latin' },
    { said: 'pune mein tamatar ka rate kya hai', crop: 'Tomato', marketHas: 'pune', note: 'latin' },
    { said: 'kanda bhav lasalgaon', crop: 'Onion', marketHas: 'lasalgaon', note: 'latin Marathi' },
    { said: 'aloo ka daam indore', crop: 'Potato', marketHas: 'indore', note: 'latin' },
    { said: 'gehu ka bhav nagpur mandi', crop: 'Wheat', marketHas: 'nagpur', note: 'latin' },
    { said: 'onion price lasalgaon', crop: 'Onion', marketHas: 'lasalgaon', note: 'English' },
    { said: 'soyabean ka bhav', crop: 'Soyabean', note: 'latin, no mandi' },
    { said: 'pyaaz pune', crop: 'Onion', marketHas: 'pune', note: 'misspelling, two words only' },
    { said: 'bhindi ka bhav pune me', crop: 'Bhindi(Ladies Finger)', note: 'verified canonical name' },
    { said: 'moong ka bhav', crop: 'Green Gram(Moong)(Whole)', note: 'verified canonical name' },
    { said: 'lehsun ka rate', crop: 'Garlic', note: 'latin garlic' },
  ];

  it.each(cases)('reads "$said" ($note)', ({ said, crop, marketHas }) => {
    const result = parser.parse(said);

    expect(result.intent).toBe('price_query');
    if (crop === null) expect(result.commodity).toBeUndefined();
    else expect(result.commodity).toBe(crop);

    if (marketHas !== undefined) {
      expect(result.market?.toLowerCase()).toContain(marketHas.toLowerCase());
    }
  });

  it('covers at least the 25 utterances the brief asks for', () => {
    expect(cases.length).toBeGreaterThanOrEqual(25);
  });

  it('strips the scaffolding, leaving only the mandi name', () => {
    // "भाव", "मंडी", "में", "क्या है" must not reach the market index.
    const result = parser.parse('लासलगाँव मंडी में प्याज़ का भाव क्या है?');
    expect(result.market).toBe('लासलगाँव');
  });
});

describe('follow-ups', () => {
  it('reads a bare mandi as a follow-up when a crop is under discussion', () => {
    const result = parser.parse('पिंपलगाँव का?', { lastCommodity: 'Onion' });
    expect(result.intent).toBe('followup_market');
    expect(result.market).toContain('पिंपलगाँव');
  });

  it('is more confident when the caller signals continuation', () => {
    const withHint = parser.parse('और पिंपलगाँव का?', { lastCommodity: 'Onion' });
    const without = parser.parse('पिंपलगाँव का?', { lastCommodity: 'Onion' });
    expect(withHint.confidence).toBeGreaterThan(without.confidence);
  });

  it('reads a new crop as a fresh query, not a follow-up', () => {
    const result = parser.parse('अब टमाटर का?', { lastCommodity: 'Onion' });
    expect(result.intent).toBe('price_query');
    expect(result.commodity).toBe('Tomato');
  });

  it('without prior context, a bare mandi is still a price query', () => {
    // No crop to inherit, so the engine will ask which crop.
    const result = parser.parse('पिंपलगाँव का?');
    expect(result.intent).toBe('price_query');
    expect(result.commodity).toBeUndefined();
  });
});

describe('conversational intents', () => {
  it.each([
    ['फिर से बोलिए', 'repeat'],
    ['दोबारा बताइए', 'repeat'],
    ['repeat please', 'repeat'],
    ['पुन्हा सांगा', 'repeat'],
    ['मदद चाहिए', 'help'],
    ['help', 'help'],
    ['क्या कर सकते हैं आप', 'help'],
    ['धन्यवाद', 'bye'],
    ['बस', 'bye'],
    ['bye', 'bye'],
    ['शुक्रिया', 'bye'],
    ['नमस्ते', 'greeting'],
    ['नमस्कार', 'greeting'],
    ['hello', 'greeting'],
  ])('reads "%s" as %s', (said, intent) => {
    expect(parser.parse(said).intent).toBe(intent);
  });

  it('a greeting that also names a crop is a price query', () => {
    // Politeness must not swallow the question.
    const result = parser.parse('नमस्ते, पुणे में टमाटर का भाव');
    expect(result.intent).toBe('price_query');
    expect(result.commodity).toBe('Tomato');
  });

  it('"फिर से बोलिए" is never read as a price query', () => {
    // It contains no crop, so a naive parser would fall through to asking
    // which crop — and the caller would never get their number repeated.
    expect(parser.parse('फिर से बोलिए').intent).toBe('repeat');
  });
});

describe('menu choices', () => {
  it.each([
    ['1', 1],
    ['2', 2],
    ['3', 3],
    ['२', 2],
    ['पहला', 1],
    ['दूसरा', 2],
    ['तीसरा', 3],
    ['first', 1],
    ['दो', 2],
  ])('reads "%s" as option %i when a menu is open', (said, choice) => {
    const result = parser.parse(said, { awaitingChoice: true });
    expect(result.intent).toBe('menu_choice');
    expect(result.choice).toBe(choice);
  });

  it('ignores digits when no menu is open', () => {
    // Otherwise a stray "2" would silently pick something.
    expect(parser.parse('2').intent).not.toBe('menu_choice');
  });

  it('does not read a quantity as a menu choice', () => {
    // "दो किलो" is two kilos, not option 2.
    const result = parser.parse('दो किलो प्याज़', { awaitingChoice: true });
    expect(result.intent).not.toBe('menu_choice');
  });
});

describe('inputs that must not produce a guess', () => {
  it('returns unknown for empty input', () => {
    expect(parser.parse('').intent).toBe('unknown');
    expect(parser.parse('   ').intent).toBe('unknown');
  });

  it('does not invent a crop that is not in the dictionary', () => {
    // An unrecognised crop must reach the caller as "not found", never as a
    // price for something adjacent.
    const result = parser.parse('ड्रैगनफ्रूट का भाव');
    expect(result.commodity).toBeUndefined();
  });

  it('reports whether a known crop was actually named', () => {
    expect(parser.namedKnownCommodity('प्याज़ का भाव')).toBe(true);
    expect(parser.namedKnownCommodity('ड्रैगनफ्रूट का भाव')).toBe(false);
    expect(parser.namedKnownCommodity('')).toBe(false);
  });
});
