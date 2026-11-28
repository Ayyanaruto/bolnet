/**
 * The commodity dictionary.
 *
 * Canonical names are the exact strings data.gov.in publishes — every one
 * verified against a live response, because a canonical name that does not
 * match upstream byte-for-byte silently returns nothing. Three of the first
 * draft's names were wrong in ways no amount of reasoning would have caught:
 * `Green Gram (Moong)(Whole)` has no space before the bracket upstream,
 * `Lady Finger` is really `Bhindi(Ladies Finger)`, and `Sugarcane` is not in
 * this feed at all (cane goes to mills at a fixed price, not to daily mandi
 * trade).
 *
 * Phase 2 needs this for the refresher's crop list. Phase 3's parser matches
 * caller speech against the same file.
 */

import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { matchKey } from '../normalize.js';
// matchForms, not skeleton: skeleton() strips anything outside [a-z0-9],
// so Devanagari handed to it directly comes back empty. matchForms
// transliterates first, which is what makes "कांदे" reach "knd" at all.
import { matchForms } from './transliterate.js';

const CommodityEntry = z.object({
  canonical: z.string().min(1),
  /** Devanagari label used when speaking the crop back to the caller. */
  hi: z.string().min(1),
  synonyms: z.array(z.string().min(1)).min(1),
});

const CommodityFile = z.object({
  commodities: z.array(CommodityEntry).min(1),
});

export type CommodityEntry = z.infer<typeof CommodityEntry>;

export class CommodityDictionary {
  /** matchKey(synonym) → entry. */
  private readonly bySynonym = new Map<string, CommodityEntry>();
  private readonly byCanonical = new Map<string, CommodityEntry>();
  /**
   * Consonant skeleton → entry, for the inflections a dictionary of base
   * forms always misses.
   *
   * Hindi and Marathi nouns decline: a real caller asked for "कांदे", the
   * oblique of "कांदा", and was told the crop does not exist. Listing every
   * inflected form by hand is the kind of list that is always missing the one
   * just spoken; the skeleton drops the vowels that carry the inflection and
   * keeps the consonants that carry the word.
   */
  private readonly bySkeleton = new Map<string, CommodityEntry>();

  constructor(public readonly entries: readonly CommodityEntry[]) {
    for (const entry of entries) {
      this.byCanonical.set(matchKey(entry.canonical), entry);
      // The canonical name is itself a valid thing for a caller to say.
      for (const term of [entry.canonical, entry.hi, ...entry.synonyms]) {
        const key = matchKey(term);
        // First writer wins, so an earlier (higher-priority) crop keeps an
        // ambiguous word rather than a later one stealing it.
        if (!this.bySynonym.has(key)) this.bySynonym.set(key, entry);

        const bones = matchForms(term).skeleton;
        // Two letters is too little to identify a crop; below that the
        // skeleton would match almost anything.
        if (bones.length >= 3 && !this.bySkeleton.has(bones)) {
          this.bySkeleton.set(bones, entry);
        }
      }
    }
  }

  /**
   * Resolves a spoken or typed term to a canonical entry.
   *
   * Exact first, then the consonant skeleton, which absorbs declension and
   * most spelling drift without inviting a fuzzy match on a word that simply
   * is not a crop.
   */
  lookup(term: string): CommodityEntry | null {
    const exact = this.bySynonym.get(matchKey(term));
    if (exact !== undefined) return exact;

    const bones = matchForms(term).skeleton;
    if (bones.length < 3) return null;
    return this.bySkeleton.get(bones) ?? null;
  }

  /** The canonical upstream name for a term, or null if unknown. */
  canonicalName(term: string): string | null {
    return this.lookup(term)?.canonical ?? null;
  }

  /** Devanagari label for a canonical name, for the spoken answer. */
  hindiLabel(canonical: string): string | null {
    return this.byCanonical.get(matchKey(canonical))?.hi ?? null;
  }

  /** Canonical names in file order, which is rough priority order. */
  canonicalNames(): string[] {
    return this.entries.map((e) => e.canonical);
  }

  /** Every synonym, for diagnostics and tests. */
  get size(): number {
    return this.bySynonym.size;
  }
}

export function loadCommodityDictionary(path: string): CommodityDictionary {
  const parsed = CommodityFile.parse(JSON.parse(readFileSync(path, 'utf8')));
  return new CommodityDictionary(parsed.commodities);
}
