/**
 * The dictionary's canonical names must match upstream byte-for-byte or the
 * filter silently returns nothing. Three of the first draft's 37 names were
 * wrong, so these tests check the file itself, not just the lookup code.
 */

import { describe, expect, it } from 'vitest';
import { loadCommodityDictionary } from './commodities.js';

const dictionary = loadCommodityDictionary('data/commodities.json');

describe('commodity dictionary file', () => {
  it('covers at least the 30 crops the brief asks for', () => {
    expect(dictionary.entries.length).toBeGreaterThanOrEqual(30);
  });

  it('gives every crop a Devanagari label to speak back', () => {
    for (const entry of dictionary.entries) {
      expect(entry.hi, entry.canonical).toMatch(/[ऀ-ॿ]/);
    }
  });

  it('never maps one spoken word to two different crops', () => {
    const owner = new Map<string, string>();
    for (const entry of dictionary.entries) {
      for (const synonym of entry.synonyms) {
        const key = synonym.toLowerCase().trim();
        const existing = owner.get(key);
        expect(existing ?? entry.canonical, `"${synonym}" is ambiguous`).toBe(entry.canonical);
        owner.set(key, entry.canonical);
      }
    }
  });

  it('keeps the exact upstream spellings that are easy to get wrong', () => {
    // Each of these was verified against a live response; the obvious guess is
    // wrong for all four.
    const canonical = dictionary.canonicalNames();
    expect(canonical).toContain('Soyabean'); // not "Soybean"
    expect(canonical).toContain('Red gram/Arhar/Tur(whole)'); // lowercase "gram"
    expect(canonical).toContain('Green Gram(Moong)(Whole)'); // no space before "("
    expect(canonical).toContain('Bhindi(Ladies Finger)'); // not "Lady Finger"
  });
});

describe('commodity lookup', () => {
  it('resolves Devanagari Hindi', () => {
    expect(dictionary.canonicalName('प्याज़')).toBe('Onion');
    expect(dictionary.canonicalName('टमाटर')).toBe('Tomato');
    expect(dictionary.canonicalName('आलू')).toBe('Potato');
    expect(dictionary.canonicalName('गेहूं')).toBe('Wheat');
  });

  it('resolves Marathi words a caller in Maharashtra would use', () => {
    expect(dictionary.canonicalName('कांदा')).toBe('Onion');
    expect(dictionary.canonicalName('बटाटा')).toBe('Potato');
    expect(dictionary.canonicalName('हरभरा')).toBe('Bengal Gram(Gram)(Whole)');
    expect(dictionary.canonicalName('कापूस')).toBe('Cotton');
  });

  it('resolves romanised Hinglish, including common misspellings', () => {
    expect(dictionary.canonicalName('pyaz')).toBe('Onion');
    expect(dictionary.canonicalName('pyaaz')).toBe('Onion');
    expect(dictionary.canonicalName('kanda')).toBe('Onion');
    expect(dictionary.canonicalName('tamatar')).toBe('Tomato');
    expect(dictionary.canonicalName('aloo')).toBe('Potato');
    expect(dictionary.canonicalName('gehu')).toBe('Wheat');
  });

  it('resolves the canonical name itself', () => {
    expect(dictionary.canonicalName('Onion')).toBe('Onion');
    expect(dictionary.canonicalName('Bengal Gram(Gram)(Whole)')).toBe(
      'Bengal Gram(Gram)(Whole)',
    );
  });

  it('is indifferent to case and spacing', () => {
    expect(dictionary.canonicalName('  PYAZ ')).toBe('Onion');
    expect(dictionary.canonicalName('green  chilli')).toBe('Green Chilli');
  });

  it('returns null for an unknown crop instead of a wrong guess', () => {
    // Drives the "यह फसल नहीं मिली" line rather than a confident wrong price.
    expect(dictionary.canonicalName('dragonfruit')).toBeNull();
    expect(dictionary.canonicalName('ड्रैगनफ्रूट')).toBeNull();
    expect(dictionary.canonicalName('')).toBeNull();
  });

  it('gives back a Devanagari label for the spoken answer', () => {
    expect(dictionary.hindiLabel('Onion')).toBe('प्याज़');
    expect(dictionary.hindiLabel('Bhindi(Ladies Finger)')).toBe('भिंडी');
    expect(dictionary.hindiLabel('Nonexistent')).toBeNull();
  });

  it('distinguishes crops that share words', () => {
    expect(dictionary.canonicalName('हरी मिर्च')).toBe('Green Chilli');
    expect(dictionary.canonicalName('लाल मिर्च')).toBe('Dry Chillies');
    expect(dictionary.canonicalName('मूंग')).toBe('Green Gram(Moong)(Whole)');
    expect(dictionary.canonicalName('उड़द')).toBe('Black Gram(Urd Beans)(Whole)');
    expect(dictionary.canonicalName('चना')).toBe('Bengal Gram(Gram)(Whole)');
  });
});
