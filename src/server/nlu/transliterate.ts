/**
 * Devanagari → Latin transliteration, for matching speech against market names.
 *
 * This exists because of a mismatch at the heart of the product: callers say
 * "लासलगाँव", and data.gov.in stores "Lasalgaon". Neither side can be changed,
 * so one has to be converted to the other's alphabet before any comparison.
 *
 * This is deliberately *not* scholarly transliteration. ITRANS or IAST would
 * give "lAsalagA~va", which is further from "Lasalgaon" than a loose rendering.
 * The goal is a string a fuzzy matcher can line up with an English spelling
 * chosen by a government clerk, so the rules optimise for that and nothing else.
 *
 * Two keys come out of here, and the index matches on both:
 *   - `latin`    — a readable loose romanisation ("lasalaganv")
 *   - `skeleton` — consonants only ("lslgnv"), which survives the vowel
 *                  disagreements that dominate Indian place-name spellings
 *                  (Lasalgaon/Lasalgaav, Yeola/Yevla, Nashik/Nasik).
 */

/** Independent vowels. */
const VOWELS: Record<string, string> = {
  अ: 'a',
  आ: 'a',
  इ: 'i',
  ई: 'i',
  उ: 'u',
  ऊ: 'u',
  ऋ: 'ri',
  ए: 'e',
  ऐ: 'ai',
  ओ: 'o',
  औ: 'au',
};

/** Dependent vowel signs (matras). An empty string means the inherent 'a'. */
const MATRAS: Record<string, string> = {
  'ा': 'a', // ा
  'ि': 'i', // ि
  'ी': 'i', // ी
  'ु': 'u', // ु
  'ू': 'u', // ू
  'ृ': 'ri', // ृ
  'े': 'e', // े
  'ै': 'ai', // ै
  'ो': 'o', // ो
  'ौ': 'au', // ौ
};

/** Consonants, without the inherent vowel — that is added by the walker. */
const CONSONANTS: Record<string, string> = {
  क: 'k',
  ख: 'kh',
  ग: 'g',
  घ: 'gh',
  ङ: 'n',
  च: 'ch',
  छ: 'chh',
  ज: 'j',
  झ: 'jh',
  ञ: 'n',
  ट: 't',
  ठ: 'th',
  ड: 'd',
  ढ: 'dh',
  ण: 'n',
  त: 't',
  थ: 'th',
  द: 'd',
  ध: 'dh',
  न: 'n',
  प: 'p',
  फ: 'ph',
  ब: 'b',
  भ: 'bh',
  म: 'm',
  य: 'y',
  र: 'r',
  ल: 'l',
  ळ: 'l', // Marathi retroflex L, common in Maharashtra place names
  व: 'v',
  श: 'sh',
  ष: 'sh',
  स: 's',
  ह: 'h',
};

/**
 * Consonants modified by a following nukta.
 *
 * Keyed by the *base* consonant rather than the precomposed character on
 * purpose: U+0958–U+095F are Unicode composition exclusions, so `NFC` pulls
 * ज़ apart into ज + ़ instead of joining it. Precomposed table entries would
 * therefore never be reached, and प्याज़ would transliterate to "pyaj".
 */
const NUKTA_VARIANTS: Record<string, string> = {
  क: 'k', // क़ qa
  ख: 'kh', // ख़ kha
  ग: 'g', // ग़ gha
  ज: 'z', // ज़ za — the one that matters for प्याज़
  ड: 'd', // ड़ ṛa
  ढ: 'dh', // ढ़ ṛha
  फ: 'f', // फ़ fa
  य: 'y', // य़ ya
};

const VIRAMA = '्'; // ् — suppresses the inherent vowel
const ANUSVARA = 'ं'; // ं
const CHANDRABINDU = 'ँ'; // ँ
const NUKTA = '़'; // ़
const AVAGRAHA = 'ऽ'; // ऽ

/** Devanagari digits, which some recognisers return instead of ASCII. */
const DIGITS: Record<string, string> = {
  '०': '0',
  '१': '1',
  '२': '2',
  '३': '3',
  '४': '4',
  '५': '5',
  '६': '6',
  '७': '7',
  '८': '8',
  '९': '9',
};

export function isDevanagari(text: string): boolean {
  return /[ऀ-ॿ]/.test(text);
}

/**
 * Transliterates Devanagari to a loose Latin form. Latin input passes through
 * unchanged, so mixed-script utterances ("Lasalgaon में प्याज़") work.
 */
export function toLatin(input: string): string {
  // Compose first. Speech recognition emits nukta characters both precomposed
  // (ज़ U+095B) and decomposed (ज + ़), and only the composed form is in the
  // consonant table — without this, प्याज़ transliterates to "pyaj" and never
  // matches "pyaz".
  const text = input.normalize('NFC');
  let out = '';

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;

    // Skip a nukta that was not part of a precomposed character above.
    if (ch === NUKTA || ch === AVAGRAHA) continue;

    if (DIGITS[ch] !== undefined) {
      out += DIGITS[ch];
      continue;
    }

    if (ch === ANUSVARA || ch === CHANDRABINDU) {
      const next = text[i + 1];

      // The -गाँव ending, which a large share of Maharashtra mandi names use.
      // English spells it "gaon", so the nasal plus व collapses to "on" —
      // otherwise लासलगाँव becomes "lasalaganv" and never lines up with
      // "Lasalgaon", which is the exact mandi the demo script asks for.
      if (next === 'व') {
        const after = text[i + 2];
        const atWordEnd = after === undefined || /[\s।॥.,()/-]/.test(after);
        if (atWordEnd) {
          out += 'on';
          i += 1;
          continue;
        }
      }

      // Otherwise the nasal assimilates to the place of articulation of what
      // follows: 'm' before labials (पिंपरी → "pimpari" → Pimpri), 'n'
      // elsewhere (संगली → "sangali" → Sangli).
      out += next !== undefined && /[पफबभम]/.test(next) ? 'm' : 'n';
      continue;
    }

    const vowel = VOWELS[ch];
    if (vowel !== undefined) {
      out += vowel;
      continue;
    }

    const consonant = CONSONANTS[ch];
    if (consonant !== undefined) {
      // A nukta immediately after the consonant changes its sound, so consume
      // it before anything else decides what to emit.
      let sound = consonant;
      if (text[i + 1] === NUKTA) {
        sound = NUKTA_VARIANTS[ch] ?? consonant;
        i += 1;
      }
      out += sound;

      // Decide whether the inherent 'a' is pronounced. Look at what follows.
      const next = text[i + 1];

      if (next === VIRAMA) {
        // Explicitly suppressed; also consume the virama.
        i += 1;
        continue;
      }
      if (next !== undefined && MATRAS[next] !== undefined) {
        out += MATRAS[next];
        i += 1;
        continue;
      }

      // No matra: the inherent vowel applies, except at the end of a word,
      // where Hindi drops it (गाँव is "gaon", never "gaava"). Getting this
      // wrong is what makes a transliteration unmatchable.
      const isWordEnd = next === undefined || /[\s।॥.,()/-]/.test(next);
      if (!isWordEnd) out += 'a';
      continue;
    }

    // Anything else — Latin letters, spaces, punctuation — passes through.
    out += ch;
  }

  return out;
}

/**
 * A comparison form that survives spelling disagreement.
 *
 * Long and short vowels are collapsed because English renderings of Indian
 * place names pick between them arbitrarily, and 'v'/'w' are unified for the
 * same reason (Yeola/Yewla, Vani/Wani).
 */
export function normalizeLatin(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    // 'apmc' prefixes roughly half the market names and distinguishes nothing.
    .filter((token) => token !== '' && token !== 'apmc')
    .join(' ')
    .replace(/aa+/g, 'a')
    .replace(/ii+|ee+/g, 'i')
    .replace(/uu+|oo+/g, 'u')
    .replace(/w/g, 'v')
    // Hindi and Marathi speakers alternate ज/ज़ freely, and romanisations
    // follow suit (pyaz/pyaj, bazar/bajar), so the distinction cannot be
    // relied on for matching.
    .replace(/z/g, 'j');
}

/**
 * Consonant skeleton: the part of a name that spelling variation leaves alone.
 *
 * "lasalagaon" and "lasalgaon" disagree on vowels but share l-s-l-g-n, which
 * is enough to identify the right mandi.
 *
 * A 'v' or 'w' between vowels is dropped as well, because English renderings
 * of Indian place names treat it as optional: येवला appears as both "Yeola"
 * and "Yevla", and the nearby mandi "Yawal" is a third spelling of the same
 * consonant frame. Collapsing them deliberately makes such names *collide*,
 * which turns an unanswerable guess between two districts into a short menu
 * the caller can settle.
 */
export function skeleton(text: string): string {
  return normalizeLatin(text)
    .replace(/([aeiou])[vw]([aeiou])/g, '$1$2')
    .replace(/[aeiou\s]/g, '');
}

/** Both matching forms for a piece of text, whatever script it arrived in. */
export function matchForms(text: string): { latin: string; skeleton: string } {
  const latin = normalizeLatin(toLatin(text));
  return { latin, skeleton: skeleton(latin) };
}
