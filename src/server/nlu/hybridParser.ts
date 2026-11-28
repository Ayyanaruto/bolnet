/**
 * The LLM proposes; the dictionaries validate.
 *
 * This is the rule the brief states and the one that matters most here. The
 * model is good at reading a messy, half-transcribed sentence and saying which
 * part was the crop and which was the place. It is not a source of truth about
 * what crops exist or what mandis are called, and it will produce a confident,
 * plausible, wrong name if allowed to.
 *
 * So nothing the model returns is used directly:
 *
 *   - a proposed crop must resolve in the commodity dictionary, or it is
 *     discarded and the rule parser's reading is used instead;
 *   - a proposed mandi is stripped of scaffolding words and handed to the
 *     market index, which does its own matching and is free to reject it;
 *   - the rule parser runs regardless, and supplies anything the model missed.
 *
 * The result is that the LLM can improve an answer and cannot invent one.
 */

import type { Logger } from 'pino';
import type { Understanding } from '../../shared/types.js';
import type { CommodityDictionary } from './commodities.js';
import { RuleParser, stripScaffolding, type ParserContext } from './parser.js';
import type { LlmProposal, LlmProvider } from './llm/provider.js';

export interface HybridParserOptions {
  rules: RuleParser;
  llm: LlmProvider;
  dictionary: CommodityDictionary;
  logger: Logger;
  /** Reports which path answered, for metrics. */
  onDecision?: (path: 'llm' | 'rules') => void;
}

export class HybridParser {
  constructor(private readonly options: HybridParserOptions) {}

  /**
   * Reads one utterance, preferring the model and falling back to the rules.
   *
   * The rule parse is computed first and always: it costs microseconds, it is
   * the floor the answer cannot drop below, and having it in hand means a slow
   * or wrong model costs nothing but the wait.
   */
  async parse(text: string, context: ParserContext = {}): Promise<Understanding> {
    const fromRules = this.options.rules.parse(text, context);

    // The interface says a provider returns null rather than throwing. This
    // does not depend on every provider honouring that: an exception here
    // would break the whole turn, and a caller would hear nothing at all.
    let proposal: LlmProposal | null = null;
    try {
      proposal = await this.options.llm.propose(text, {
        lastCommodity: context.lastCommodity,
        awaitingChoice: context.awaitingChoice,
      });
    } catch (err) {
      this.options.logger.warn(
        { provider: this.options.llm.name, err: err instanceof Error ? err.message : err },
        'llm provider threw; using the rule reading',
      );
    }

    if (proposal === null) {
      this.options.onDecision?.('rules');
      return fromRules;
    }

    // --- validate the crop against the dictionary ---
    // A name the dictionary does not know is not a crop, however confident the
    // model was. The rule parser's own reading stands in its place.
    const canonical =
      proposal.commodity === null
        ? null
        : this.options.dictionary.canonicalName(proposal.commodity);

    if (proposal.commodity !== null && canonical === null) {
      // The model named something as a crop and the dictionary does not know
      // it. Defer to the rules entirely rather than keeping the model's
      // tidier mandi string, because the rule reading still carries the
      // unrecognised word — and that is what lets the engine answer
      // "that crop was not found" instead of the much less useful
      // "which crop did you want?", which ignores what the caller just said.
      this.options.logger.debug(
        { proposed: proposal.commodity },
        'llm proposed a crop the dictionary does not know; using the rule reading',
      );
      this.options.onDecision?.('rules');
      return fromRules;
    }

    // --- clean the mandi words ---
    // Models include the scaffolding they were told to omit: "लासल गांव मंडी"
    // arrives with "मंडी" attached, and the market index would not match it.
    // The same stripping the rule parser uses is applied here.
    const market =
      proposal.market === null ? null : (stripScaffolding(proposal.market) ?? null);

    // A menu choice is the rule parser's job: it reads keypad digits and
    // spoken ordinals, which the model has no advantage at and can misread.
    if (context.awaitingChoice === true && fromRules.intent === 'menu_choice') {
      this.options.onDecision?.('rules');
      return fromRules;
    }

    const commodity = canonical ?? fromRules.commodity;
    const resolvedMarket = market ?? fromRules.market;

    // With neither half recovered, the model has added nothing.
    if (commodity === undefined && resolvedMarket === undefined) {
      this.options.onDecision?.('rules');
      return fromRules;
    }

    this.options.onDecision?.('llm');
    return {
      // Conversational intents are taken from the rules when they fired, since
      // those are exact phrase matches rather than judgement calls.
      intent: isConversational(fromRules.intent) ? fromRules.intent : proposal.intent,
      ...(commodity === undefined || commodity === null ? {} : { commodity }),
      ...(resolvedMarket === undefined || resolvedMarket === null
        ? {}
        : { market: resolvedMarket }),
      ...(proposal.state === null ? {} : { state: proposal.state }),
      // Higher than the rule parser's own, because two readings agreed on
      // something, but never certain.
      confidence: 0.95,
    };
  }

  /** Delegated unchanged: this is a dictionary question, not a model one. */
  namedKnownCommodity(text: string): boolean {
    return this.options.rules.namedKnownCommodity(text);
  }
}

/**
 * Intents the rule parser decides by exact phrase match. "फिर से बोलिए" is
 * repeat because those words mean repeat, and a model's opinion adds nothing.
 */
function isConversational(intent: Understanding['intent']): boolean {
  return (
    intent === 'repeat' ||
    intent === 'help' ||
    intent === 'bye' ||
    intent === 'greeting' ||
    intent === 'affirm' ||
    intent === 'deny' ||
    intent === 'menu_choice'
  );
}
