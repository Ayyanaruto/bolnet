/**
 * The conversation engine.
 *
 * One turn in, one spoken reply out. The web app drives this directly; the
 * phone channel reaches the same resolver, data tiers and answer builder
 * through the tool endpoint, which is what keeps the two channels from ever
 * disagreeing about a price.
 *
 * The engine itself holds no HTTP, no audio and no timers, so the whole
 * conversation script is testable without a server — `onStep` is the only way
 * it talks to the outside world.
 */

import type { Logger } from 'pino';
import type {
  MarketRef,
  PriceQuery,
  PriceRecord,
  Step,
  TurnResult,
} from '../../shared/types.js';
import type { PriceService } from '../core/priceService.js';
import type { CommodityDictionary } from '../nlu/commodities.js';
import type { MarketIndex } from '../nlu/markets.js';
import type { RuleParser } from '../nlu/parser.js';
import type { SessionStore } from '../session/store.js';
import type { PriceStore } from '../sources/store.js';
import { AnswerBuilder } from '../answer/builder.js';
import { safeTranscript } from '../logger.js';

export interface TurnInput {
  sessionId: string;
  /** What the caller said or typed. */
  text?: string;
  /** A keypad press, which answers an open menu. */
  keypad?: string;
}

export interface TurnEngineOptions {
  service: PriceService;
  store: PriceStore;
  dictionary: CommodityDictionary;
  markets: MarketIndex;
  parser: RuleParser;
  sessions: SessionStore;
  logger: Logger;
  /** Emits progress for the "what Bolnet is doing" panel. */
  onStep?: (sessionId: string, step: Step) => void;
  /** Injectable clock, so date wording is testable. */
  now?: () => Date;
  /** Budget passed down to the data layer; the phone tool passes less. */
  budgetMs?: number;
}

export class TurnEngine {
  private readonly answers: AnswerBuilder;
  private stepSeq = new Map<string, number>();

  constructor(private readonly options: TurnEngineOptions) {
    this.answers = new AnswerBuilder({
      dictionary: options.dictionary,
      ...(options.now === undefined ? {} : { today: options.now() }),
    });
  }

  /** Exposed so the phone tool can build identical sentences. */
  get answerBuilder(): AnswerBuilder {
    return this.answers;
  }

  async handle(input: TurnInput): Promise<TurnResult> {
    const session = this.options.sessions.getOrCreate(input.sessionId);
    const heard = (input.keypad ?? input.text ?? '').trim();

    this.step(input.sessionId, 'heard', `सुना: ${heard}`);
    this.options.logger.debug(
      { sessionId: input.sessionId, heard: safeTranscript(heard) },
      'turn received',
    );

    if (heard === '') {
      return this.reply(session, {
        reply: this.answers.notUnderstood(),
        status: 'not_understood',
      });
    }

    // A keypad press is only ever an answer to an open menu.
    if (input.keypad !== undefined && session.pendingOptions !== undefined) {
      return this.resolveChoice(session, Number(input.keypad));
    }

    const understanding = this.options.parser.parse(heard, {
      awaitingChoice: session.pendingOptions !== undefined,
      lastCommodity: session.lastCommodity,
    });

    switch (understanding.intent) {
      case 'greeting':
        return this.reply(session, { reply: this.answers.greeting(), status: 'greeting' });

      case 'help':
        return this.reply(session, { reply: this.answers.help(), status: 'greeting' });

      case 'bye':
        return this.reply(session, { reply: this.answers.goodbye(), status: 'bye' });

      case 'repeat':
        // Repeating the previous answer verbatim matters: a caller who missed
        // a number needs that same number, not a fresh lookup that could
        // return a different one and leave them unsure which they heard.
        return this.reply(session, {
          reply: session.lastReply ?? this.answers.greeting(),
          status: session.lastReply === undefined ? 'greeting' : 'ok',
          ...(session.lastRecord === undefined ? {} : { record: session.lastRecord }),
        });

      case 'menu_choice':
        return this.resolveChoice(session, understanding.choice ?? 0);

      case 'followup_market':
      case 'price_query':
        return this.handlePriceQuery(
          session,
          understanding.commodity,
          understanding.market,
          this.options.parser.namedKnownCommodity(heard),
        );

      case 'unknown':
      default:
        return this.reply(session, {
          reply: this.answers.notUnderstood(),
          status: 'not_understood',
        });
    }
  }

  /** The main path: resolve crop and mandi, fetch, speak. */
  private async handlePriceQuery(
    session: ReturnType<SessionStore['getOrCreate']>,
    commodityIn: string | undefined,
    marketWordsIn: string | undefined,
    namedKnownCrop: boolean,
  ): Promise<TurnResult> {
    // Fall back to what the conversation already established, which is what
    // makes "और पिंपलगाँव का?" and "अब टमाटर का?" both work.
    const commodity = commodityIn ?? session.lastCommodity;

    if (commodity === undefined) {
      return this.reply(session, {
        reply: this.answers.askCommodity(),
        status: 'need_commodity',
      });
    }

    if (marketWordsIn === undefined) {
      // Remember the crop so the next utterance can be just a mandi name.
      session.lastCommodity = commodity;
      return this.reply(session, { reply: this.answers.askMarket(), status: 'need_market' });
    }

    // The conversation's own location breaks ties the way a person would: a
    // caller discussing Nashik who says "दिंडोरी" means the Nashik one, not
    // the identically-named mandi in Madhya Pradesh.
    const match = this.options.markets.find(marketWordsIn, {
      preferState: session.lastMarket?.state,
      preferDistrict: session.lastMarket?.district,
    });

    if (match.best === null && match.options.length > 1) {
      // Park the menu on the session so a digit or a name can settle it.
      session.pendingOptions = match.options;
      session.pendingCommodity = commodity;
      session.lastCommodity = commodity;

      this.step(
        session.id,
        'understood',
        `समझा: ${commodity} — कई मंडियाँ मिलीं`,
      );
      return this.reply(session, {
        reply: this.answers.chooseMarket(match.options),
        status: 'ambiguous',
        options: match.options.map((o) => o.market),
      });
    }

    if (match.best === null) {
      session.lastCommodity = commodity;
      this.step(session.id, 'error', `मंडी नहीं मिली: ${marketWordsIn}`);
      return this.reply(session, {
        // When the caller never named a crop we recognise, the unmatched words
        // may well have been the crop ("ड्रैगनफ्रूट का भाव"). Blaming the
        // mandi would send them off to re-say the wrong half.
        reply: namedKnownCrop
          ? this.answers.marketNotFound()
          : this.answers.cropOrMarketNotFound(),
        status: 'not_found',
      });
    }

    return this.quote(session, commodity, match.best);
  }

  /** Applies a menu choice, by digit or spoken ordinal. */
  private async resolveChoice(
    session: ReturnType<SessionStore['getOrCreate']>,
    choice: number,
  ): Promise<TurnResult> {
    const options = session.pendingOptions;
    const commodity = session.pendingCommodity ?? session.lastCommodity;

    if (options === undefined || commodity === undefined) {
      return this.reply(session, {
        reply: this.answers.notUnderstood(),
        status: 'not_understood',
      });
    }

    const picked = options[choice - 1];
    if (picked === undefined) {
      // Out of range: re-read the same menu rather than guessing.
      return this.reply(session, {
        reply: this.answers.chooseMarket(options),
        status: 'ambiguous',
        options: options.map((o) => o.market),
      });
    }

    delete session.pendingOptions;
    delete session.pendingCommodity;
    return this.quote(session, commodity, picked);
  }

  /** Fetches and speaks a price for a resolved crop and mandi. */
  private async quote(
    session: ReturnType<SessionStore['getOrCreate']>,
    commodity: string,
    market: MarketRef,
  ): Promise<TurnResult> {
    this.step(session.id, 'understood', `समझा: ${commodity} @ ${market.market}`);
    this.step(session.id, 'fetching', 'data.gov.in (Agmarknet) से डेटा...');

    const query: PriceQuery = {
      commodity,
      market: market.market,
      state: market.state,
    };

    const result = await this.options.service.resolve(query, {
      ...(this.options.budgetMs === undefined ? {} : { budgetMs: this.options.budgetMs }),
    });

    const record = result.records[0];

    if (record === undefined) {
      // Nothing for this crop here. Offer a neighbour that genuinely has data
      // rather than leaving the caller at a dead end.
      const nearby = this.options.store.nearbyMarketsWithData(
        commodity,
        market.district,
        market.market,
        1,
      )[0];

      this.step(session.id, 'error', `${market.market} में डेटा नहीं`);
      session.lastCommodity = commodity;
      session.lastMarket = market;

      return this.reply(session, {
        reply:
          nearby === undefined
            ? this.answers.noDataAtAll(commodity)
            : this.answers.noDataHereOfferNearby(commodity, nearby),
        status: 'no_data',
      });
    }

    this.step(
      session.id,
      'fetched',
      `${result.records.length} records, latest ${record.arrivalDate} (${result.freshness})`,
    );

    const previous = session.lastRecord;
    const isStale = this.answers.isStale(record);

    let reply: string;
    if (isStale) {
      reply = this.answers.stalePrice(record);
    } else if (
      previous !== undefined &&
      // Compare only like with like: a different crop is not a comparison.
      previous.commodity === record.commodity &&
      previous.market !== record.market
    ) {
      reply = this.answers.comparison(record, previous);
    } else {
      reply = this.answers.price(record);
    }

    session.lastCommodity = commodity;
    session.lastMarket = market;
    session.lastRecord = record;

    this.step(session.id, 'answered', 'जवाब तैयार');

    return this.reply(session, {
      reply,
      record,
      status: isStale ? 'stale' : 'ok',
      ...(result.freshness === null ? {} : { freshness: result.freshness }),
    });
  }

  /** Saves the session and returns the result. */
  private reply(
    session: ReturnType<SessionStore['getOrCreate']>,
    result: TurnResult,
  ): TurnResult {
    session.lastReply = result.reply;
    this.options.sessions.save(session);
    return result;
  }

  private step(sessionId: string, stage: Step['stage'], text: string): void {
    const onStep = this.options.onStep;
    if (onStep === undefined) return;

    const seq = (this.stepSeq.get(sessionId) ?? 0) + 1;
    this.stepSeq.set(sessionId, seq);
    onStep(sessionId, { seq, stage, text, at: new Date().toISOString() });
  }
}

/** Re-exported so callers can type a record without reaching into shared. */
export type { PriceRecord };
