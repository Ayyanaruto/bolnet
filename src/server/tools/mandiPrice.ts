/**
 * The phone channel's one tool.
 *
 * Sarvam's agent runs the conversation — its own recognition, LLM and speech —
 * and calls this mid-call for the actual number. Bolnet owns the data and the
 * sentence; the agent is told to say `speak` exactly as given and never to
 * invent, round or reword a price.
 *
 * Three properties matter more than anything else here:
 *
 *  1. **`speak` is identical to the web answer** for the same query, because
 *     both run `answerForRecord` over the same resolver and data tiers. A
 *     judge comparing the phone and the screen must hear the same words.
 *  2. **It answers inside a budget.** The agent gives up at 8s and the brief
 *     asks for 3s, so the hot cache and the store are tried first and a live
 *     call is only started if what remains could plausibly finish.
 *  3. **It is stateless.** No session, no caller identity. Continuity comes
 *     from `previousMarket`, which the agent passes back from its own context,
 *     so nothing about a caller is retained between calls.
 */

import type { Logger } from 'pino';
import { z } from 'zod';
import type { Freshness, MarketRef, PriceRecord } from '../../shared/types.js';
import type { PriceService } from '../core/priceService.js';
import type { CommodityDictionary } from '../nlu/commodities.js';
import type { MarketIndex } from '../nlu/markets.js';
import type { PriceStore } from '../sources/store.js';
import type { AnswerBuilder } from '../answer/builder.js';
import { answerForRecord } from '../core/answerForRecord.js';
import { detailsLine, priceDetails, type PriceDetails } from '../answer/facts.js';
import { listName } from '../answer/listName.js';

/** What the agent sends. Raw words, in whatever script the caller used. */
export const MandiPriceRequest = z.object({
  commodity: z.string().min(1).max(100),
  market: z.string().min(1).max(100),
  state: z.string().max(100).optional(),
  /** The mandi quoted a moment ago, so a second lookup can compare. */
  previousMarket: z.string().max(100).optional(),
});

export type MandiPriceRequest = z.infer<typeof MandiPriceRequest>;

export type ToolStatus =
  | 'ok'
  | 'ambiguous'
  | 'not_found'
  | 'no_data'
  | 'stale'
  /** Answered with the crops a mandi carries rather than one price. */
  | 'crops_here'
  /** Answered with the mandis that have a crop rather than one price. */
  | 'markets_here'
  /** Heard something close to a real name and is asking which was meant. */
  | 'confirm';

/** What the agent sends when a caller asks what a mandi has. */
export const CropsAtMandiRequest = z.object({
  market: z.string().min(1).max(100),
  state: z.string().max(100).optional(),
});

export type CropsAtMandiRequest = z.infer<typeof CropsAtMandiRequest>;

/** What the agent sends when a caller asks where a crop is being sold. */
export const MarketsForCropRequest = z.object({
  commodity: z.string().min(1).max(100),
  /** A state or district the caller named, in their own words. Optional. */
  region: z.string().max(100).optional(),
  /**
   * The mandi quoted a moment ago. Used only to pick a state when the caller
   * named no region, so that "which mandis do you have?" answers near where
   * the conversation already is.
   */
  previousMarket: z.string().max(100).optional(),
});

export type MarketsForCropRequest = z.infer<typeof MarketsForCropRequest>;

export interface MandiPriceResponse {
  status: ToolStatus;
  /** Devanagari, ready to say as-is. */
  speak: string;
  /** At most 3, and only when the mandi was ambiguous. */
  options?: string[];
  record?: PriceRecord;
  freshness?: Freshness;
  /**
   * Everything behind the answer: the day's low and high, the average, the
   * variety and grade, how old the date is. The agent is given this so that a
   * follow-up it was not scripted for is answered from the record rather than
   * from its own imagination.
   */
  details?: PriceDetails;
  /** The same facts as one line, which is what a template can carry. */
  facts?: string;
}

/**
 * Total time this endpoint may take. The agent waits 8s; answering well inside
 * that keeps the caller from hearing the failure line.
 */
export const TOOL_BUDGET_MS = 3_000;

export interface MandiPriceToolDeps {
  service: PriceService;
  store: PriceStore;
  dictionary: CommodityDictionary;
  markets: MarketIndex;
  answers: AnswerBuilder;
  logger: Logger;
  budgetMs?: number;
  now?: () => number;
}

export class MandiPriceTool {
  private readonly budgetMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: MandiPriceToolDeps) {
    this.budgetMs = deps.budgetMs ?? TOOL_BUDGET_MS;
    this.now = deps.now ?? Date.now;
  }

  async handle(request: MandiPriceRequest): Promise<MandiPriceResponse> {
    const startedAt = this.now();
    const { dictionary, markets, answers } = this.deps;

    // --- the crop ---
    const commodity = dictionary.canonicalName(request.commodity);
    if (commodity === null) {
      // A word we could not place is very often a crop we hold, one vowel
      // away, said into wind. Asking costs the caller one short turn; a flat
      // refusal costs them the call.
      const guess = dictionary.suggest(request.commodity, 1)[0];
      return guess === undefined
        ? { status: 'not_found', speak: answers.commodityNotFound() }
        : {
            status: 'confirm',
            speak: answers.didYouMeanCrop(guess.canonical),
            options: [guess.hi],
          };
    }

    // --- the mandi ---
    // The previously-quoted mandi is the phone channel's version of the web
    // engine's conversation context, and it is the stronger hint: a caller who
    // just heard about Lasalgaon and then says "येवला" means the Yeola in
    // Nashik, not the Yawal in Jalgaon. Without this the agent would read a
    // menu for a question the caller had effectively already narrowed.
    const previousMarket =
      request.previousMarket === undefined || request.previousMarket.trim() === ''
        ? null
        : markets.find(request.previousMarket).best;

    let match = markets.find(request.market, {
      preferState: previousMarket?.state ?? request.state,
      ...(previousMarket === null ? {} : { preferDistrict: previousMarket.district }),
    });

    if (match.best === null && match.options.length > 1) {
      // The data often settles the question the name could not. Two mandis
      // answer to "लासलगाँव" — Niphad and Vinchur — and asking which is right
      // only while both actually trade the crop. Where one does and the other
      // does not, the menu is a question with one real answer, so it is
      // skipped and that mandi is used.
      //
      // Only when the candidates genuinely answer to the name. A fuzzy set is
      // a list of guesses, and narrowing it to the one that happens to stock
      // the crop dresses a guess up as a fact: "वाशी" scored against three
      // unrelated mandis, only Dharashiv had onion, and the caller was told
      // Dharashiv's price as though they had asked for it.
      const stocking = match.tier !== 'fuzzy' ? match.options.filter(
        (o) => this.deps.store.findLatest({ commodity, market: o.market, state: o.state }) !== null,
      ) : [];

      if (stocking.length !== 1) {
        const options = (stocking.length > 1 ? stocking : match.options).slice(0, 3);
        return {
          status: 'ambiguous',
          speak: answers.chooseMarket(options),
          options: options.map((o) => spokenName(o)),
        };
      }
      match = { best: stocking[0] as MarketRef, options: [], tier: 'exact' };
    }

    if (match.best === null) {
      const near = markets.suggest(request.market, 2);
      return near.length === 0
        ? { status: 'not_found', speak: answers.marketNotFound() }
        : {
            status: 'confirm',
            speak: answers.didYouMeanMarket(near),
            options: near.map((o) => spokenName(o)),
          };
    }

    const market = match.best;

    // --- the price ---
    const spent = this.now() - startedAt;
    const result = await this.deps.service.resolve(
      { commodity, market: market.market, state: market.state },
      { budgetMs: Math.max(0, this.budgetMs - spent) },
    );

    const record = result.records[0];
    if (record === undefined) {
      // Offer a neighbour rather than a dead end, same as the web channel.
      const nearby = this.deps.store.nearbyMarketsWithData(
        commodity,
        market.district,
        market.market,
        1,
      )[0];

      return {
        status: 'no_data',
        speak:
          nearby === undefined
            ? answers.noDataAtAll(commodity)
            : answers.noDataHereOfferNearby(commodity, listName(nearby, markets)),
        ...(nearby === undefined ? {} : { options: [listName(nearby, markets)] }),
      };
    }

    // Resolved above; read its price from the store rather than trusting any
    // number in the request.
    const previous = this.previousRecord(commodity, previousMarket, market);
    const { reply, status } = answerForRecord(answers, record, previous);
    const details = priceDetails(result.records, this.deps.dictionary, new Date(this.now()));

    this.deps.logger.info(
      {
        commodity,
        market: market.market,
        status,
        freshness: result.freshness,
        elapsedMs: this.now() - startedAt,
      },
      'phone tool answered',
    );

    return {
      status,
      speak: reply,
      record,
      ...(result.freshness === null ? {} : { freshness: result.freshness }),
      ...(details === null ? {} : { details, facts: detailsLine(details) }),
    };
  }

  /**
   * Lists the crops a mandi currently has prices for.
   *
   * The commonest dead end on a real call was a caller reaching a mandi with
   * no onion and having no way to find out what it did carry. Asked twice,
   * refused twice. This answers it.
   */
  async cropsAtMandi(request: CropsAtMandiRequest): Promise<MandiPriceResponse> {
    const { markets, answers, store } = this.deps;

    const match = markets.find(request.market, {
      ...(request.state === undefined ? {} : { preferState: request.state }),
    });

    if (match.best === null && match.options.length > 1) {
      const options = match.options.slice(0, 3);
      return {
        status: 'ambiguous',
        speak: answers.chooseMarket(options),
        options: options.map((o) => spokenName(o)),
      };
    }
    if (match.best === null) {
      const near = markets.suggest(request.market, 2);
      return near.length === 0
        ? { status: 'not_found', speak: answers.marketNotFound() }
        : {
            status: 'confirm',
            speak: answers.didYouMeanMarket(near),
            options: near.map((o) => spokenName(o)),
          };
    }

    const crops = store.commoditiesAtMarket(match.best.market, 12);
    if (crops.length === 0) {
      return {
        status: 'no_data',
        speak: answers.nothingAtThisMarket(match.best.market),
      };
    }

    return {
      status: 'crops_here',
      speak: answers.cropsAvailableHere(
        match.best.market,
        crops.map((c) => c.commodity),
      ),
      options: crops.slice(0, 6).map((c) => c.commodity),
    };
  }

  /**
   * Lists the mandis that have a price for a crop, optionally in one region.
   *
   * This is the question the agent could not answer at all: asked four times
   * on one real call ("और कौन-कौन सी मंडी है आपके पास?", "राजस्थान में कौन सी
   * मंडी है?", "थाने डिस्ट्रिक्ट में दो-तीन बता सकती हैं?"), refused every
   * time, and twice papered over by the agent inventing a mandi name — which
   * is how a caller asking about Rajasthan got a lookup against Kota, and a
   * caller asking about Maharashtra got Nashik, neither of which it had asked
   * about or had data for.
   */
  async marketsForCrop(request: MarketsForCropRequest): Promise<MandiPriceResponse> {
    const { dictionary, markets, answers, store } = this.deps;

    const commodity = dictionary.canonicalName(request.commodity);
    if (commodity === null) {
      return { status: 'not_found', speak: answers.commodityNotFound() };
    }

    // A region may be either a state or a district, and a caller does not
    // distinguish. They also name more than one place at a time — "थाने,
    // मुंबई" — so each part is tried, longest first, before giving up.
    const spoken = (request.region ?? '').trim();
    const place = spoken === '' ? null : resolveRegion(spoken, markets);
    const district = place?.district ?? null;
    let state = place?.state ?? null;

    // A region the caller named but we could not place must not quietly become
    // a nationwide search. Asked for Thane, a caller was read three Tamil Nadu
    // retail yards at 8,500 a quintal: every number real, none of it an answer
    // to the question, and nothing in the reply admitting the area had been
    // dropped. Neither Thane nor Mumbai reports in this data, and saying so is
    // the only honest reply.
    if (spoken !== '' && place === null) {
      return { status: 'not_found', speak: answers.regionNotFound() };
    }

    // With no region named, stay in the state the conversation is already in.
    // Ordering is by price across everything the store holds, so a bare "which
    // mandis do you have?" otherwise answered a Maharashtra caller with three
    // Tamil Nadu retail yards — true, and useless to them.
    const inherited =
      district === null && state === null && request.previousMarket !== undefined
        ? (markets.find(request.previousMarket).best?.state ?? null)
        : null;
    if (inherited !== null) state = inherited;

    const found = store.marketsWithCommodity(commodity, {
      ...(state === null ? {} : { state }),
      ...(district === null ? {} : { district }),
      limit: 5,
    });

    // The inherited state is context rather than something the caller said, so
    // it is not read back to them as though they had asked for it.
    const where = district ?? (inherited === null ? state : null) ?? undefined;

    if (found.length === 0) {
      return {
        status: 'no_data',
        speak: answers.noMarketsForCrop(commodity, where),
      };
    }

    this.deps.logger.info(
      { commodity, region: where ?? null, found: found.length },
      'markets-for-crop answered',
    );

    const named = found.map((m) => ({ name: listName(m, markets), modalPrice: m.modalPrice }));

    return {
      status: 'markets_here',
      speak: answers.marketsForCrop(commodity, named, where),
      options: named.slice(0, 3).map((m) => m.name),
    };
  }

  /**
   * Looks up what the caller was told a moment ago, so the answer can compare.
   *
   * Read from the store rather than trusted from the request: the agent sends
   * a mandi name, not a price, and inventing the earlier number would be
   * exactly the kind of fabrication this endpoint exists to prevent.
   */
  private previousRecord(
    commodity: string,
    previous: MarketRef | null,
    current: MarketRef,
  ): PriceRecord | undefined {
    if (previous === null) return undefined;
    // Comparing a mandi with itself is not a comparison.
    if (previous.market === current.market) return undefined;

    return (
      this.deps.store.findLatest({
        commodity,
        market: previous.market,
        state: previous.state,
      }) ?? undefined
    );
  }
}

/**
 * Turns what the caller said about a place into a district or a state.
 *
 * Callers rarely name one clean region. They say "थाने, मुंबई", or "नॉर्थ
 * त्रिपुरा में दासदा", so the whole phrase is tried first and then each part,
 * longest first — the longest part is the most specific thing they said, and
 * matching it beats matching a stray word out of the same breath.
 */
function resolveRegion(
  spoken: string,
  markets: MarketIndex,
): { district: string | null; state: string | null } | null {
  const parts = spoken
    .split(/[,/|]|\sऔर\s|\sand\s/)
    .map((part) => part.trim())
    .filter((part) => part !== '' && part !== spoken);

  const candidates = [spoken, ...parts];

  // Districts are checked across every candidate before any state is, because
  // specificity beats word order: in "नासिक, महाराष्ट्र" both halves resolve,
  // and the caller meant the district. Picking per-candidate instead answered
  // with the whole of Maharashtra.
  for (const candidate of candidates) {
    const district = markets.findDistrict(candidate);
    if (district !== null) return { district, state: null };
  }

  for (const candidate of candidates) {
    const state = markets.findState(candidate);
    if (state !== null) return { district: null, state };
  }

  return null;
}

/**
 * The name as the agent should read it out: no sub-yard qualifier, no APMC.
 * Matches how the spoken sentence names the same mandi.
 */
function spokenName(market: Pick<MarketRef, 'market'>): string {
  const base = market.market.split('(')[0] ?? market.market;
  const trimmed = base.replace(/\bAPMC\b/gi, '').replace(/\s+/g, ' ').trim();
  return trimmed === '' ? base.trim() : trimmed;
}
