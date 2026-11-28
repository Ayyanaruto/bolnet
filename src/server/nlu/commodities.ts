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

  constructor(public readonly entries: readonly CommodityEntry[]) {
    for (const entry of entries) {
      this.byCanonical.set(matchKey(entry.canonical), entry);
      // The canonical name is itself a valid thing for a caller to say.
      for (const term of [entry.canonical, entry.hi, ...entry.synonyms]) {
        const key = matchKey(term);
        // First writer wins, so an earlier (higher-priority) crop keeps an
        // ambiguous word rather than a later one stealing it.
        if (!this.bySynonym.has(key)) this.bySynonym.set(key, entry);
      }
    }
  }

  /** Resolves a spoken or typed term to a canonical entry. */
  lookup(term: string): CommodityEntry | null {
    return this.bySynonym.get(matchKey(term)) ?? null;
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
