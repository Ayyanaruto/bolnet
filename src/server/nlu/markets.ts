/**
 * Fuzzy mandi matching.
 *
 * The index is built from whatever the store holds rather than a fixed list,
 * so a market that first appears in a live refresh becomes matchable on the
 * phone with no code change.
 *
 * Three things about real mandi data drive the design here, each discovered by
 * running queries against the actual 997-market index rather than by reasoning:
 *
 *  1. **Scripts differ.** The caller says "लासलगाँव"; the record says
 *     "Lasalgaon". Matching happens on the romanised and consonant-skeleton
 *     forms from transliterate.ts.
 *  2. **Records carry sub-yard qualifiers the caller never says.**
 *     "Lasalgaon(Vinchur)", "Pune(Moshi)", "Karjat(Rashin)". A farmer asks for
 *     Lasalgaon. So every market is indexed under its full name *and* each
 *     bracketed component.
 *  3. **A confident wrong answer is the worst outcome available.** At a looser
 *     threshold the invented word "ढिंढोरा" resolved to "Dhandhuka APMC" in
 *     Gujarat. Exact tiers are tried before anything fuzzy, the fuzzy ceiling
 *     is strict, and a close call becomes a menu rather than a guess.
 */

import Fuse, { type IFuseOptions } from 'fuse.js';
import type { MarketRef } from '../../shared/types.js';
import { matchForms } from './transliterate.js';
import { clean } from '../normalize.js';

interface IndexedMarket extends MarketRef {
  /** Romanised forms: the full name first, then each bracketed component. */
  latins: string[];
  /** Consonant skeletons, in the same order. */
  skeletons: string[];
}

export interface MatchResult {
  /** Best match when it is clearly ahead of the rest. */
  best: MarketRef | null;
  /** Up to 3 candidates, when no single market is clearly ahead. */
  options: MarketRef[];
}

/**
 * Fuzzy distance ceiling (0 = perfect). Strict on purpose: see note 3 above.
 */
const SCORE_CEILING = 0.3;

/**
 * How much better the top match must be than the runner-up to be returned
 * alone. Closer than this and the caller is asked which they meant, rather
 * than being told a price for the wrong village.
 */
const DECISIVE_MARGIN = 0.12;

/** Most options a caller can hold in their head, and the keypad menu's limit. */
const MAX_OPTIONS = 3;

const FUSE_OPTIONS: IFuseOptions<IndexedMarket> = {
  includeScore: true,
  keys: [
    { name: 'latins', weight: 0.6 },
    // The skeleton discards information, so it matches more loosely and is
    // weighted lower.
    { name: 'skeletons', weight: 0.4 },
  ],
  threshold: SCORE_CEILING,
  ignoreLocation: true,
  minMatchCharLength: 2,
};

/**
 * Every spelling of a market a caller might say.
 *
 * `Lasalgaon(Vinchur)` yields the full name plus `Lasalgaon` and `Vinchur`,
 * because a caller may use either and never uses the combination.
 */
export function nameVariants(market: string): string[] {
  const full = clean(market);
  const variants = new Set<string>();
  if (full !== '') variants.add(full);

  for (const part of full.split(/[()]/)) {
    const trimmed = clean(part);
    if (trimmed !== '') variants.add(trimmed);
  }

  return [...variants];
}

export class MarketIndex {
  private fuse: Fuse<IndexedMarket>;
  private indexed: IndexedMarket[] = [];

  /**
   * Full-name lookups. These are checked first so that a caller saying "Pune"
   * gets APMC Pune — whose whole name that is — rather than a menu including
   * Pune(Moshi) and Pune(Pimpri), which merely contain it.
   */
  private fullLatin = new Map<string, MarketRef[]>();
  private fullSkeleton = new Map<string, MarketRef[]>();

  /** The same, over every variant including bracketed components. */
  private anyLatin = new Map<string, MarketRef[]>();
  private anySkeleton = new Map<string, MarketRef[]>();

  /** District match form → its markets, for a caller who names the district. */
  private byDistrict = new Map<string, MarketRef[]>();

  constructor(markets: readonly MarketRef[] = []) {
    this.fuse = new Fuse<IndexedMarket>([], FUSE_OPTIONS);
    this.rebuild(markets);
  }

  get size(): number {
    return this.indexed.length;
  }

  /** Rebuilt after each refresh cycle, so new markets become matchable. */
  rebuild(markets: readonly MarketRef[]): void {
    this.fullLatin = new Map();
    this.fullSkeleton = new Map();
    this.anyLatin = new Map();
    this.anySkeleton = new Map();
    this.byDistrict = new Map();

    this.indexed = markets.map((m) => {
      const variants = nameVariants(m.market);
      const forms = variants.map((v) => matchForms(v));
      const ref: MarketRef = { market: m.market, district: m.district, state: m.state };

      const first = forms[0];
      if (first !== undefined) {
        push(this.fullLatin, first.latin, ref);
        push(this.fullSkeleton, first.skeleton, ref);
      }
      for (const f of forms) {
        push(this.anyLatin, f.latin, ref);
        push(this.anySkeleton, f.skeleton, ref);
      }
      push(this.byDistrict, matchForms(m.district).latin, ref);

      return {
        ...ref,
        latins: forms.map((f) => f.latin),
        skeletons: forms.map((f) => f.skeleton),
      };
    });

    this.fuse = new Fuse(this.indexed, FUSE_OPTIONS);
  }

  /**
   * Resolves spoken or typed words to a market.
   *
   * Returns either one confident market or a short menu — never a silent guess
   * between two similarly-named villages.
   */
  find(spoken: string): MatchResult {
    const words = clean(spoken);
    if (words === '') return { best: null, options: [] };

    const { latin, skeleton: bones } = matchForms(words);
    if (latin === '') return { best: null, options: [] };

    // Exact tiers, strongest first. Each is an exact comparison of *something*
    // — the full name, then its consonant skeleton, then any variant — so all
    // of them outrank fuzzy search.
    const tiers = [
      { table: this.fullLatin, key: latin },
      { table: this.fullSkeleton, key: bones },
      { table: this.anyLatin, key: latin },
      { table: this.anySkeleton, key: bones },
    ];

    for (const tier of tiers) {
      if (tier.key === '') continue;

      const hits = dedupeByMarket(tier.table.get(tier.key) ?? []);
      if (hits.length > 1 && hits.length <= MAX_OPTIONS) {
        // Several real places answer to this name; ask which one.
        return { best: null, options: hits };
      }
      if (hits.length === 1) return { best: hits[0] as MarketRef, options: [] };
      // 0 hits, or too many to read out: try the next tier.
    }

    const hits = this.fuse.search(latin, { limit: 5 });
    if (hits.length === 0) return this.districtFallback(latin, bones);

    const scored = hits.map((h) => ({
      market: { market: h.item.market, district: h.item.district, state: h.item.state },
      score: h.score ?? 1,
    }));

    const top = scored[0];
    if (top === undefined || top.score > SCORE_CEILING) {
      return this.districtFallback(latin, bones);
    }

    const runnerUp = scored[1];
    if (runnerUp === undefined || runnerUp.score - top.score >= DECISIVE_MARGIN) {
      return { best: top.market, options: [] };
    }

    return {
      best: null,
      options: dedupeByMarket(scored.map((s) => s.market)).slice(0, MAX_OPTIONS),
    };
  }

  /**
   * Last resort: the caller may have named a district rather than a mandi.
   *
   * "नाशिक" is a district with three reporting markets, not a market itself,
   * and a farmer naming their district is being perfectly reasonable. Offering
   * what is inside it beats "मंडी नहीं मिली".
   */
  private districtFallback(latin: string, bones: string): MatchResult {
    const direct = this.byDistrict.get(latin);
    const viaBones =
      direct === undefined && bones !== ''
        ? [...this.byDistrict.entries()].find(([key]) => skeletonOf(key) === bones)?.[1]
        : undefined;

    const markets = dedupeByMarket(direct ?? viaBones ?? []);
    if (markets.length === 0) return { best: null, options: [] };
    if (markets.length === 1) return { best: markets[0] as MarketRef, options: [] };
    return { best: null, options: markets.slice(0, MAX_OPTIONS) };
  }

  /** Every market in the index, for diagnostics. */
  list(): MarketRef[] {
    return this.indexed.map((m) => ({
      market: m.market,
      district: m.district,
      state: m.state,
    }));
  }
}

function push(map: Map<string, MarketRef[]>, key: string, value: MarketRef): void {
  if (key === '') return;
  const existing = map.get(key);
  if (existing === undefined) map.set(key, [value]);
  else existing.push(value);
}

function skeletonOf(latin: string): string {
  return latin.replace(/[aeiou\s]/g, '');
}

/**
 * Collapses markets that would read identically to a caller. Offering
 * "Pune, Pune" as options 1 and 2 is worse than offering one.
 */
function dedupeByMarket(markets: readonly MarketRef[]): MarketRef[] {
  const seen = new Set<string>();
  const out: MarketRef[] = [];
  for (const m of markets) {
    const key = `${m.market}|${m.district}|${m.state}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}
