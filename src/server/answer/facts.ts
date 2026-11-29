/**
 * The facts behind a spoken answer, for questions the sentence did not expect.
 *
 * The phone agent receives only `speak`, so for a long time it could say the
 * price and nothing else. Asked on a real call what grade the tomatoes were,
 * it replied that the government record does not carry grades — which is
 * false. Every row holds a variety and a grade. The agent had simply never
 * been given them, and filled the gap with a confident guess, which is the
 * one behaviour this whole service is built to prevent.
 *
 * So the tool now returns the row's full detail alongside the sentence. The
 * rule that matters is unchanged and gets stricter: the agent still invents
 * nothing. It can now answer "what grade?", "what was the lowest?", "how old
 * is this?" because the answer is in front of it, and it must still refuse
 * anything that is not.
 */

import type { PriceRecord } from '../../shared/types.js';
import type { CommodityDictionary } from '../nlu/commodities.js';

export interface VarietyRow {
  variety: string;
  grade: string;
  modalPrice: number;
  minPrice: number;
  maxPrice: number;
}

export interface PriceDetails {
  crop: string;
  cropHindi: string | null;
  market: string;
  district: string;
  state: string;
  /** The market's own arrival date, ISO. Never our fetch date. */
  arrivalDate: string;
  /** Whole days between that date and today. 0 means today. */
  ageDays: number;
  modalPrice: number;
  minPrice: number;
  maxPrice: number;
  /** Mean modal price across every variety and grade reported that day. */
  averagePrice: number;
  /** Of the row being quoted. */
  variety: string;
  grade: string;
  /** Every variety and grade this mandi reported for this crop. */
  varieties: VarietyRow[];
  unit: 'INR/quintal';
  source: string;
}

/** Whole days between an ISO date and a reference day, never negative. */
export function ageInDays(arrivalDate: string, today: Date): number {
  const then = Date.parse(`${arrivalDate}T00:00:00Z`);
  if (Number.isNaN(then)) return 0;

  const now = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.max(0, Math.round((now - then) / 86_400_000));
}

/**
 * Gathers every row behind one answer.
 *
 * `records` is what the resolver returned for this crop at this mandi, which
 * is one row per variety and grade. The first is the one being quoted; the
 * rest are what makes "which varieties are there?" answerable.
 */
export function priceDetails(
  records: readonly PriceRecord[],
  dictionary: CommodityDictionary,
  today: Date,
): PriceDetails | null {
  const quoted = records[0];
  if (quoted === undefined) return null;

  const varieties: VarietyRow[] = records.map((r) => ({
    variety: r.variety,
    grade: r.grade,
    modalPrice: r.modalPrice,
    minPrice: r.minPrice,
    maxPrice: r.maxPrice,
  }));

  const mean =
    varieties.reduce((sum, v) => sum + v.modalPrice, 0) / Math.max(1, varieties.length);

  return {
    crop: quoted.commodity,
    cropHindi: dictionary.hindiLabel(quoted.commodity),
    market: quoted.market,
    district: quoted.district,
    state: quoted.state,
    arrivalDate: quoted.arrivalDate,
    ageDays: ageInDays(quoted.arrivalDate, today),
    modalPrice: quoted.modalPrice,
    // Across the whole day's reporting, not just the quoted row: a caller
    // asking for the lowest means the lowest anyone paid there.
    minPrice: Math.min(...varieties.map((v) => v.minPrice)),
    maxPrice: Math.max(...varieties.map((v) => v.maxPrice)),
    averagePrice: Math.round(mean),
    variety: quoted.variety,
    grade: quoted.grade,
    varieties,
    unit: 'INR/quintal',
    source: quoted.sourceName,
  };
}

/**
 * The same facts as one line of text, for an agent that receives a string.
 *
 * Sarvam's tool response is a template, so this is what actually reaches the
 * model. It is labelled as reference rather than script, and written in
 * English like the rest of the prompt, so that the agent composes a Hindi
 * answer from it instead of reading it out.
 */
export function detailsLine(details: PriceDetails): string {
  const age =
    details.ageDays === 0
      ? "today's"
      : details.ageDays === 1
        ? '1 day old'
        : `${details.ageDays} days old`;

  const varieties = details.varieties
    .map((v) => `${v.variety}/${v.grade} modal ${v.modalPrice} (low ${v.minPrice}, high ${v.maxPrice})`)
    .join('; ');

  return [
    `REFERENCE, not a script. Answer from this only if asked; never read it out whole.`,
    `crop=${details.crop}${details.cropHindi === null ? '' : ` (${details.cropHindi})`}`,
    `mandi=${details.market}, district=${details.district}, state=${details.state}`,
    `market date=${details.arrivalDate} (${age})`,
    `modal=${details.modalPrice}, lowest=${details.minPrice}, highest=${details.maxPrice}, average=${details.averagePrice} INR/quintal`,
    `quoted variety=${details.variety}, grade=${details.grade}`,
    `all varieties reported that day: ${varieties}`,
    `source=${details.source}`,
  ].join(' | ');
}
