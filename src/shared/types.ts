/**
 * Types shared by the server and the browser client.
 *
 * `PriceRecord` is the normalised shape every channel speaks from. The raw
 * upstream shape it is normalised *from* is documented in docs/data-source.md
 * and parsed in src/server/sources/ — nothing outside that directory should
 * ever see a snake_case upstream row.
 */

/** Where a record came from, which the UI shows and the answer wording respects. */
export type Freshness = 'live' | 'cache' | 'seed';

/** One market's price for one commodity on one day. Prices are ₹ per quintal. */
export interface PriceRecord {
  state: string;
  district: string;
  market: string;
  commodity: string;
  variety: string;
  grade: string;
  /** ISO `YYYY-MM-DD` — the market's own arrival date, never our fetch date. */
  arrivalDate: string;
  minPrice: number;
  maxPrice: number;
  modalPrice: number;
  unit: 'INR/quintal';
  source: Freshness;
  /** ISO timestamp of when we got this from upstream. */
  fetchedAt: string;
  /** Human-readable attribution, e.g. "data.gov.in (Agmarknet)". */
  sourceName: string;
}

/** A query against any price source. */
export interface PriceQuery {
  commodity: string;
  market?: string;
  state?: string;
}

/** Every price source implements this, so the request path can layer them. */
export interface PriceSource {
  name: string;
  getPrices(q: PriceQuery): Promise<PriceRecord[]>;
  /**
   * Every row the source holds right now, paged.
   *
   * Optional because the request path never needs it — a caller wants one
   * crop at one mandi. The refresher does: filtering by crop is what left
   * the store holding two thirds of a day upstream had published in full.
   */
  getAll?(options?: { maxPages?: number; spacingMs?: number }): Promise<PriceRecord[]>;
}

/** A market as held in the searchable index used for mandi matching. */
export interface MarketRef {
  market: string;
  district: string;
  state: string;
}

/** What the caller wants, as understood from their words. */
export type Intent =
  | 'price_query'
  | 'followup_market'
  | 'menu_choice'
  | 'repeat'
  | 'help'
  | 'bye'
  /** A bare "नमस्ते", which opens the conversation rather than confusing it. */
  | 'greeting'
  /** "हाँ" — accepts an offer, such as checking a nearby mandi. */
  | 'affirm'
  /** "नहीं" — declines it. */
  | 'deny'
  /** "इस मंडी में क्या है?" — which crops this mandi has prices for. */
  | 'list_crops'
  | 'unknown';

/** The parsed reading of one caller utterance. */
export interface Understanding {
  intent: Intent;
  /** Canonical Agmarknet commodity name, once validated against the dictionary. */
  commodity?: string;
  /** Raw market words as spoken; resolution to a real market happens later. */
  market?: string;
  state?: string;
  /** Keypad digit or spoken ordinal, for the disambiguation menu. */
  choice?: number;
  /** Confidence the parser had, for logging and for preferring the LLM or rules. */
  confidence: number;
}

/** One line of the "what Bolnet is doing" log, streamed to the UI over SSE. */
export interface Step {
  /** Monotonic within a session, so the UI can order and de-duplicate. */
  seq: number;
  /** Devanagari text shown to the user. */
  text: string;
  /** Machine-readable stage name, for metrics and tests. */
  stage: 'heard' | 'understood' | 'fetching' | 'fetched' | 'answered' | 'error';
  at: string;
}

/** The outcome of one conversational turn, however the turn arrived. */
export interface TurnResult {
  /** Devanagari sentence to speak and caption, ready to say as-is. */
  reply: string;
  record?: PriceRecord;
  /** Options read out when several mandis match; never more than 3. */
  options?: string[];
  freshness?: Freshness;
  status: TurnStatus;
}

/**
 * Turn outcomes. These double as the `status` values of the phone tool
 * endpoint, so the phone agent and the web app describe the same situations
 * with the same words.
 */
export type TurnStatus =
  | 'ok'
  | 'ambiguous'
  | 'not_found'
  | 'no_data'
  | 'stale'
  | 'need_commodity'
  | 'need_market'
  | 'not_understood'
  | 'greeting'
  /** Answered with the crops a mandi carries rather than one price. */
  | 'crops_here'
  | 'bye';

/** What the app can currently do, given which keys are present. */
export interface Capabilities {
  voice: 'browser' | 'sarvam';
  nlu: 'rules' | 'openai';
  data: Freshness;
  breaker: 'closed' | 'open' | 'half-open';
  lastRefreshAt: string | null;
  phoneTool: 'secured' | 'open';
}
