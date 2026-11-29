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
  // Theni shares the consonant skeleton `thn` with ठाणे (Thane), 1,200km away,
  // and Thanesar shares it too. A real caller discussing Maharashtra mandis
  // asked for Thane and was quoted Theni's onion price as fact.
  { market: 'Theni(Uzhavar Sandhai )', district: 'Theni', state: 'Tamil Nadu' },
  { market: 'Thanesar APMC', district: 'Kurukshetra', state: 'Haryana' },
  { market: 'Kotadwara APMC', district: 'Garhwal (Pauri)', state: 'Uttarakhand' },
  // Spoken "बौध" romanises to `boudh`, "बौद्ध" to `bauddh`, and the data
  // writes it `Boudh`. A caller asked for it twice and was refused both times.
  { market: 'Boudh APMC', district: 'Boudh', state: 'Odisha' },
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

  it('also yields the name without its APMC token', () => {
    // Roughly half the records carry APMC and no caller says it. Indexing the
    // bare name keeps "पुना" scoring against `pune` rather than `apmc pune`,
    // whose first letter belongs to the qualifier instead of the place.
    expect(nameVariants('APMC Pune')).toEqual(['APMC Pune', 'Pune']);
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

describe('a wrong mandi is worse than no mandi', () => {
  /**
   * From the call transcript of 28 Nov. The caller had just been quoted Khed
   * and Lasalgaon, then asked for a mandi in Thane district. There is no Thane
   * in the data at all, but `thane` and `theni` reduce to the same consonant
   * frame, so the lone skeleton hit was returned as a confident answer and the
   * agent read out a Tamil Nadu price — then compared it to Khed's.
   */
  it('does not cross into another state to satisfy a loose name match', () => {
    const result = index.find('ठाणे', {
      preferState: 'Maharashtra',
      preferDistrict: 'Pune',
    });

    expect(result.best).toBeNull();
    expect(result.options).toEqual([]);
  });

  it('offers an uncorroborated loose match as a question, never as a fact', () => {
    // With no conversation context there is nothing to corroborate against,
    // so the caller is asked rather than told.
    const result = index.find('ठाणे');

    expect(result.best).toBeNull();
    expect(result.options.map((o) => o.market)).toEqual(['Theni(Uzhavar Sandhai )']);
  });

  it('does not answer Kota with Kotadwara', () => {
    expect(index.find('कोटा', { preferState: 'Maharashtra' }).best).toBeNull();
  });

  /**
   * The counterweight: transliteration variance must still resolve. Edit
   * distance cannot tell these apart from the collisions above — indaur/indore
   * differ more than thane/theni do — so the test pins both directions.
   */
  it.each([
    ['इंदौर', 'Indore APMC'],
    ['लासलगाँव', 'Lasalgaon(Vinchur)'],
    ['भुसावळ', 'APMC Bhusaval'],
  ])('still resolves %s confidently', (spoken, expected) => {
    expect(index.find(spoken).best?.market).toBe(expected);
  });
});

describe('a district named instead of a mandi', () => {
  /**
   * "नासिक" romanises to `nasik`; the data spells the district "Nashik" →
   * `nashik`. Neither the key nor the consonant frame (`nsk` vs `nshk`)
   * matched, so naming India's best-known onion district returned "not found".
   */
  it.each(['नासिक', 'नाशिक'])('offers the mandis inside %s', (spoken) => {
    const result = index.find(spoken);

    expect(result.options.map((o) => o.market).sort()).toEqual([
      'APMC Yeola',
      'Dindori(Vani)',
      'Lasalgaon(Vinchur)',
    ]);
  });

  it('will not offer a district in the wrong state', () => {
    // `thane` reaches Theni *district* by consonant frame as well.
    expect(index.find('ठाणे', { preferState: 'Maharashtra' }).options).toEqual([]);
  });
});

describe('romanisation choices that carry no meaning', () => {
  /**
   * Devanagari diphthongs have two Latin spellings each and both are in live
   * use — au/ou, ai/e — and gemination is optional on top. None of it ever
   * distinguishes two places, so none of it may prevent a match.
   */
  it.each([
    ['बौध', 'Boudh APMC'],
    ['बौद्ध', 'Boudh APMC'],
    ['इंदौर', 'Indore APMC'],
  ])('resolves %s to %s', (spoken, expected) => {
    expect(index.find(spoken).best?.market).toBe(expected);
  });

  it('does not let the normalisation collapse two real places', () => {
    // thane/theni survive it: the opening vowel still differs.
    expect(index.find('ठाणे', { preferState: 'Maharashtra' }).best).toBeNull();
    expect(index.find('कोटा', { preferState: 'Maharashtra' }).best).toBeNull();
  });
});

describe('a named district outranks a fuzzy market', () => {
  /**
   * The district index matches on spelling, which is far stricter than a
   * fuzzy search across 997 market names, yet fuzzy ran first. So "नासिक"
   * reached Varanasi, "सोलापुर" reached Amalapuram and "जलगाँव" reached
   * Jalagandapuram in Salem, while the correct district sat resolved and
   * unused. A district is where a farmer who cannot recall a mandi starts.
   */
  const wide = new MarketIndex([
    ...MARKETS,
    { market: 'Varanasi APMC', district: 'Varanasi', state: 'Uttar Pradesh' },
    { market: 'Amalapuram APMC', district: 'Dr.B.R.A.Konaseema', state: 'Andhra Pradesh' },
    { market: 'Jalagandapuram(Uzhavar Sandhai )', district: 'Salem', state: 'Tamil Nadu' },
  ]);

  it.each([
    ['नासिक', 'Nashik'],
    ['नाशिक', 'Nashik'],
  ])('resolves %s to mandis inside %s', (spoken, district) => {
    const result = wide.find(spoken);
    const places = [...(result.best === null ? [] : [result.best]), ...result.options];

    expect(places.length).toBeGreaterThan(0);
    for (const place of places) expect(place.district).toBe(district);
  });

  it('does not answer a district with a fuzzily similar market elsewhere', () => {
    const names = wide.find('नासिक').options.map((o) => o.market);
    expect(names).not.toContain('Varanasi APMC');
  });
});

describe('the words a caller wraps a place name in', () => {
  /**
   * From the call of 29 Nov. "नासिक डिस्ट्रिक्ट" and "रोहतास डिस्ट्रिक्ट"
   * both failed, and the caller had to drop the word and ask again. One of
   * them even reached "Atmakur (Nandyal District) APMC", matching on the
   * word district itself. "वाशी मंडी" failed the same way.
   */
  it.each([
    ['नासिक डिस्ट्रिक्ट', 'Nashik'],
    ['नासिक जिला', 'Nashik'],
    ['Nashik district', 'Nashik'],
  ])('reads %s as the district %s', (spoken, district) => {
    expect(index.findDistrict(spoken)).toBe(district);
  });

  it('finds a mandi the caller called a mandi', () => {
    expect(index.find('लासलगाँव मंडी').best?.market).toBe('Lasalgaon(Vinchur)');
  });

  it('keeps a bare qualifier rather than stripping the name to nothing', () => {
    // Someone who says only "मंडी" has given no name, and must not thereby
    // match every market in the index.
    expect(index.find('मंडी').best).toBeNull();
  });
});

describe('callers say the place, not the registered name', () => {
  const wide = new MarketIndex([
    ...MARKETS,
    { market: 'APMC Pimpalgaon Baswant', district: 'Nashik', state: 'Maharashtra' },
  ]);

  /**
   * Pimpalgaon Baswant is India's benchmark onion mandi and nobody says the
   * second word. Before the leading word was indexed, "पिंपळगाव" returned
   * nothing at all.
   */
  it('reaches a multi-word mandi by its leading word', () => {
    const result = wide.find('पिंपळगाव');
    const reached = [...(result.best === null ? [] : [result.best]), ...result.options];

    expect(reached.map((m) => m.market)).toContain('APMC Pimpalgaon Baswant');
  });

  it('does not index a leading word too short to identify anywhere', () => {
    // A three-letter first word would pull in half the index.
    expect(nameVariants('Nav Bharat Market')).not.toContain('Nav');
  });
});

describe('APMC is part of the name a caller says, not part of the place', () => {
  const wide = new MarketIndex([
    ...MARKETS,
    { market: 'Kurnool APMC', district: 'Kurnool', state: 'Andhra Pradesh' },
    { market: 'Dasda APMC', district: 'Rohtas', state: 'Bihar' },
  ]);

  /**
   * From the call of 29 Nov. "कर्नूल एपीएमसी में कांदे का भाव" was refused
   * outright, and the caller noticed: after the same mandi turned up in a
   * regional list moments later they said "आपको पहले कुरनूल बोला था, आप बोले
   * मंडी नहीं है". The Latin "apmc" was being stripped and the Devanagari
   * spelling was not, so the phrase romanised to `karnul epiemasi`.
   */
  it.each([
    ['कर्नूल एपीएमसी', 'Kurnool APMC'],
    ['दासदा एपीएमसी', 'Dasda APMC'],
    // Spelled out letter by letter, which is how it often arrives.
    ['दासदा ए पी एम सी', 'Dasda APMC'],
  ])('reaches %s', (spoken, expected) => {
    const result = wide.find(spoken);
    const reached = [...(result.best === null ? [] : [result.best]), ...result.options];

    expect(reached.map((m) => m.market)).toContain(expected);
  });
});

describe('the conversation state filters, it does not corroborate', () => {
  /**
   * Caught while verifying a demo script. "ठाणे", with Khed in Pune under
   * discussion, came back as Paithan's price stated as fact.
   *
   * Agreeing with the state the caller is already in had been treated as
   * evidence that a fuzzy match was right. Over 1,624 markets some weak
   * match is almost always in the right state, so the guard had quietly
   * become a rubber stamp. The state rejects a match from the far side of
   * the country; only the spelling can promote one.
   */
  const wide = new MarketIndex([
    ...MARKETS,
    { market: 'Paithan', district: 'Chattrapati Sambhajinagar', state: 'Maharashtra' },
  ]);

  it('does not assert a fuzzy match merely because the state agrees', () => {
    const result = wide.find('ठाणे', { preferState: 'Maharashtra' });
    expect(result.best).toBeNull();
  });

  it('still asserts one whose spelling matches', () => {
    expect(wide.find('पैठण', { preferState: 'Maharashtra' }).best?.market).toBe('Paithan');
  });
});
