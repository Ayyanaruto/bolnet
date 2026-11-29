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
import { spellingDistance, spellingIsClose } from './spelling.js';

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

/**
 * How far a word may be from a crop name and still be worth asking about.
 *
 * Looser than the matching threshold on purpose. A suggestion costs the
 * caller one short question and costs nothing if it is wrong, so the bar for
 * "worth asking" sits well below the bar for "safe to answer with".
 */
const SUGGEST_CEILING = 0.45;

/** Below this many romanised characters, a word is close to every crop. */
const MIN_SUGGEST_LENGTH = 4;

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

  /**
   * The crops a mis-heard word might have been.
   *
   * `lookup` is deliberately strict: it will not guess, because quoting the
   * price of the wrong crop is worse than admitting the word was not caught.
   * That strictness is right for answering and wrong for giving up. The
   * callers this line is for are outdoors, on bad lines, and speaking a
   * dialect the recogniser was not tuned on, so "not found" is very often a
   * crop we hold under a spelling one vowel away.
   *
   * These are offered back as a question, never used as an answer.
   */
  suggest(term: string, limit = 2): CommodityEntry[] {
    const spoken = matchForms(term).latin;
    // A very short word is close to everything: "हाँ" scored against the
    // dictionary offered धान and चना, so answering a question with "yes"
    // would have been met with "did you mean paddy?".
    if (spoken.length < MIN_SUGGEST_LENGTH) return [];

    const scored = new Map<string, { entry: CommodityEntry; distance: number }>();

    for (const entry of this.entries) {
      // Score against every name the crop answers to, keeping its best.
      for (const name of [entry.canonical, entry.hi, ...entry.synonyms]) {
        const candidate = matchForms(name).latin;
        if (candidate.length < 3) continue;

        if (spellingIsClose(spoken, candidate)) {
          scored.set(entry.canonical, { entry, distance: 0 });
          continue;
        }

        // The opening consonant survives every romanisation of a word, so a
        // candidate that starts elsewhere is a different word that merely
        // scores well: "नहीं" sat 0.40 from "गहूँ", which would have answered
        // a caller saying no with "did you mean wheat?".
        if (spoken[0] !== candidate[0]) continue;

        const distance = spellingDistance(spoken, candidate);
        if (distance > SUGGEST_CEILING) continue;

        const best = scored.get(entry.canonical);
        if (best === undefined || distance < best.distance) {
          scored.set(entry.canonical, { entry, distance });
        }
      }
    }

    return [...scored.values()]
      .sort((a, b) => a.distance - b.distance)
      .slice(0, limit)
      .map((s) => s.entry);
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
