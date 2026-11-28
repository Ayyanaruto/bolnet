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
import { clean, matchKey } from '../normalize.js';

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

/** Where the conversation already is, used to break ties the way a person would. */
export interface MatchContext {
  /** State of the mandi last discussed. */
  preferState?: string | undefined;
  /** District of the mandi last discussed. */
  preferDistrict?: string | undefined;
}

/**
 * Chooses between candidates that all answer to the name the caller said.
 *
 * The rule that matters: **ambiguity across districts must be surfaced.**
 * Several yards inside one district ("APMC Pune", "Pune(Moshi)",
 * "Pune(Pimpri)") can be settled by preferring the market whose entire name
 * was spoken. But two mandis in different districts — or different states —
 * are different places, and picking one silently risks quoting a price from
 * 800km away as though it were the next village.
 *
 * Returns null when this tier cannot decide, so the caller tries the next one.
 */
function pick(
  candidates: readonly MarketRef[],
  exactNameMatches: readonly MarketRef[],
  context: MatchContext,
): MatchResult | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return { best: candidates[0] as MarketRef, options: [] };

  // The conversation's own state is strong evidence: a caller discussing
  // Nashik who names a mandi means the one near them.
  let narrowed = candidates;
  if (context.preferState !== undefined) {
    const sameState = candidates.filter((c) => sameText(c.state, context.preferState));
    if (sameState.length > 0) narrowed = sameState;
  }
  if (narrowed.length > 1 && context.preferDistrict !== undefined) {
    const sameDistrict = narrowed.filter((c) => sameText(c.district, context.preferDistrict));
    if (sameDistrict.length > 0) narrowed = sameDistrict;
  }

  if (narrowed.length === 1) return { best: narrowed[0] as MarketRef, options: [] };

  // All in one district: prefer the market whose whole name was said, so
  // "पुणे" gives APMC Pune rather than a menu of the three Pune yards.
  const oneDistrict = narrowed.every(
    (c) => sameText(c.district, narrowed[0]?.district) && sameText(c.state, narrowed[0]?.state),
  );
  if (oneDistrict) {
    const exact = exactNameMatches.find((e) =>
      narrowed.some((n) => sameText(n.market, e.market) && sameText(n.district, e.district)),
    );
    if (exact !== undefined) return { best: exact, options: [] };
  }

  if (narrowed.length <= MAX_OPTIONS) return { best: null, options: [...narrowed] };

  // Too many to read out; let ranking try to separate them.
  return null;
}

function sameText(a: string | undefined, b: string | undefined): boolean {
  return (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();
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

/**
 * Shortest query that may be matched *fuzzily*.
 *
 * A very short word is close to everything. Before this guard, the Hindi for
 * "yes" — "हाँ", three letters romanised — matched Chandrapur, Kalahandi and
 * Aranthangi, so answering a question with "yes" offered a menu of unrelated
 * mandis in three states. Exact tiers are unaffected, so genuinely short
 * names still resolve.
 */
const MIN_FUZZY_LENGTH = 4;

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
   *
   * `context` carries the conversation's current state and district. A caller
   * who has been discussing Nashik and then says "दिंडोरी" means the Nashik
   * one, not the identically-named mandi in Madhya Pradesh.
   */
  find(spoken: string, context: MatchContext = {}): MatchResult {
    const words = clean(spoken);
    if (words === '') return { best: null, options: [] };

    const { latin, skeleton: bones } = matchForms(words);
    if (latin === '') return { best: null, options: [] };

    // Two exact tiers, strongest first: the spelling, then the consonant
    // frame. Each gathers candidates from full names *and* bracketed parts
    // together, because a name can be one market's whole name and another's
    // first word — "Dindori APMC" in MP and "Dindori(Vani)" in Nashik both
    // answer to "Dindori", and considering only the former hides a real choice.
    const tiers: Array<{ exact: Map<string, MarketRef[]>; any: Map<string, MarketRef[]>; key: string }> = [
      { exact: this.fullLatin, any: this.anyLatin, key: latin },
      { exact: this.fullSkeleton, any: this.anySkeleton, key: bones },
    ];

    for (const tier of tiers) {
      if (tier.key === '') continue;

      const exactHits = tier.exact.get(tier.key) ?? [];
      const allHits = dedupeByMarket([...exactHits, ...(tier.any.get(tier.key) ?? [])]);
      const resolved = pick(allHits, dedupeByMarket(exactHits), context);
      if (resolved !== null) return resolved;
    }

    // Below the length floor, an exact match is the only safe answer.
    if (latin.replace(/\s/g, '').length < MIN_FUZZY_LENGTH) {
      return this.districtFallback(latin, bones);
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
    // Normalised, not merely lowercased: upstream sends 'APMC Pune',
    // 'apmc pune' and 'APMC  Pune ' for the same place.
    const key = [matchKey(m.market), matchKey(m.district), matchKey(m.state)].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}
