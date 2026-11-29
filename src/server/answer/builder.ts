/**
 * The Hindi answer builder.
 *
 * Everything the caller hears is produced here, and both channels use it, so
 * the phone and the web say the same words for the same query.
 *
 * Lines are written in Devanagari rather than romanised Hindi because speech
 * synthesis reads Devanagari far better — "भाव" is pronounced correctly, while
 * "bhaav" comes out as English. Captions show the same text.
 *
 * The rule that shapes this whole file: **never imply a price is newer than it
 * is.** Every answer states the market's own arrival date, in words the caller
 * can act on. A farmer who hears today's wording over last Tuesday's number
 * may sell a crop on it.
 */

import type { PriceRecord } from '../../shared/types.js';
import type { CommodityDictionary } from '../nlu/commodities.js';

/** Hindi month names, for dates older than yesterday. */
const MONTHS_HI = [
  'जनवरी',
  'फ़रवरी',
  'मार्च',
  'अप्रैल',
  'मई',
  'जून',
  'जुलाई',
  'अगस्त',
  'सितंबर',
  'अक्तूबर',
  'नवंबर',
  'दिसंबर',
];

/** Beyond this, a price is announced as unavailable rather than as a price. */
export const STALE_AFTER_DAYS = 7;

/** Prices are per quintal; a quintal is 100kg. */
const KG_PER_QUINTAL = 100;

export interface AnswerContext {
  /** Today, injectable so date wording is testable. */
  today?: Date;
  dictionary: CommodityDictionary;
}

/**
 * Formats a number the way an Indian reader expects: ₹1,850, not ₹1.850 or
 * ₹1850.
 */
export function formatRupees(value: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(
    Math.round(value),
  );
}

/** Whole days between two dates, ignoring clock time. */
export function daysBetween(fromIso: string, to: Date): number {
  const from = Date.parse(`${fromIso}T00:00:00Z`);
  if (Number.isNaN(from)) return Number.NaN;
  const toUtc = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  return Math.round((toUtc - from) / 86_400_000);
}

/**
 * Says a date the way a person would.
 *
 * "आज" and "कल" only for today and yesterday; anything older gets an explicit
 * date, because "कल" also means tomorrow in Hindi and vaguer words like
 * "परसों" are ambiguous in exactly the way a price must not be.
 */
export function describeDate(isoDate: string, today: Date): string {
  const age = daysBetween(isoDate, today);
  if (age === 0) return 'आज';
  if (age === 1) return 'कल';

  const [year, month, day] = isoDate.split('-');
  const monthName = MONTHS_HI[Number(month) - 1] ?? month;
  const base = `${Number(day)} ${monthName}`;
  // Include the year only when it is not the current one, so the common case
  // stays short to listen to.
  return Number(year) === today.getUTCFullYear() ? base : `${base} ${year}`;
}

/** The crop's Devanagari name, falling back to the canonical English. */
function cropName(canonical: string, dictionary: CommodityDictionary): string {
  return dictionary.hindiLabel(canonical) ?? canonical;
}

/**
 * Market names stay in their official spelling.
 *
 * Transliterating "Lasalgaon" into Devanagari for playback was considered and
 * rejected: a wrong guess at a village's spelling is more jarring to a local
 * than the Latin name, and Hindi TTS reads Latin place names acceptably.
 */
function marketName(record: Pick<PriceRecord, 'market'>): string {
  // Sub-yard qualifiers are dropped when speaking: a caller who asked for
  // Lasalgaon should hear "Lasalgaon", not "Lasalgaon(Vinchur)". The APMC
  // token goes too — it is on roughly half the records, carries no meaning
  // for the caller, and makes a spoken sentence clumsier.
  const base = record.market.split('(')[0] ?? record.market;
  const spoken = base.replace(/\bAPMC\b/gi, '').replace(/\s+/g, ' ').trim();
  return spoken === '' ? base.trim() : spoken;
}

/**
 * Names for a keypad menu, kept distinct from each other.
 *
 * This is the narrower of the two naming problems: the options in a menu are
 * by definition mandis that answer to the same spoken name, so without the
 * qualifier the menu reads "Pune के लिए 1 दबाइए, Pune के लिए 2 दबाइए" and
 * cannot be answered at all.
 *
 * The other problem — a name that is unique in its list but still resolves to
 * a different mandi — is `listName` in listName.ts, which checks against the
 * index rather than against the list.
 */
function distinctNames(markets: readonly Pick<PriceRecord, 'market'>[]): string[] {
  const plain = markets.map((m) => marketName(m));
  const counts = new Map<string, number>();
  for (const name of plain) counts.set(name, (counts.get(name) ?? 0) + 1);

  return markets.map((m, i) => {
    const name = plain[i] as string;
    if ((counts.get(name) ?? 0) < 2) return name;

    const qualifier = /\(([^)]+)\)/.exec(m.market)?.[1]?.trim();
    return qualifier === undefined || qualifier === '' ? name : `${name} ${qualifier}`;
  });
}

export class AnswerBuilder {
  private readonly dictionary: CommodityDictionary;
  private readonly today: Date;

  constructor(context: AnswerContext) {
    this.dictionary = context.dictionary;
    this.today = context.today ?? new Date();
  }

  /** The opening line. */
  greeting(): string {
    return 'नमस्ते, मैं बोलनेट हूँ। किस फसल का भाव जानना है, और किस मंडी का?';
  }

  help(): string {
    return 'आप किसी भी मंडी में किसी फसल का सरकारी भाव पूछ सकते हैं। जैसे — लासलगाँव में प्याज़ का भाव क्या है?';
  }

  goodbye(): string {
    return 'धन्यवाद। फिर भाव जानने के लिए दोबारा कॉल कीजिए।';
  }

  /** Spoken while a lookup is in flight. */
  looking(commodity: string, market: string): string {
    return `${market} मंडी, ${cropName(commodity, this.dictionary)}। एक पल, सरकारी मंडी का डेटा देख रहा हूँ...`;
  }

  /** Filler when a lookup runs long, so the line is never silent. */
  stillLooking(): string {
    return 'बस एक पल...';
  }

  askCommodity(): string {
    return 'किस फसल का भाव चाहिए?';
  }

  askMarket(): string {
    return 'किस मंडी का? मंडी का नाम बोलिए।';
  }

  notUnderstood(): string {
    return 'माफ़ कीजिए, समझ नहीं आया। दोबारा बोलिए या लिखिए।';
  }

  commodityNotFound(): string {
    return 'यह फसल नहीं मिली। फसल का नाम दोबारा बोलिए।';
  }

  marketNotFound(): string {
    return 'यह मंडी नहीं मिली। पास की कोई मंडी बोलिए।';
  }

  /**
   * Used when the unmatched words could be either a crop or a mandi.
   *
   * Asserting "that mandi was not found" for "ड्रैगनफ्रूट का भाव" is a guess,
   * and it sends the caller off to rename the wrong half of their question.
   */
  cropOrMarketNotFound(): string {
    return 'यह फसल या मंडी नहीं मिली। फसल और मंडी का नाम दोबारा बोलिए।';
  }

  /**
   * The numbered menu for an ambiguous mandi.
   *
   * Phrased so it works on a keypad phone and by voice, because the phone
   * channel cannot rely on DTMF.
   */
  chooseMarket(options: readonly { market: string; district: string }[]): string {
    const shown = options.slice(0, 3);
    const names = distinctNames(shown);
    // A menu reading "Pune के लिए 1, Pune के लिए 2" cannot be answered.
    const spoken = shown.map((_option, index) => `${names[index] as string} के लिए ${index + 1} दबाइए`);
    return `कई मंडियाँ मिलीं। ${spoken.join(', ')}। या मंडी का नाम बोलिए।`;
  }

  /**
   * No price for this crop at this mandi, but a neighbour has one.
   */
  noDataHereOfferNearby(commodity: string, nearbyName: string): string {
    const crop = cropName(commodity, this.dictionary);
    return `इस मंडी में ${crop} का भाव नहीं मिला। ${nearbyName} में देखूँ?`;
  }

  /**
   * What this mandi does have, when the crop asked for is not among it.
   *
   * Read as a short spoken list rather than a menu: a caller cannot hold ten
   * crops in their head, so the first few are named and the rest are offered
   * on request. This turns the commonest dead end on a real call into an
   * answer.
   */
  cropsAvailableHere(market: string, crops: readonly string[]): string {
    // Crops the dictionary can say in Hindi come first. The rest are real and
    // askable, but reading "Corriander seed" aloud in a Hindi sentence sounds
    // like a glitch, so they fall to the end of the list rather than leading it.
    const speakable = crops.filter((c) => this.dictionary.hindiLabel(c) !== null);
    const rest = crops.filter((c) => this.dictionary.hindiLabel(c) === null);
    const ordered = [...speakable, ...rest];

    const named = ordered
      .slice(0, 4)
      .map((c) => cropName(c, this.dictionary))
      .join(', ');

    const more = ordered.length > 4 ? ' और भी कुछ फसलें हैं।' : '';
    return `${marketName({ market })} में अभी ${named} का भाव है।${more} किसका बताऊँ?`;
  }

  /**
   * Which mandis have this crop, with their prices.
   *
   * Answers "कौन कौन सी मंडी है आपके पास?" — asked four times on one real
   * call and refused every time. Prices are included because a caller
   * comparing mandis is deciding where to take their load, and hearing the
   * numbers in one breath is the whole value of asking.
   */
  marketsForCrop(
    commodity: string,
    found: readonly { name: string; modalPrice: number }[],
    where?: string,
  ): string {
    const crop = cropName(commodity, this.dictionary);
    const region = where === undefined || where === '' ? '' : `${where} में `;

    // The names arrive ready to say: the caller resolved each one against the
    // market index already, so a name read out here is one the caller can ask
    // about and reach the same mandi.
    const listed = found
      .slice(0, 3)
      .map((m) => `${m.name} में ${formatRupees(m.modalPrice)}`)
      .join(', ');

    return `${region}${crop} का भाव — ${listed} रुपये क्विंटल। किस मंडी के बारे में और बताऊँ?`;
  }

  /**
   * Heard something close to a crop and asks rather than guessing.
   *
   * The callers this line is for are outdoors, on bad lines, speaking
   * dialects the recogniser was not tuned on. "यह फसल नहीं मिली" ends the
   * call; naming the nearest crop as a question keeps it going, and costs one
   * short turn when the guess is wrong.
   */
  didYouMeanCrop(canonical: string): string {
    return `क्या आपका मतलब ${cropName(canonical, this.dictionary)} है?`;
  }

  /**
   * Heard something close to a mandi and asks rather than guessing.
   *
   * The counterpart to didYouMeanCrop, and the reason both exist: "लासलगाव"
   * without its nasal, "पुना" for Pune, "खेड़" for Khed. The matcher refuses
   * these on purpose, because answering a near miss as though it were certain
   * is how a price from the wrong district gets read out as fact. Asking is
   * the move that is both safe and useful.
   */
  didYouMeanMarket(options: readonly { market: string }[]): string {
    // Distinct names, or the question is unanswerable: the two nearest
    // matches for "पुना" are APMC Pune and Pune(Moshi), and without the
    // qualifier that reads "क्या आपका मतलब Pune है, या Pune?".
    const shown = options.slice(0, 2);
    const named = distinctNames(shown);

    if (named.length === 1) return `क्या आपका मतलब ${named[0] as string} मंडी है?`;
    return `क्या आपका मतलब ${named[0] as string} है, या ${named[1] as string}?`;
  }

  /**
   * The caller named a place we cannot find.
   *
   * Distinct from "no prices there": this one means the area was never
   * matched at all, and the difference matters because the previous
   * behaviour — quietly widening to the whole country — answered a question
   * about Thane with prices from Tamil Nadu.
   */
  regionNotFound(): string {
    return 'वह इलाका नहीं मिला। किसी राज्य या ज़िले का नाम बोलिए — जैसे महाराष्ट्र, या नासिक।';
  }

  /** The crop is real, but no mandi in the region asked about reports it. */
  noMarketsForCrop(commodity: string, where?: string): string {
    const crop = cropName(commodity, this.dictionary);
    const region = where === undefined || where === '' ? 'अभी' : `${where} में अभी`;
    return `${region} ${crop} का भाव किसी मंडी से नहीं आया है। किसी और फसल या इलाके का नाम बोलिए।`;
  }

  /** The mandi has nothing at all we can speak for. */
  nothingAtThisMarket(market: string): string {
    return `${marketName({ market })} का कोई भाव अभी नहीं मिला। किसी और मंडी का नाम बोलिए।`;
  }

  /** No price for this crop at this mandi, and nowhere nearby either. */
  noDataAtAll(commodity: string): string {
    return `इस मंडी में ${cropName(commodity, this.dictionary)} का भाव नहीं मिला। किसी और मंडी का नाम बोलिए।`;
  }

  /**
   * The main price answer.
   *
   * Says the date first, because that is the part the caller must hear to
   * judge the number that follows.
   */
  price(record: PriceRecord): string {
    const when = describeDate(record.arrivalDate, this.today);
    const crop = cropName(record.commodity, this.dictionary);
    const market = marketName(record);
    const perKg = Math.round(record.modalPrice / KG_PER_QUINTAL);

    return (
      `${when} ${market} में ${crop} का भाव ${formatRupees(record.modalPrice)} रुपये क्विंटल था, ` +
      `यानी लगभग ${formatRupees(perKg)} रुपये किलो। ` +
      `सबसे कम ${formatRupees(record.minPrice)}, सबसे ज़्यादा ${formatRupees(record.maxPrice)}। ` +
      `किसी और मंडी का भाव बताऊँ?`
    );
  }

  /**
   * A price older than a week.
   *
   * Announced as "no fresh price available" rather than as a price, because a
   * number that old presented normally would mislead even with its date
   * attached.
   */
  stalePrice(record: PriceRecord): string {
    const when = describeDate(record.arrivalDate, this.today);
    return (
      `इस मंडी का ताज़ा भाव उपलब्ध नहीं है, आख़िरी भाव ${when} का है — ` +
      `${formatRupees(record.modalPrice)} रुपये क्विंटल।`
    );
  }

  /**
   * A second mandi, compared against the one just quoted.
   *
   * Comparing is the main reason a farmer calls twice: the useful fact is the
   * gap, not the second number on its own.
   */
  comparison(record: PriceRecord, previous: PriceRecord): string {
    const market = marketName(record);
    const previousMarket = marketName(previous);
    const difference = Math.round(record.modalPrice - previous.modalPrice);
    const when = describeDate(record.arrivalDate, this.today);

    if (difference === 0) {
      return `${when} ${market} में भी ${formatRupees(record.modalPrice)} रुपये क्विंटल, ${previousMarket} के बराबर।`;
    }

    const direction = difference > 0 ? 'ज़्यादा' : 'कम';
    return (
      `${when} ${market} में ${formatRupees(record.modalPrice)} रुपये क्विंटल, ` +
      `${previousMarket} से ${formatRupees(Math.abs(difference))} रुपये ${direction}।`
    );
  }

  /** True when a record is too old to quote as a current price. */
  isStale(record: PriceRecord): boolean {
    const age = daysBetween(record.arrivalDate, this.today);
    return Number.isNaN(age) || age > STALE_AFTER_DAYS;
  }
}
