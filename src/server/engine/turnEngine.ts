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
import { listName } from '../answer/listName.js';
import type { ConversationParser } from '../nlu/parser.js';
import type { SessionStore } from '../session/store.js';
import type { PriceStore } from '../sources/store.js';
import { AnswerBuilder } from '../answer/builder.js';
import { answerForRecord } from '../core/answerForRecord.js';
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
  parser: ConversationParser;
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

    // Awaited because the LLM-backed parser is async; the rule parser returns
    // a plain value and awaiting it costs nothing.
    const understanding = await this.options.parser.parse(heard, {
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

      case 'affirm': {
        // "हाँ" is only meaningful against something we actually offered.
        const offered = session.pendingNearby;
        const crop = session.lastCommodity;
        if (offered === undefined || crop === undefined) {
          return this.reply(session, {
            reply: this.answers.notUnderstood(),
            status: 'not_understood',
          });
        }
        delete session.pendingNearby;
        return this.quote(session, crop, offered);
      }

      case 'deny':
        delete session.pendingNearby;
        return this.reply(session, {
          reply: this.answers.askMarket(),
          status: 'need_market',
        });

      case 'list_crops':
        return this.listCrops(session, understanding.market);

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
      // No crop. What to say depends on how much of the sentence we did
      // recognise, because each case needs the caller to do something
      // different next.
      if (marketWordsIn === undefined) {
        // Nothing left over at all — they simply have not said a crop yet.
        return this.reply(session, {
          reply: this.answers.askCommodity(),
          status: 'need_commodity',
        });
      }

      const whole = this.options.markets.find(marketWordsIn, {
        preferState: session.lastMarket?.state,
        preferDistrict: session.lastMarket?.district,
      });
      if (whole.best !== null || whole.options.length > 0) {
        // The leftovers are entirely a mandi name, so the crop is the missing
        // half and asking for it is exactly right.
        return this.reply(session, {
          reply: this.answers.askCommodity(),
          status: 'need_commodity',
        });
      }

      if (this.containsKnownMarket(marketWordsIn)) {
        // Part of it is a real mandi, so the rest was meant to be the crop.
        // Blaming the mandi would send them off to re-say the half they got
        // right ("ड्रैगनफ्रूट का भाव लासलगाँव में").
        return this.reply(session, {
          reply: this.answers.commodityNotFound(),
          status: 'not_found',
        });
      }

      // None of it landed, but they did say something. Naming both halves
      // tells them what to re-say; "समझ नहीं आया" alone leaves them guessing
      // which part to change. (A genuinely empty parse never reaches here —
      // that is handled as 'unknown' before any price handling.)
      return this.reply(session, {
        reply: this.answers.cropOrMarketNotFound(),
        status: 'not_found',
      });
    }

    if (marketWordsIn === undefined) {
      // A bare crop inherits the mandi under discussion, the mirror of a bare
      // mandi inheriting the crop. Without this, a caller who has been
      // talking about Pune and then says "टमाटर" is asked which mandi they
      // mean — which, on a real call, is the question that makes the service
      // feel like a form rather than a conversation.
      if (session.lastMarket !== undefined) {
        session.lastCommodity = commodity;
        return this.quote(session, commodity, session.lastMarket);
      }

      // Nothing established yet, so the mandi genuinely has to be asked for.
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

  /**
   * Whether any single word in the phrase resolves to a market.
   *
   * Used only to word a failure accurately: "ड्रैगनफ्रूट का भाव लासलगाँव में"
   * names a real mandi, so the unknown part is the crop.
   */
  private containsKnownMarket(words: string): boolean {
    for (const word of words.split(/\s+/)) {
      if (word.trim() === '') continue;
      const found = this.options.markets.find(word);
      if (found.best !== null || found.options.length > 0) return true;
    }
    return false;
  }

  /**
   * Answers "what does this mandi have?".
   *
   * The commonest dead end on a real call: a caller reaches a mandi with no
   * onion, asks which crops it does carry, and gets told only a named crop
   * can be looked up. The store already knew the answer.
   */
  private async listCrops(
    session: ReturnType<SessionStore['getOrCreate']>,
    marketWords: string | undefined,
  ): Promise<TurnResult> {
    // The mandi under discussion, unless the caller named another.
    const market =
      marketWords === undefined
        ? session.lastMarket
        : (this.options.markets.find(marketWords, {
            preferState: session.lastMarket?.state,
            preferDistrict: session.lastMarket?.district,
          }).best ?? session.lastMarket);

    if (market === undefined) {
      return this.reply(session, {
        reply: this.answers.askMarket(),
        status: 'need_market',
      });
    }

    const crops = this.options.store.commoditiesAtMarket(market.market, 12);
    session.lastMarket = market;

    if (crops.length === 0) {
      return this.reply(session, {
        reply: this.answers.nothingAtThisMarket(market.market),
        status: 'no_data',
      });
    }

    this.step(session.id, 'fetched', `${market.market}: ${crops.length} crops`);
    return this.reply(session, {
      reply: this.answers.cropsAvailableHere(
        market.market,
        crops.map((c) => c.commodity),
      ),
      status: 'crops_here',
      options: crops.slice(0, 4).map((c) => c.commodity),
    });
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

      // Park the offer so a plain "हाँ" has something to accept. Without this
      // the caller answers "yes" and it is parsed as a mandi name.
      if (nearby === undefined) delete session.pendingNearby;
      else session.pendingNearby = nearby;

      // Naming what this mandi *does* carry beats sending the caller away:
      // they rang about this market, and a list of real crops here is more
      // use than a different village.
      const alsoHere = this.options.store.commoditiesAtMarket(market.market, 6);

      let reply: string;
      if (nearby !== undefined) {
        reply = this.answers.noDataHereOfferNearby(commodity, listName(nearby, this.options.markets));
      } else if (alsoHere.length > 0) {
        reply = this.answers.cropsAvailableHere(
          market.market,
          alsoHere.map((c) => c.commodity),
        );
      } else {
        reply = this.answers.noDataAtAll(commodity);
      }

      return this.reply(session, { reply, status: 'no_data' });
    }

    this.step(
      session.id,
      'fetched',
      `${result.records.length} records, latest ${record.arrivalDate} (${result.freshness})`,
    );

    // Shared with the phone tool, so both channels word an answer identically.
    const { reply, status } = answerForRecord(this.answers, record, session.lastRecord);

    session.lastCommodity = commodity;
    session.lastMarket = market;
    session.lastRecord = record;
    delete session.pendingNearby;

    this.step(session.id, 'answered', 'जवाब तैयार');

    return this.reply(session, {
      reply,
      record,
      status,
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
