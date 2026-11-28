/**
 * Turning a record into a spoken sentence.
 *
 * Extracted so the web engine and the phone tool cannot drift apart. The brief
 * requires the phone and the web to say the same words for the same query, and
 * the only way to guarantee that is for both to run this function rather than
 * each implementing "stale, or comparison, or plain price" separately.
 */

import type { PriceRecord, TurnStatus } from '../../shared/types.js';
import type { AnswerBuilder } from '../answer/builder.js';

export interface SpokenAnswer {
  reply: string;
  status: Extract<TurnStatus, 'ok' | 'stale'>;
}

/**
 * Chooses between the three ways a price gets said.
 *
 * `previous` is the record the caller was last told about. A comparison is
 * only offered when it is the same crop at a different mandi — comparing
 * onion against tomato, or a mandi against itself, would be noise.
 */
export function answerForRecord(
  answers: AnswerBuilder,
  record: PriceRecord,
  previous?: PriceRecord | undefined,
): SpokenAnswer {
  if (answers.isStale(record)) {
    return { reply: answers.stalePrice(record), status: 'stale' };
  }

  const comparable =
    previous !== undefined &&
    previous.commodity === record.commodity &&
    previous.market !== record.market;

  if (comparable) {
    return { reply: answers.comparison(record, previous), status: 'ok' };
  }

  return { reply: answers.price(record), status: 'ok' };
}
