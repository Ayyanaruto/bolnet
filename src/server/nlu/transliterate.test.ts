import { describe, expect, it } from 'vitest';
import { isDevanagari, matchForms, normalizeLatin, skeleton, toLatin } from './transliterate.js';

describe('toLatin', () => {
  it('drops the inherent vowel at the end of a word', () => {
    // Hindi does not pronounce it there: गाँव is "gaon", never "gaava".
    expect(toLatin('पुणे')).toBe('pune');
    expect(toLatin('नाशिक')).toBe('nashik');
  });

  it('renders the -गाँव ending the way English spells it', () => {
    // Without this, लासलगाँव becomes "lasalaganv" and never matches the
    // record "Lasalgaon" — the one mandi the demo script depends on.
    expect(toLatin('लासलगाँव')).toBe('lasalagaon');
    expect(toLatin('पिंपलगाँव')).toBe('pimpalagaon');
  });

  it('assimilates the nasal to a following labial', () => {
    expect(toLatin('पिंपरी')).toBe('pimpari'); // Pimpri, not "pinpari"
    expect(toLatin('संगली')).toBe('sangali'); // Sangli keeps the n
  });

  it('reads a nukta even when it arrives decomposed', () => {
    // U+0958-U+095F are Unicode composition exclusions, so NFC splits ज़ into
    // ज + ़ rather than joining it.
    expect(toLatin('प्याज़')).toBe('pyaz');
    expect(toLatin('ज़')).toBe('z');
  });

  it('handles the Marathi retroflex ळ', () => {
    expect(toLatin('भुसावळ')).toBe('bhusaval');
  });

  it('suppresses the vowel after a virama', () => {
    expect(toLatin('श्रीरामपुर')).toBe('shriramapur');
  });

  it('converts Devanagari digits', () => {
    expect(toLatin('२')).toBe('2');
    expect(toLatin('१०')).toBe('10');
  });

  it('passes Latin text through unchanged, so mixed input works', () => {
    expect(toLatin('Lasalgaon')).toBe('Lasalgaon');
    expect(toLatin('Lasalgaon में प्याज़')).toContain('Lasalgaon');
  });
});

describe('normalizeLatin', () => {
  it('collapses the vowel-length choices English spellings make arbitrarily', () => {
    expect(normalizeLatin('Laasalgaon')).toBe(normalizeLatin('Lasalgaon'));
    expect(normalizeLatin('Nasik')).toBe(normalizeLatin('Naasik'));
  });

  it('unifies v and w, and z with j', () => {
    expect(normalizeLatin('Yewla')).toBe(normalizeLatin('Yevla'));
    expect(normalizeLatin('pyaz')).toBe(normalizeLatin('pyaj'));
  });

  it('drops the APMC token, which distinguishes nothing', () => {
    expect(normalizeLatin('APMC Pune')).toBe('pune');
    expect(normalizeLatin('Pune APMC')).toBe('pune');
  });

  it('treats punctuation as insignificant', () => {
    expect(normalizeLatin('Pune(Moshi)')).toBe('pune moshi');
  });
});

describe('skeleton', () => {
  it('keeps only the consonants, which spelling variation leaves alone', () => {
    expect(skeleton('Lasalgaon')).toBe('lslgn');
    expect(skeleton('lasalagaon')).toBe('lslgn');
  });

  it('makes real homophone mandis collide on purpose', () => {
    // Yeola and Yawal are 200km apart in different districts. Colliding them
    // turns an unanswerable guess into a menu the caller settles.
    expect(skeleton('Yeola')).toBe(skeleton('Yawal'));
    // And the caller's own spoken form reaches the same frame, which is what
    // actually makes the menu appear.
    expect(skeleton('yevala')).toBe(skeleton('Yeola'));
  });

  it('only drops a v that sits between two vowels', () => {
    // Narrow on purpose: a 'vl' cluster keeps its v, so this does not collapse
    // every name containing one.
    expect(skeleton('Yevla')).toBe('yvl');
  });

  it('is lossy, and the index is what makes that safe', () => {
    // Pavani and Pune really do share a frame once vowels go. That is
    // tolerable only because MarketIndex tries exact name matches before any
    // skeleton tier — which markets.test.ts pins down. Asserting the collision
    // here records it as known rather than leaving it to be rediscovered.
    expect(skeleton('Pavani')).toBe(skeleton('Pune'));
  });

  it('still separates genuinely different names', () => {
    expect(skeleton('Lasalgaon')).not.toBe(skeleton('Pimpalgaon'));
    expect(skeleton('Nagpur')).not.toBe(skeleton('Nashik'));
  });
});

describe('matchForms', () => {
  it('lines Devanagari speech up with the record spelling', () => {
    const spoken = matchForms('लासलगाँव');
    const stored = matchForms('Lasalgaon(Vinchur)'.split('(')[0] as string);
    expect(spoken.skeleton).toBe(stored.skeleton);
  });

  it('is stable for empty and punctuation-only input', () => {
    expect(matchForms('').latin).toBe('');
    expect(matchForms('???').latin).toBe('');
  });
});

describe('isDevanagari', () => {
  it('detects the script', () => {
    expect(isDevanagari('प्याज़')).toBe(true);
    expect(isDevanagari('pyaz')).toBe(false);
    expect(isDevanagari('Lasalgaon में')).toBe(true);
  });
});
