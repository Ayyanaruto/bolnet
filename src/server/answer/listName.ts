/**
 * How a mandi is named when it is offered rather than asked for.
 *
 * Two different jobs hide behind "the mandi's name". When the caller named the
 * mandi themselves, the short form is right: they said "Lasalgaon" and should
 * hear "Lasalgaon", not "Lasalgaon(Vinchur)" — that is `marketName` in
 * builder.ts, and it is what the price sentence uses.
 *
 * When *we* put a mandi forward — in a list to choose from, or as a neighbour
 * worth trying — the short form can be actively wrong. "Pune(Pimpri)" read as
 * "Pune" announced onion at 4,300 while a follow-up lookup for Pune resolved
 * to APMC Pune and correctly reported no onion at all. One spoken name, two
 * different yards, and the caller left believing the service contradicted
 * itself.
 *
 * So the test is not whether two names in a list collide with each other. It
 * is whether the name, said back, reaches this same mandi. Where it does not,
 * the qualifier is the part carrying the meaning and it is kept.
 */

import type { MarketRef } from '../../shared/types.js';
import type { MarketIndex } from '../nlu/markets.js';

/** The short spoken form: no sub-yard qualifier, no APMC. */
export function shortName(market: Pick<MarketRef, 'market'>): string {
  const base = market.market.split('(')[0] ?? market.market;
  const trimmed = base.replace(/\bAPMC\b/gi, '').replace(/\s+/g, ' ').trim();
  return trimmed === '' ? market.market.trim() : trimmed;
}

/** A name the caller can say back and reach this mandi. */
export function listName(market: MarketRef, markets: MarketIndex): string {
  const short = shortName(market);
  const resolved = markets.find(short).best;

  const reachesThisOne =
    resolved !== null &&
    resolved.market === market.market &&
    resolved.district === market.district;

  if (reachesThisOne) return short;

  const qualifier = /\(([^)]+)\)/.exec(market.market)?.[1]?.trim();
  return qualifier === undefined || qualifier === '' ? short : `${short} ${qualifier}`;
}
