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
import { spellingDistance, spellingIsClose } from './spelling.js';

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
  /**
   * How the candidates were reached.
   *
   * `exact` means they all genuinely answer to the name — the two Lasalgaon
   * yards, the three Pune yards, the mandis inside a named district. `fuzzy`
   * means the spelling merely scored well, and the caller may have said
   * something this index does not hold at all. The difference decides how
   * much a reader of this result is allowed to do with it: narrowing a fuzzy
   * set down to one and answering from it dresses a guess up as a fact.
   */
  tier: 'exact' | 'fuzzy';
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
  /**
   * The romanised query, and whether the tier that produced these candidates
   * discards information. Together they decide whether a lone candidate is
   * trustworthy enough to state as fact.
   */
  lossy: { query: string } | null = null,
): MatchResult | null {
  if (candidates.length === 0) return null;
  const exact = (r: Omit<MatchResult, 'tier'>): MatchResult => ({ ...r, tier: 'exact' });

  // A lone candidate used to be returned unconditionally, which is how a
  // caller who had been discussing Maharashtra asked for ठाणे (Thane) and was
  // told Theni's price — a real mandi 1,200km away in Tamil Nadu, quoted as
  // fact because `thane` and `theni` share the consonant frame `thn`. When the
  // name only matched loosely, a candidate that contradicts the state the
  // conversation is in is far more likely to be a collision than a real
  // answer, so this tier declines and a stricter one gets its turn.
  let stateCorroborated = false;
  if (lossy !== null && context.preferState !== undefined) {
    const inPreferredState = candidates.filter((c) => sameText(c.state, context.preferState));
    if (inPreferredState.length === 0) return null;
    stateCorroborated = true;
    candidates = inPreferredState;
  }

  if (candidates.length === 1) {
    const only = candidates[0] as MarketRef;
    // On a lossy tier a single hit needs corroboration before it is spoken as
    // the answer: either the conversation's state agrees, or the spelling is
    // near enough to be the same name said differently (`nasik`/`nashik`) as
    // opposed to a different place sharing a consonant frame (`thane`/`theni`).
    // Uncorroborated, it becomes a question instead of a claim.
    if (lossy === null || stateCorroborated || nameSpelledLike(lossy.query, only)) {
      return exact({ best: only, options: [] });
    }
    return exact({ best: null, options: [only] });
  }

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

  if (narrowed.length === 1) return exact({ best: narrowed[0] as MarketRef, options: [] });

  // All in one district: prefer the market whose whole name was said, so
  // "पुणे" gives APMC Pune rather than a menu of the three Pune yards.
  const oneDistrict = narrowed.every(
    (c) => sameText(c.district, narrowed[0]?.district) && sameText(c.state, narrowed[0]?.state),
  );
  if (oneDistrict) {
    const exactName = exactNameMatches.find((e) =>
      narrowed.some((n) => sameText(n.market, e.market) && sameText(n.district, e.district)),
    );
    if (exactName !== undefined) return exact({ best: exactName, options: [] });
  }

  if (narrowed.length <= MAX_OPTIONS) return exact({ best: null, options: [...narrowed] });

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

/**
 * How far a spoken name may sit from a mandi and still be worth asking about.
 *
 * Deliberately looser than SCORE_CEILING, which governs answering. A wrong
 * suggestion costs one short question; a wrong answer costs a farmer a trip.
 */
const SUGGEST_CEILING = 0.35;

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
/**
 * Words a caller wraps a place name in, which are never part of the name.
 *
 * "नासिक डिस्ट्रिक्ट", "वाशी मंडी", "रोहतास डिस्ट्रिक्ट" are all ordinary
 * speech, and each one failed: the whole phrase was matched as a name, so
 * none of them resolved. One of them even reached "Atmakur (Nandyal
 * District) APMC", matching on the word district itself.
 */
const PLACE_WORDS_LATIN =
  /\b(district|distrikt|zila|zilla|jila|jilla|taluka|tehsil|mandi|mandee|market|bazaar|bazar|apmc|yard)\b/gi;

/**
 * The same words in Devanagari, which is how they actually arrive. Matched
 * without word boundaries, because `\b` is defined over Latin word
 * characters and never fires between Devanagari letters.
 */
const PLACE_WORDS_DEVANAGARI =
  new RegExp(
    [
      // APMC, which callers say aloud as part of a mandi's registered name
      // and which arrives spelled out in Devanagari, sometimes letter by
      // letter. "कर्नूल एपीएमसी" romanised to `karnul epiemasi` and matched
      // nothing at all, while the plain "Kurnool" resolved immediately.
      'ए\\s*पी\\s*एम\\s*सी',
      'एपीएमसी',
      'डिस्ट्रिक्ट',
      'ज़िला', 'जिला', 'ज़िले', 'जिले',
      'तालुका', 'तहसील',
      'मण्डी', 'मंडी',
      'बाज़ार समिति', 'बाजार समिति',
      'बाज़ार', 'बाजार',
      'मार्केट',
      'यार्ड',
    ].join('|'),
    'g',
  );

/** Drops those words, leaving the name the caller actually said. */
export function stripPlaceWords(spoken: string): string {
  const bare = clean(
    spoken.replace(PLACE_WORDS_DEVANAGARI, ' ').replace(PLACE_WORDS_LATIN, ' '),
  );
  // Never strip a name to nothing: a caller who says only "मंडी" keeps it.
  return bare === '' ? clean(spoken) : bare;
}

export function nameVariants(market: string): string[] {
  const full = clean(market);
  const variants = new Set<string>();
  if (full !== '') variants.add(full);

  for (const part of full.split(/[()]/)) {
    const trimmed = clean(part);
    if (trimmed !== '') variants.add(trimmed);

    // Roughly half the records carry an APMC token the caller never says,
    // and it is usually the first word. Indexing the name without it keeps
    // "पुना" scoring against `pune` rather than against `apmc pune`, whose
    // opening letter belongs to the qualifier instead of the place.
    const bare = clean(trimmed.replace(/\bAPMC\b/gi, ''));
    if (bare !== '' && bare !== trimmed) variants.add(bare);

    // Callers say the place, not the full registered name: "पिंपळगाव" for
    // Pimpalgaon Baswant, India's benchmark onion mandi, which returned
    // nothing at all. The leading word is indexed too when the name has
    // more than one, and is long enough to identify somewhere on its own.
    // Where that word belongs to several mandis the usual ambiguity
    // machinery asks which, rather than picking.
    const words = (bare === '' ? trimmed : bare).split(/\s+/);
    const lead = words[0] ?? '';
    if (words.length > 1 && lead.length >= 4) variants.add(lead);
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

  /** State match form → the state's own spelling, for "राजस्थान में". */
  private byState = new Map<string, string>();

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
    this.byState = new Map();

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
      this.byState.set(matchForms(m.state).latin, m.state);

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
    const words = stripPlaceWords(spoken);
    if (words === '') return { best: null, options: [], tier: 'exact' };

    const { latin, skeleton: bones } = matchForms(words);
    if (latin === '') return { best: null, options: [], tier: 'exact' };

    // Two exact tiers, strongest first: the spelling, then the consonant
    // frame. Each gathers candidates from full names *and* bracketed parts
    // together, because a name can be one market's whole name and another's
    // first word — "Dindori APMC" in MP and "Dindori(Vani)" in Nashik both
    // answer to "Dindori", and considering only the former hides a real choice.
    const tiers: Array<{
      exact: Map<string, MarketRef[]>;
      any: Map<string, MarketRef[]>;
      key: string;
      /** True when the key discards information, so a hit may be a collision. */
      lossy: boolean;
    }> = [
      { exact: this.fullLatin, any: this.anyLatin, key: latin, lossy: false },
      { exact: this.fullSkeleton, any: this.anySkeleton, key: bones, lossy: true },
    ];

    for (const tier of tiers) {
      if (tier.key === '') continue;

      const exactHits = tier.exact.get(tier.key) ?? [];
      const allHits = dedupeByMarket([...exactHits, ...(tier.any.get(tier.key) ?? [])]);

      const resolved = pick(
        allHits,
        dedupeByMarket(exactHits),
        context,
        tier.lossy ? { query: latin } : null,
      );
      if (resolved !== null) return resolved;
    }

    // Below the length floor, an exact match is the only safe answer.
    if (latin.replace(/\s/g, '').length < MIN_FUZZY_LENGTH) {
      return this.districtFallback(latin, bones, context);
    }

    // A named district outranks a fuzzy market, and used to lose to one. The
    // district index matches on spelling, which is far stricter than the
    // fuzzy search over 997 market names, so running fuzzy first let "नासिक"
    // reach Varanasi, "सोलापुर" reach Amalapuram, and "जलगाँव" reach
    // Jalagandapuram in Salem — while the correct district sat resolved and
    // unused. Districts are where a farmer who cannot recall a mandi starts,
    // so this tier belongs above the loosest one, not below it.
    const byDistrict = this.districtFallback(latin, bones, context);
    if (byDistrict.best !== null || byDistrict.options.length > 0) return byDistrict;

    const hits = this.fuse.search(latin, { limit: 5 });
    if (hits.length === 0) return this.districtFallback(latin, bones, context);

    const scored = hits.map((h) => ({
      market: { market: h.item.market, district: h.item.district, state: h.item.state },
      score: h.score ?? 1,
    }));

    const top = scored[0];
    if (top === undefined || top.score > SCORE_CEILING) {
      return this.districtFallback(latin, bones, context);
    }

    // Fuzzy matching is lossier still: "कोटा" (Kota, Rajasthan) reached
    // Kotadwara APMC in Uttarakhand this way. Honour the conversation's state.
    if (
      context.preferState !== undefined &&
      !scored.some((s) => sameText(s.market.state, context.preferState))
    ) {
      return this.districtFallback(latin, bones, context);
    }
    const preferred =
      context.preferState === undefined
        ? scored
        : scored.filter((s) => sameText(s.market.state, context.preferState));

    const top2 = preferred[0] ?? top;
    const runnerUp = preferred[1];
    if (runnerUp === undefined || runnerUp.score - top2.score >= DECISIVE_MARGIN) {
      // A fuzzy hit is asserted only when it is spelled like what was said.
      //
      // Agreeing with the conversation's state was once part of this test,
      // and it was wrong: the state is a filter that rejects a match from the
      // far side of the country, never evidence that this one is right. Over
      // 1,624 markets some weak match is almost always in the right state, so
      // treating that as corroboration turned the guard into a rubber stamp —
      // "ठाणे", with Khed in Pune under discussion, came back as Paithan's
      // price stated as fact.
      if (nameSpelledLike(latin, top2.market)) {
        return { best: top2.market, options: [], tier: 'fuzzy' };
      }
      return { best: null, options: [top2.market], tier: 'fuzzy' };
    }

    return {
      best: null,
      options: dedupeByMarket(preferred.map((s) => s.market)).slice(0, MAX_OPTIONS),
      tier: 'fuzzy',
    };
  }

  /**
   * Last resort: the caller may have named a district rather than a mandi.
   *
   * "नाशिक" is a district with three reporting markets, not a market itself,
   * and a farmer naming their district is being perfectly reasonable. Offering
   * what is inside it beats "मंडी नहीं मिली".
   */
  private districtFallback(latin: string, bones: string, context: MatchContext = {}): MatchResult {
    const direct = this.byDistrict.get(latin);

    // "नासिक" romanises to `nasik` while the data spells the district
    // "Nashik" → `nashik`. Neither the exact key nor the consonant frame
    // (`nsk` vs `nshk`) matches, so a caller naming one of India's best-known
    // onion districts was told "मंडी नहीं मिली". Allow a near spelling.
    const viaSpelling =
      direct === undefined
        ? [...this.byDistrict.entries()].find(([key]) => spellingIsClose(latin, key))?.[1]
        : undefined;

    // The consonant-frame path is the loosest match in the whole index — it is
    // how `thane` reached Theni district in Tamil Nadu — so it must agree with
    // the spelling too, not merely the frame.
    const viaBones =
      direct === undefined && viaSpelling === undefined && bones !== ''
        ? [...this.byDistrict.entries()].find(
            ([key]) => skeletonOf(key) === bones && spellingIsClose(latin, key),
          )?.[1]
        : undefined;

    let markets = dedupeByMarket(direct ?? viaSpelling ?? viaBones ?? []);

    // A district's mandis are only an answer if they are where the caller is.
    if (context.preferState !== undefined) {
      const inState = markets.filter((m) => sameText(m.state, context.preferState));
      if (inState.length === 0) return { best: null, options: [], tier: 'exact' };
      markets = inState;
    }

    if (markets.length === 0) return { best: null, options: [], tier: 'exact' };
    if (markets.length === 1) return { best: markets[0] as MarketRef, options: [], tier: 'exact' };
    return { best: null, options: markets.slice(0, MAX_OPTIONS), tier: 'exact' };
  }

  /**
   * Resolves a spoken state name to the spelling the data uses.
   *
   * Callers name a region far more often than they name a mandi they cannot
   * recall — "राजस्थान में टमाटर का भाव" — and until this existed the agent
   * answered by inventing a plausible mandi, which is how a caller asking
   * about Rajasthan was quoted a lookup against Kota that never had data.
   */
  findState(spoken: string): string | null {
    const { latin } = matchForms(stripPlaceWords(spoken));
    if (latin === '') return null;

    const exact = this.byState.get(latin);
    if (exact !== undefined) return exact;

    for (const [key, name] of this.byState) {
      if (spellingIsClose(latin, key)) return name;
    }
    return null;
  }

  /** Resolves a spoken district name to the spelling the data uses. */
  findDistrict(spoken: string): string | null {
    const { latin } = matchForms(stripPlaceWords(spoken));
    if (latin === '') return null;

    const direct = this.byDistrict.get(latin);
    if (direct !== undefined) return direct[0]?.district ?? null;

    for (const [key, markets] of this.byDistrict) {
      if (spellingIsClose(latin, key)) return markets[0]?.district ?? null;
    }
    return null;
  }

  /**
   * The mandis a mis-heard name might have been.
   *
   * `find` is strict by design and returns nothing rather than a guess. That
   * is right for answering and wrong for giving up: on a bad line the name
   * that failed is usually a mandi we hold, a syllable away. These are
   * offered back as a question and never used as an answer.
   */
  suggest(spoken: string, limit = 2): MarketRef[] {
    const { latin } = matchForms(stripPlaceWords(spoken));
    if (latin.replace(/\s/g, '').length < MIN_FUZZY_LENGTH) return [];

    const scored: Array<{ market: MarketRef; distance: number }> = [];

    for (const indexed of this.indexed) {
      let best = Infinity;
      for (const candidate of indexed.latins) {
        // The opening consonant survives romanisation, so a candidate that
        // starts elsewhere scores well only by coincidence.
        if (candidate[0] !== latin[0]) continue;
        best = Math.min(best, spellingDistance(latin, candidate));
      }
      if (best <= SUGGEST_CEILING) {
        scored.push({
          market: { market: indexed.market, district: indexed.district, state: indexed.state },
          distance: best,
        });
      }
    }

    return dedupeByMarket(
      scored.sort((a, b) => a.distance - b.distance).map((s) => s.market),
    ).slice(0, limit);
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
/** True when the query is spelled like any of a market's own name forms. */
function nameSpelledLike(query: string, market: Pick<MarketRef, 'market'>): boolean {
  return nameVariants(market.market).some((v) => spellingIsClose(query, matchForms(v).latin));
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
