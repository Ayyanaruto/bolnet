import { describe, expect, it } from 'vitest';
import {
  checkPrices,
  clean,
  matchKey,
  parseArrivalDate,
  sameEntity,
  toIndianDate,
} from './normalize.js';

describe('clean', () => {
  it('trims and collapses the whitespace upstream actually sends', () => {
    // Real values observed in the feed.
    expect(clean('APMC Shrirampur ')).toBe('APMC Shrirampur');
    expect(clean('APMC  Chimur')).toBe('APMC Chimur');
    expect(clean('  Pune(Moshi) ')).toBe('Pune(Moshi)');
  });
});

describe('matchKey', () => {
  it('collapses the spellings of one mandi to a single key', () => {
    const expected = 'pune';
    expect(matchKey('APMC Pune')).toBe(expected);
    expect(matchKey('apmc pune')).toBe(expected);
    expect(matchKey('Pune APMC ')).toBe(expected);
    expect(matchKey('Pune (APMC)')).toBe(expected);
  });

  it('treats punctuation as insignificant', () => {
    expect(matchKey('Pune(Moshi)')).toBe(matchKey('Pune Moshi'));
    expect(matchKey('Red gram/Arhar/Tur(whole)')).toBe('red gram arhar tur whole');
  });

  it('keeps genuinely different markets apart', () => {
    expect(matchKey('Pune(Moshi)')).not.toBe(matchKey('Pune(Pimpri)'));
    expect(matchKey('Lasalgaon')).not.toBe(matchKey('Pimpalgaon'));
  });

  it('does not collapse a market whose only word is APMC-like', () => {
    // 'apmc' is dropped, so a name must still carry something distinctive.
    expect(matchKey('APMC Nagpur')).toBe('nagpur');
    expect(matchKey('Nagpur')).toBe('nagpur');
  });
});

describe('sameEntity', () => {
  it('accepts the row upstream was actually asked for', () => {
    expect(sameEntity('APMC Pune ', 'Pune')).toBe(true);
  });

  it('rejects the unrelated markets a tokenised filter drags in', () => {
    // The real hazard: these all came back for filters[market]=APMC Pune.
    expect(sameEntity('Fatehabad APMC', 'APMC Pune')).toBe(false);
    expect(sameEntity('Morbi APMC', 'APMC Pune')).toBe(false);
    expect(sameEntity('Pune(Moshi)', 'APMC Pune')).toBe(false);
  });

  it('keeps similar commodity names distinct', () => {
    expect(sameEntity('Bengal Gram(Gram)(Whole)', 'Black Gram(Urd Beans)(Whole)')).toBe(false);
    expect(sameEntity('Onion', 'Onion Green')).toBe(false);
    expect(sameEntity('Paddy(Common)', 'Paddy(Basmati)')).toBe(false);
  });
});

describe('parseArrivalDate', () => {
  it('reads the DD/MM/YYYY the feed sends', () => {
    expect(parseArrivalDate('28/11/2026')).toBe('2026-11-28');
    expect(parseArrivalDate('1/2/2026')).toBe('2026-02-01');
  });

  it('reads day-first, never month-first', () => {
    // 11/12 is 11 December, not 12 November. Getting this backwards would make
    // every spoken date wrong for most of the month.
    expect(parseArrivalDate('11/12/2026')).toBe('2026-12-11');
  });

  it('returns null rather than guessing on anything unreadable', () => {
    for (const bad of ['2026-11-28', '31/02/2026', '32/11/2026', '28/13/2026', '', 'yesterday']) {
      expect(parseArrivalDate(bad), bad).toBeNull();
    }
  });

  it('round-trips through the Indian format', () => {
    expect(toIndianDate('2026-11-28')).toBe('28/11/2026');
  });
});

describe('checkPrices', () => {
  it('accepts an ordinary row', () => {
    expect(checkPrices({ minPrice: 1200, maxPrice: 2100, modalPrice: 1850 })).toBeNull();
  });

  it('rejects the implausible rows the official feed really publishes', () => {
    // Observed live: Potato at 0.12, Green Chilli at 0.01, Onion at 15.
    expect(checkPrices({ minPrice: 0.12, maxPrice: 0.12, modalPrice: 0.12 })).toBe('below_floor');
    expect(checkPrices({ minPrice: 0.01, maxPrice: 0.01, modalPrice: 0.01 })).toBe('below_floor');
    expect(checkPrices({ minPrice: 15, maxPrice: 15, modalPrice: 15 })).toBe('below_floor');
  });

  it('rejects an internally inconsistent row', () => {
    expect(checkPrices({ minPrice: 2000, maxPrice: 1000, modalPrice: 1500 })).toBe(
      'inconsistent_range',
    );
    expect(checkPrices({ minPrice: 1000, maxPrice: 2000, modalPrice: 2500 })).toBe(
      'inconsistent_range',
    );
  });

  it('rejects non-numeric prices', () => {
    expect(checkPrices({ minPrice: Number.NaN, maxPrice: 1, modalPrice: 1 })).toBe('non_finite');
  });

  it('still accepts genuinely expensive crops', () => {
    // Cardamom trades near 2-3 lakh per quintal; a tight ceiling would reject
    // real data, which is a worse failure than passing an outlier.
    expect(checkPrices({ minPrice: 200_000, maxPrice: 320_000, modalPrice: 280_000 })).toBeNull();
  });
});
