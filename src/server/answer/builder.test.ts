import { describe, expect, it } from 'vitest';
import { AnswerBuilder, daysBetween, describeDate, formatRupees } from './builder.js';
import { loadCommodityDictionary } from '../nlu/commodities.js';
import { makeRecord } from '../../test/helpers.js';

const dictionary = loadCommodityDictionary('data/commodities.json');
/** Fixed "today" so date wording is deterministic. */
const TODAY = new Date('2026-11-28T10:00:00Z');

function builder(today: Date = TODAY): AnswerBuilder {
  return new AnswerBuilder({ dictionary, today });
}

describe('formatRupees', () => {
  it('groups the way an Indian reader expects', () => {
    // en-IN groups by lakh, not by thousand: 1,85,000 rather than 185,000.
    expect(formatRupees(1850)).toBe('1,850');
    expect(formatRupees(185000)).toBe('1,85,000');
    expect(formatRupees(900)).toBe('900');
  });

  it('rounds to whole rupees, because paise are noise when spoken', () => {
    expect(formatRupees(1850.4)).toBe('1,850');
    expect(formatRupees(1850.6)).toBe('1,851');
  });
});

describe('date arithmetic', () => {
  it('counts whole days regardless of clock time', () => {
    expect(daysBetween('2026-11-28', TODAY)).toBe(0);
    expect(daysBetween('2026-11-27', TODAY)).toBe(1);
    expect(daysBetween('2026-11-21', TODAY)).toBe(7);
  });

  it('returns NaN for an unreadable date rather than a wrong number', () => {
    expect(Number.isNaN(daysBetween('not-a-date', TODAY))).toBe(true);
  });
});

describe('describeDate', () => {
  it('says आज and कल for today and yesterday', () => {
    expect(describeDate('2026-11-28', TODAY)).toBe('आज');
    expect(describeDate('2026-11-27', TODAY)).toBe('कल');
  });

  it('spells out anything older, because कल also means tomorrow', () => {
    // Using "परसों" for two days ago would be ambiguous in exactly the way a
    // price date must not be.
    expect(describeDate('2026-11-26', TODAY)).toBe('26 नवंबर');
    expect(describeDate('2026-11-20', TODAY)).toBe('20 नवंबर');
  });

  it('adds the year only when it is not the current one', () => {
    expect(describeDate('2025-12-15', TODAY)).toBe('15 दिसंबर 2025');
  });
});

describe('the price answer', () => {
  it('states the date, the quintal price and the per-kg conversion', () => {
    const reply = builder().price(makeRecord({ modalPrice: 1850, minPrice: 1200, maxPrice: 2100 }));

    expect(reply).toContain('आज');
    expect(reply).toContain('1,850 रुपये क्विंटल');
    // 1850/100 = 18.5, rounded to 19, hedged with लगभग because it is derived.
    expect(reply).toContain('लगभग 19 रुपये किलो');
    expect(reply).toContain('सबसे कम 1,200');
    expect(reply).toContain('सबसे ज़्यादा 2,100');
  });

  it('names the crop in Devanagari, not as the upstream English', () => {
    const reply = builder().price(makeRecord({ commodity: 'Onion' }));
    expect(reply).toContain('प्याज़');
    expect(reply).not.toContain('Onion');
  });

  it('drops the sub-yard qualifier and the APMC noise when speaking a mandi', () => {
    // A caller who asked for Lasalgaon should hear "Lasalgaon", not
    // "Lasalgaon(Vinchur)" — and "APMC" means nothing to them.
    expect(builder().price(makeRecord({ market: 'Lasalgaon(Vinchur)' }))).toContain('Lasalgaon');
    expect(builder().price(makeRecord({ market: 'Lasalgaon(Vinchur)' }))).not.toContain('Vinchur');
    expect(builder().price(makeRecord({ market: 'APMC Yeola' }))).not.toContain('APMC');
  });

  it("says the record's own date, never today's, for an older record", () => {
    const reply = builder().price(makeRecord({ arrivalDate: '2026-11-27' }));
    expect(reply).toContain('कल');
    expect(reply).not.toContain('आज');
  });
});

describe('staleness', () => {
  it('treats a week-old record as still quotable', () => {
    expect(builder().isStale(makeRecord({ arrivalDate: '2026-11-21' }))).toBe(false);
  });

  it('treats anything older than a week as stale', () => {
    expect(builder().isStale(makeRecord({ arrivalDate: '2026-11-20' }))).toBe(true);
  });

  it('announces a stale record as unavailable rather than as a price', () => {
    // Presented as a normal price, a three-week-old number would mislead even
    // with its date attached.
    const reply = builder().stalePrice(makeRecord({ arrivalDate: '2026-11-05', modalPrice: 1700 }));
    expect(reply).toContain('ताज़ा भाव उपलब्ध नहीं है');
    expect(reply).toContain('5 नवंबर');
    expect(reply).toContain('1,700');
  });

  it('treats an unreadable date as stale, never as current', () => {
    expect(builder().isStale(makeRecord({ arrivalDate: 'garbage' }))).toBe(true);
  });
});

describe('comparison between two mandis', () => {
  const lasalgaon = makeRecord({ market: 'Lasalgaon(Vinchur)', modalPrice: 2800 });

  it('says how much more', () => {
    const reply = builder().comparison(
      makeRecord({ market: 'Pimpalgaon', modalPrice: 3100 }),
      lasalgaon,
    );
    expect(reply).toContain('300 रुपये ज़्यादा');
    expect(reply).toContain('Lasalgaon');
  });

  it('says how much less', () => {
    const reply = builder().comparison(
      makeRecord({ market: 'APMC Yeola', modalPrice: 2300 }),
      lasalgaon,
    );
    expect(reply).toContain('500 रुपये कम');
  });

  it('says equal rather than "0 रुपये ज़्यादा"', () => {
    const reply = builder().comparison(
      makeRecord({ market: 'APMC Yeola', modalPrice: 2800 }),
      lasalgaon,
    );
    expect(reply).toContain('बराबर');
    // Not phrased as a difference at all. (Checking for the absence of
    // "0 रुपये" would be wrong: "2,800 रुपये" contains it as a substring.)
    expect(reply).not.toContain('रुपये ज़्यादा');
    expect(reply).not.toContain('रुपये कम');
  });

  it('carries the date of the mandi being quoted', () => {
    const reply = builder().comparison(
      makeRecord({ market: 'APMC Yeola', modalPrice: 2300, arrivalDate: '2026-11-27' }),
      lasalgaon,
    );
    expect(reply).toContain('कल');
  });
});

describe('the disambiguation menu', () => {
  const options = [
    { market: 'Lasalgaon(Vinchur)', district: 'Nashik' },
    { market: 'APMC Yeola', district: 'Nashik' },
    { market: 'Dindori(Vani)', district: 'Nashik' },
    { market: 'Fourth Market', district: 'Nashik' },
  ];

  it('reads at most three options, whatever it is handed', () => {
    const reply = builder().chooseMarket(options);
    expect(reply).toContain('1 दबाइए');
    expect(reply).toContain('2 दबाइए');
    expect(reply).toContain('3 दबाइए');
    expect(reply).not.toContain('4 दबाइए');
    expect(reply).not.toContain('Fourth');
  });

  it('offers the spoken route too, since the phone cannot rely on DTMF', () => {
    expect(builder().chooseMarket(options)).toContain('या मंडी का नाम बोलिए');
  });
});

describe('the dead-end lines', () => {
  it('offers a named neighbour when this mandi has no price', () => {
    const reply = builder().noDataHereOfferNearby('Onion', { market: 'APMC Yeola' });
    expect(reply).toContain('प्याज़');
    expect(reply).toContain('Yeola');
    expect(reply).toContain('देखूँ?');
  });

  it('is every line in Devanagari, since synthesis reads it far better', () => {
    const b = builder();
    for (const line of [
      b.greeting(),
      b.help(),
      b.goodbye(),
      b.askCommodity(),
      b.askMarket(),
      b.notUnderstood(),
      b.commodityNotFound(),
      b.marketNotFound(),
      b.cropOrMarketNotFound(),
      b.stillLooking(),
    ]) {
      expect(line, line).toMatch(/[ऀ-ॿ]/);
    }
  });
});
