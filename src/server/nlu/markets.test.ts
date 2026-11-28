import { describe, expect, it } from 'vitest';
import { MarketIndex, nameVariants } from './markets.js';
import type { MarketRef } from '../../shared/types.js';

/** Real market names, spelled exactly as data.gov.in publishes them. */
const MARKETS: MarketRef[] = [
  { market: 'Lasalgaon(Vinchur)', district: 'Nashik', state: 'Maharashtra' },
  { market: 'APMC Yeola', district: 'Nashik', state: 'Maharashtra' },
  { market: 'Dindori(Vani)', district: 'Nashik', state: 'Maharashtra' },
  { market: 'APMC Yawal', district: 'Jalgaon', state: 'Maharashtra' },
  { market: 'APMC Pune', district: 'Pune', state: 'Maharashtra' },
  { market: 'Pune(Moshi)', district: 'Pune', state: 'Maharashtra' },
  { market: 'Pune(Pimpri)', district: 'Pune', state: 'Maharashtra' },
  { market: 'APMC Nagpur', district: 'Nagpur', state: 'Maharashtra' },
  { market: 'Indore APMC', district: 'Indore', state: 'Madhya Pradesh' },
  { market: 'APMC Bhusaval', district: 'Jalgaon', state: 'Maharashtra' },
  // Shares a consonant skeleton with Pune once vowels are dropped, which is
  // why the exact-name tiers must run first.
  { market: 'APMC Pavani', district: 'Bhandara', state: 'Maharashtra' },
];

const index = new MarketIndex(MARKETS);

describe('nameVariants', () => {
  it('yields the full name and each bracketed part', () => {
    // Callers say "Lasalgaon", never "Lasalgaon(Vinchur)".
    expect(nameVariants('Lasalgaon(Vinchur)')).toEqual([
      'Lasalgaon(Vinchur)',
      'Lasalgaon',
      'Vinchur',
    ]);
  });

  it('leaves a plain name alone', () => {
    expect(nameVariants('APMC Pune')).toEqual(['APMC Pune']);
  });
});

describe('resolving a mandi from Devanagari speech', () => {
  it.each([
    ['लासलगाँव', 'Lasalgaon(Vinchur)'],
    ['विंचूर', 'Lasalgaon(Vinchur)'],
    ['नागपुर', 'APMC Nagpur'],
    ['इंदौर', 'Indore APMC'],
    ['मोशी', 'Pune(Moshi)'],
    ['पिंपरी', 'Pune(Pimpri)'],
    ['भुसावळ', 'APMC Bhusaval'],
  ])('resolves %s to %s', (spoken, expected) => {
    expect(index.find(spoken).best?.market).toBe(expected);
  });

  it('prefers the market whose whole name was said', () => {
    // "पुणे" must give APMC Pune, not a menu of the three Pune yards that
    // merely contain the word.
    expect(index.find('पुणे').best?.market).toBe('APMC Pune');
  });

  it('separates mandis that share a consonant skeleton', () => {
    // Pune and Pavani both reduce to "pn". The exact-name tiers resolve each
    // to itself rather than offering a menu of two unrelated districts.
    expect(index.find('पुणे').best?.market).toBe('APMC Pune');
    expect(index.find('पवनी').best?.market).toBe('APMC Pavani');
  });

  it('accepts Latin input too', () => {
    expect(index.find('lasalgaon').best?.market).toBe('Lasalgaon(Vinchur)');
    expect(index.find('Pune').best?.market).toBe('APMC Pune');
  });
});

describe('ambiguity is asked about, never guessed', () => {
  it('offers both mandis when two real names collide', () => {
    const result = index.find('येवला');
    expect(result.best).toBeNull();
    const names = result.options.map((o) => o.market);
    expect(names).toContain('APMC Yeola');
    expect(names).toContain('APMC Yawal');
  });

  it('never offers more than three options', () => {
    // More than three is unreadable on a phone and unusable on a keypad.
    for (const query of ['येवला', 'नाशिक', 'पुणे', 'अ']) {
      expect(index.find(query).options.length).toBeLessThanOrEqual(3);
    }
  });

  it('treats a district name as a request for its markets', () => {
    // A farmer naming their district is being perfectly reasonable.
    const result = index.find('नाशिक');
    expect(result.best).toBeNull();
    expect(result.options.length).toBeGreaterThan(1);
    expect(result.options.every((o) => o.district === 'Nashik')).toBe(true);
  });
});

describe('nonsense must not resolve', () => {
  it.each(['ढिंढोरा', 'कुछ भी नहीं', 'zzzzzz', '', '   ', '???'])(
    'returns nothing for %s',
    (query) => {
      const result = index.find(query);
      expect(result.best).toBeNull();
      expect(result.options).toEqual([]);
    },
  );

  it('does not invent a far-away mandi for an invented village', () => {
    // At a looser threshold this resolved confidently to a Gujarat mandi.
    // A wrong district is the worst failure this system can produce.
    expect(index.find('ढिंढोरा').best).toBeNull();
  });
});

describe('the index tracks the store', () => {
  it('starts empty and reports its size', () => {
    const empty = new MarketIndex([]);
    expect(empty.size).toBe(0);
    expect(empty.find('पुणे').best).toBeNull();
  });

  it('picks up markets added by a refresh', () => {
    const live = new MarketIndex([]);
    expect(live.find('लासलगाँव').best).toBeNull();

    live.rebuild(MARKETS);
    expect(live.size).toBe(MARKETS.length);
    expect(live.find('लासलगाँव').best?.market).toBe('Lasalgaon(Vinchur)');
  });

  it('collapses duplicate spellings of one mandi into one option', () => {
    const dupes = new MarketIndex([
      { market: 'APMC Pune', district: 'Pune', state: 'Maharashtra' },
      { market: 'apmc pune', district: 'Pune', state: 'Maharashtra' },
      { market: 'APMC  Pune ', district: 'Pune', state: 'Maharashtra' },
    ]);
    const result = dupes.find('पुणे');
    // Offering "Pune, Pune, Pune" as options 1-3 would be worse than one answer.
    expect(result.options.length).toBeLessThanOrEqual(1);
  });
});
