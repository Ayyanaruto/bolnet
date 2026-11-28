/**
 * OpenAI as an understanding provider.
 *
 * Structured outputs with `strict: true` are used rather than prompting for
 * JSON and parsing it. The brief requires it and the reason is practical: a
 * model asked for free text occasionally returns prose, an apology, or JSON
 * wrapped in a code fence, and every one of those turns into a parse error on
 * a live call. With a schema the shape is guaranteed, so the only thing left
 * to validate is whether the *values* are real.
 *
 * The model is told to return the caller's own words verbatim, never to
 * translate, and never to correct a spelling. That is deliberate: the
 * dictionary and the market index already know how to resolve "प्यास" to
 * Onion and "लासल गांव" to Lasalgaon, and a model that helpfully "fixes" a
 * mandi name to a real-sounding one it invented would defeat them.
 */

import OpenAI from 'openai';
import type { Logger } from 'pino';
import type { Intent } from '../../../shared/types.js';
import { LLM_INTENTS, type LlmContext, type LlmProposal, type LlmProvider } from './provider.js';

/**
 * Default model.
 *
 * Chosen by measuring, not by reputation: on a real Hindi utterance with this
 * exact schema, gpt-5.4-mini answered in 1.16s against gpt-5.4-nano's 2.47s
 * and gpt-4o-mini's 1.67s, all three returning identical, correct fields.
 * Overridable with OPENAI_MODEL.
 */
export const DEFAULT_OPENAI_MODEL = 'gpt-5.4-mini';

/**
 * The brief's budget. Past this the rule parser answers instead — a caller
 * waiting on a phone cannot be held while a model thinks.
 */
const DEFAULT_TIMEOUT_MS = 5_000;

/** Longest utterance sent upstream. Real questions are far shorter. */
const MAX_INPUT_CHARS = 400;

const SYSTEM_PROMPT = `You read one short utterance from someone phoning an Indian mandi price line, and extract what they asked for.

They speak Hindi, Marathi or Hinglish, in Devanagari or Latin script, often transcribed imperfectly by speech recognition.

Rules:
- Return the caller's own words for the crop and the mandi, verbatim, in whatever script they used. Never translate them. Never correct a spelling, even one that looks wrong — a later step resolves misheard words against real data.
- Do not include words like "mandi", "bhav", "price", "में", "का" in the market or commodity fields. Only the name itself.
- commodity is the crop. market is the place. Use null for anything not stated.
- intent is price_query when a crop or a mandi is being asked about; followup_market when only a place is named and a crop is already under discussion; repeat to hear the last answer again; help; bye; greeting; affirm for yes; deny for no; unknown when nothing is clear.`;

/** The schema the model must satisfy. `strict: true` makes it a guarantee. */
const RESPONSE_SCHEMA = {
  type: 'json_schema' as const,
  json_schema: {
    name: 'mandi_query',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        intent: { type: 'string', enum: [...LLM_INTENTS] },
        commodity: {
          type: ['string', 'null'],
          description: "The crop, in the caller's own words and script.",
        },
        market: {
          type: ['string', 'null'],
          description: "The mandi or place, in the caller's own words and script.",
        },
        state: { type: ['string', 'null'], description: 'The Indian state, if stated.' },
      },
      required: ['intent', 'commodity', 'market', 'state'],
      additionalProperties: false,
    },
  },
};

export interface OpenAiProviderOptions {
  apiKey: string;
  logger: Logger;
  model?: string;
  timeoutMs?: number;
  /** Injectable for tests. */
  client?: Pick<OpenAI, 'chat'>;
}

export class OpenAiProvider implements LlmProvider {
  readonly name = 'openai';

  private readonly client: Pick<OpenAI, 'chat'>;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: OpenAiProviderOptions) {
    this.model = options.model ?? DEFAULT_OPENAI_MODEL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.client =
      options.client ??
      new OpenAI({
        apiKey: options.apiKey,
        timeout: this.timeoutMs,
        // One retry only: the rule parser is a better use of the remaining
        // time than a second round trip the caller is waiting through.
        maxRetries: 1,
      });
  }

  async propose(text: string, context: LlmContext): Promise<LlmProposal | null> {
    const utterance = text.trim().slice(0, MAX_INPUT_CHARS);
    if (utterance === '') return null;

    const startedAt = Date.now();

    try {
      const completion = await this.client.chat.completions.create(
        {
          model: this.model,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'system', content: this.contextLine(context) },
            { role: 'user', content: utterance },
          ],
          response_format: RESPONSE_SCHEMA,
        },
        { timeout: this.timeoutMs },
      );

      const content = completion.choices[0]?.message.content;
      if (content === undefined || content === null || content === '') return null;

      // `strict: true` guarantees the shape, but the response is still parsed
      // defensively: a refusal or a truncated stream would otherwise throw
      // here rather than falling back.
      const parsed: unknown = JSON.parse(content);
      const proposal = this.readProposal(parsed);

      this.options.logger.debug(
        {
          model: this.model,
          ms: Date.now() - startedAt,
          intent: proposal?.intent,
          tokens: completion.usage?.total_tokens,
        },
        'llm proposal',
      );

      return proposal;
    } catch (err) {
      // Timeouts, rate limits, auth failures and malformed JSON all land here
      // and all mean the same thing to the caller: use the rule parser.
      this.options.logger.warn(
        { model: this.model, ms: Date.now() - startedAt, err: errorMessage(err) },
        'llm unavailable, falling back to rules',
      );
      return null;
    }
  }

  /** What the conversation already established, so a bare mandi reads right. */
  private contextLine(context: LlmContext): string {
    const parts: string[] = [];
    if (context.lastCommodity !== undefined) {
      parts.push(`A crop is already under discussion: ${context.lastCommodity}.`);
    }
    if (context.awaitingChoice === true) {
      parts.push('The caller was just read a numbered list of mandis and is choosing one.');
    }
    return parts.length === 0 ? 'No prior context on this call.' : parts.join(' ');
  }

  /** Reads the model's object without trusting it to be well formed. */
  private readProposal(value: unknown): LlmProposal | null {
    if (typeof value !== 'object' || value === null) return null;
    const row = value as Record<string, unknown>;

    const intent = row.intent;
    if (typeof intent !== 'string' || !(LLM_INTENTS as readonly string[]).includes(intent)) {
      return null;
    }

    return {
      intent: intent as Intent,
      commodity: readText(row.commodity),
      market: readText(row.market),
      state: readText(row.state),
    };
  }
}

function readText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  // Models sometimes emit the string "null" rather than the JSON null.
  if (trimmed === '' || trimmed.toLowerCase() === 'null') return null;
  return trimmed;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
