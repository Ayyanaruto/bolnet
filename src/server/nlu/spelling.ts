/**
 * Deciding whether two romanisations are the same word said differently.
 *
 * Shared by mandi matching and crop matching, because both face the identical
 * problem: a caller on a bad line says something close to a real name, and the
 * service has to tell "same word, spelled differently" apart from "different
 * word that happens to look alike". Both directions are expensive — a refusal
 * sends a farmer away, a false match quotes them the price of something else.
 */


/**
 * Whether two romanisations are plausibly the same name spoken differently.
 *
 * Edit distance alone cannot decide this, which is worth recording because it
 * looks like it should. Measured against real pairs from the index:
 *
 *   indaur / indore     0.50  — the same city
 *   kota   / kotadvara  0.56  — two different places
 *   yevala / yeola      0.33  — the same town
 *   yevala / yaval      0.33  — two different towns
 *
 * The distributions overlap, so no threshold exists. What does separate them
 * is how Devanagari romanises: a transliteration variant keeps the word's
 * length and its opening vowel (इंदौर → indaur/indore), while a collision in
 * the consonant frame changes one or both (ठाणे → thane vs Theni → theni).
 */
export const MAX_LENGTH_DRIFT = 2;

/**
 * Collapses the romanisation choices that carry no meaning.
 *
 * Devanagari diphthongs have two Latin spellings each and both are in common
 * use: बौध is written `boudh` by the data and romanises to `bauddh` from
 * speech. Gemination is optional in the same way — one writer's `Lasalgaon`
 * is another's `Lassalgaon`. Neither difference ever distinguishes two
 * places, so both are normalised away before anything is compared.
 */
function canonicalSpelling(word: string): string {
  return word
    .replace(/au/g, 'o')
    .replace(/ou/g, 'o')
    .replace(/ai/g, 'e')
    .replace(/ee/g, 'i')
    .replace(/oo/g, 'u')
    // Doubled consonants, after the vowel pairs above are already handled.
    .replace(/([bcdfgjklmnpqrstvwxyz])\1+/g, '$1');
}

/** The first vowel, which a romanisation variant preserves. */
function firstVowel(word: string): string {
  return /[aeiou]/.exec(word)?.[0] ?? '';
}

export function spellingIsClose(rawA: string, rawB: string): boolean {
  if (rawA === '' || rawB === '') return false;
  if (rawA === rawB) return true;

  const a = canonicalSpelling(rawA);
  const b = canonicalSpelling(rawB);
  if (a === b) return true;
  // Three independent signals, all of which a transliteration variant keeps
  // and a coincidence usually breaks. Each is load-bearing: dropping the
  // consonant frame let "मध्य प्रदेश" reach Andhra Pradesh and "जलगाँव" reach
  // Jamnagar; dropping the first vowel let ठाणे reach Theni; dropping the
  // length let ठाणे reach Thanesar and कोटा reach Kotadwara.
  if (Math.abs(a.length - b.length) > MAX_LENGTH_DRIFT) return false;
  if (firstVowel(a) !== firstVowel(b)) return false;
  return consonantFrame(a) === consonantFrame(b);
}

/**
 * The consonant frame, with aspiration and spacing normalised away.
 *
 * Romanisations of the same Devanagari disagree about the `h` that marks an
 * aspirated consonant — नासिक is written both `nasik` and `nashik` — so the
 * `h` is dropped. Everything else about the frame must agree.
 */
function consonantFrame(latin: string): string {
  return latin.replace(/[aeiouh\s]/g, '');
}
/**
 * How near two romanisations are: 0 is identical, 1 is unrelated.
 *
 * `spellingIsClose` answers yes or no, which is what a confident match needs.
 * Ranking "did you mean?" candidates needs an ordering instead, so this scores
 * the canonicalised forms — a diphthong or a doubled consonant therefore costs
 * nothing, and only differences that could change the word are counted.
 */
export function spellingDistance(rawA: string, rawB: string): number {
  const a = canonicalSpelling(rawA);
  const b = canonicalSpelling(rawB);
  const longest = Math.max(a.length, b.length);
  if (longest === 0) return 1;

  const canonical = editDistance(a, b) / longest;

  // The normalisation that makes this work also creates ties: collapsing the
  // doubled n puts "पुना" exactly as close to Panna as to Pune, and a caller
  // saying पुना means Pune. The unnormalised distance breaks the tie, scaled
  // small enough that it only ever orders candidates the canonical score has
  // already called equal.
  const rawLongest = Math.max(rawA.length, rawB.length);
  const raw = rawLongest === 0 ? 0 : editDistance(rawA, rawB) / rawLongest;

  return canonical + raw / 1000;
}

/** Levenshtein distance, two rows rather than a full matrix. */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(
        (prev[j] as number) + 1,
        (row[j - 1] as number) + 1,
        (prev[j - 1] as number) + cost,
      );
    }
    prev = row;
  }
  return prev[b.length] as number;
}
