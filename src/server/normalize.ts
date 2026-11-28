/**
 * String hygiene for upstream values.
 *
 * Upstream market and commodity names are dirty in ways that matter: trailing
 * spaces (`'APMC Shrirampur '`), doubled spaces (`'APMC  Chimur'`), and an
 * `APMC` token that sometimes leads and sometimes trails. Two spellings of the
 * same mandi must collapse to one row in the store and one answer on the phone.
 *
 * Two different operations live here, and conflating them causes bugs:
 *   - `clean()`   keeps the name presentable for display and storage.
 *   - `matchKey()` throws away everything that is not identity, for comparison.
 */

/** Trims and collapses internal whitespace. Safe for display and storage. */
export function clean(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * A comparison key: lowercased, punctuation-stripped, whitespace-free.
 *
 * `'APMC Pune '` and `'apmc pune'` and `'Pune (APMC)'` all collapse to the same
 * key, so the store never holds the same mandi twice and a client-side match
 * against a tokenised upstream response cannot be defeated by spacing.
 */
export function matchKey(value: string): string {
  return (
    clean(value)
      // Unicode-normalise first. Devanagari nukta letters have two encodings
      // — precomposed ज़ (U+095B) and ज + combining nukta — and a real caller
      // produced the precomposed one while the dictionary held the other, so
      // onion, the single most asked-for crop, came back "not found" on a
      // live call. NFC settles both to the same sequence.
      .normalize('NFC')
      .toLowerCase()
    // Punctuation carries no identity here: 'Pune(Moshi)' vs 'Pune Moshi'.
    .replace(/[()[\].,/\\'"&-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    // `apmc` appears on roughly half of all market names and distinguishes
    // nothing — dropping it is what lets 'APMC Pune' match 'Pune'.
    .filter((token) => token !== '' && token !== 'apmc')
    .join(' ')
  );
}

/**
 * True when an upstream row's value is the one actually asked for.
 *
 * This is the guard against the API's tokenised OR matching: a request for
 * `APMC Pune` comes back carrying 153 unrelated markets that merely share the
 * `APMC` token, so every row is re-checked here before it can be served.
 * See docs/data-source.md.
 */
export function sameEntity(a: string, b: string): boolean {
  return matchKey(a) === matchKey(b);
}

/**
 * Parses upstream's `DD/MM/YYYY` arrival date into ISO `YYYY-MM-DD`.
 *
 * Returns null rather than throwing or guessing: a row whose date cannot be
 * read is a row we must not speak, because every spoken answer states the
 * market's own date and a wrong date is worse than no answer.
 */
export function parseArrivalDate(value: string): string | null {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(clean(value));
  if (!match) return null;

  const [, dd, mm, yyyy] = match;
  const day = Number(dd);
  const month = Number(mm);
  const year = Number(yyyy);

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  // Round-trip through UTC to reject impossible dates like 31/02: the Date
  // constructor rolls them over, so a mismatch means the input was invalid.
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  const iso = date.toISOString().slice(0, 10);
  return iso;
}

/** Formats an ISO date back to the `DD/MM/YYYY` upstream and callers use. */
export function toIndianDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-');
  return `${d}/${m}/${y}`;
}

/**
 * Plausibility bounds for a price in ₹ per quintal.
 *
 * The floor exists because the official feed publishes real rows with Potato at
 * `0.12` and Green Chilli at `0.01` — almost certainly per-kg or decimal errors
 * upstream. A farmer who acts on "potato is twelve paise a quintal" loses
 * money, so these are dropped rather than spoken.
 *
 * The cheapest genuine commodities (green fodder, cabbage in a glut) still
 * clear ₹100/quintal, so ₹50 is comfortably below anything real.
 */
export const MIN_PLAUSIBLE_PRICE = 50;

/**
 * The ceiling is deliberately generous rather than tight: cardamom and saffron
 * legitimately trade in the lakhs per quintal, and rejecting a real high-value
 * crop would be a worse failure than passing through an absurd outlier.
 */
export const MAX_PLAUSIBLE_PRICE = 1_000_000;

export interface PriceTriple {
  minPrice: number;
  maxPrice: number;
  modalPrice: number;
}

/**
 * Why a row was rejected, so the refresher can count causes instead of
 * reporting an opaque "skipped 12 rows".
 */
export type RejectReason =
  | 'non_finite'
  | 'below_floor'
  | 'above_ceiling'
  | 'inconsistent_range';

/**
 * Checks a row's prices are usable. Verified against 3,000 live rows, where
 * `min <= modal <= max` held universally — so a violation is a genuinely
 * corrupt row, not a quirk to tolerate.
 */
export function checkPrices(p: PriceTriple): RejectReason | null {
  const values = [p.minPrice, p.maxPrice, p.modalPrice];
  if (values.some((v) => !Number.isFinite(v))) return 'non_finite';
  if (values.some((v) => v < MIN_PLAUSIBLE_PRICE)) return 'below_floor';
  if (values.some((v) => v > MAX_PLAUSIBLE_PRICE)) return 'above_ceiling';
  if (!(p.minPrice <= p.modalPrice && p.modalPrice <= p.maxPrice)) {
    return 'inconsistent_range';
  }
  return null;
}
