/**
 * The understanding provider interface.
 *
 * Exists so the LLM is one file behind a contract rather than a dependency
 * threaded through the engine. Swapping OpenAI for another model, or for a
 * self-hosted one, is a new file implementing this and a line in dataLayer.
 *
 * The contract has one deliberate shape: `propose` returns null rather than
 * throwing or guessing. A provider that is slow, broken, rate-limited or
 * confused yields nothing, and the rule parser answers instead. Understanding
 * is never allowed to become a single point of failure, because the keyless
 * path has to carry the whole product anyway.
 */

import type { Intent } from '../../../shared/types.js';

/**
 * What a provider may propose. Deliberately raw: these are the caller's own
 * words as the model read them, not canonical names. Validation against the
 * dictionary and the market index happens afterwards, in the hybrid parser.
 */
export interface LlmProposal {
  intent: Intent;
  /** The crop as the caller said it, in their own script. */
  commodity: string | null;
  /** The mandi as the caller said it, in their own script. */
  market: string | null;
  state: string | null;
}

export interface LlmContext {
  /** The crop already under discussion, so a bare mandi reads as a follow-up. */
  lastCommodity?: string | undefined;
  /** True when a disambiguation menu is open. */
  awaitingChoice?: boolean | undefined;
}

export interface LlmProvider {
  readonly name: string;
  /**
   * Reads one utterance, or returns null if it cannot.
   *
   * Implementations must not throw: a failure is a null, so the caller falls
   * back without a try/catch at every call site.
   */
  propose(text: string, context: LlmContext): Promise<LlmProposal | null>;
}

/** The intents a provider may return. Kept in step with the rule parser. */
export const LLM_INTENTS = [
  'price_query',
  'followup_market',
  'repeat',
  'help',
  'bye',
  'greeting',
  'affirm',
  'deny',
  'unknown',
] as const satisfies readonly Intent[];
