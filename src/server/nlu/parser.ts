/**
 * The rule-based parser.
 *
 * This is the no-key path, and it must be good enough to carry the whole
 * product on its own — the OpenAI parser in Phase 6 is an upgrade, never a
 * requirement. So this aims to be unglamorous and predictable rather than
 * clever: find the crop in the dictionary, treat what is left as the mandi,
 * and say "I didn't understand" rather than inventing a reading.
 *
 * It accepts Hindi, Marathi and Hinglish, in Devanagari or Latin, because a
 * caller in Nashik may say "कांदा", "pyaz" or "onion" in the same sentence as
 * an English mandi name.
 */

import type { Intent, Understanding } from '../../shared/types.js';
import type { CommodityDictionary } from './commodities.js';
import { clean } from '../normalize.js';
import { matchForms, skeleton, toLatin } from './transliterate.js';

/**
 * Words that carry no content for us: question scaffolding, postpositions,
 * and the word "mandi" itself. Removing them leaves the mandi name behind.
 *
 * Every entry is passed through the transliterator before use, so the list is
 * matched in exactly the form the parser will see. Hand-writing romanisations
 * silently failed: "बताइए" transliterates to "bataie", the list said
 * "bataiye", and the word survived into the mandi name — turning
 * "पुणे में टमाटर का भाव बताइए" into a search for the market "पुणे बताइए",
 * which does not exist. Entries may be written in either script.
 */
const STOPWORD_SOURCES = [
  // Devanagari, as a caller actually speaks and a recogniser actually writes.
  'क्या',
  'है',
  'हैं',
  'था',
  'बताइए',
  'बताओ',
  'बतायें',
  'बोलिए',
  'बोलो',
  'कितना',
  'कितने',
  'चाहिए',
  'जानना',
  'देखिए',
  'मुझे',
  'मंडी',
  'में',
  'का',
  'की',
  'के',
  'से',
  'भाव',
  'दाम',
  'रेट',
  'कीमत',
  'रुपये',
  'रुपए',
  'क्विंटल',
  'किलो',
  'आज',
  'अभी',
  'ज़रा',
  'सांगा', // Marathi "tell"
  'काय', // Marathi "what"
  'आहे', // Marathi "is"
  'किती', // Marathi "how much"
  'मध्ये', // Marathi "in"
  // Demonstratives and the "वाला" qualifier, which attach themselves to a
  // place name in ordinary speech: "वो नाशिक वाली मंडी". The LLM strips these
  // most of the time but not always — measured at three runs in four on the
  // same sentence — so the cleanup has to be deterministic rather than
  // trusted to the model.
  'वाला',
  'वाली',
  'वाले',
  'वो',
  'ये',
  'यह',
  'उस',
  'इस',
  'अरे',
  'कोई',
  'जरा',
  // Place demonstratives. "वहाँ और क्या है?" means the mandi already under
  // discussion, and reading "वहाँ" as a market name sent a caller a menu of
  // three unrelated mandis in three states.
  'वहाँ',
  'वहां',
  'यहाँ',
  'यहां',
  'उधर',
  'इधर',
  // Spelled-out amounts, which recognisers write as words.
  'एक',
  'दो',
  'तीन',
  'चार',
  'पाँच',
  'पांच',
  'छह',
  'सात',
  'आठ',
  'नौ',
  'दस',
  'बीस',
  'सौ',
  'हज़ार',
  'हजार',
  'लाख',
];

/** The same words as romanised spellings a recogniser might emit directly. */
const STOPWORD_SOURCES_LATIN = [
  // question and verb scaffolding
  'kya',
  'kiya',
  'hai',
  'he',
  'h',
  'tha',
  'batao',
  'bataiye',
  'bataye',
  'bolo',
  'boliye',
  'bol',
  'kitna',
  'kitne',
  'kitni',
  'chahiye',
  'chahie',
  'janana',
  'janna',
  'dekho',
  'dekhiye',
  'please',
  'pls',
  'yar',
  'ji',
  'to',
  'aur',
  'ani', // Marathi "and"
  'mala', // Marathi "to me"
  'sang', // Marathi "tell"
  'sanga',
  'kay', // Marathi "what"
  'ahe', // Marathi "is"
  'kiti', // Marathi "how much"
  // the thing being asked about
  'bhav',
  'bhaav',
  'bhau',
  'rate',
  'price',
  'daam',
  'dam',
  'kimat',
  'kimmat',
  'rupye',
  'rupaye',
  'rupaya',
  'rupe',
  'rupees',
  'quintal',
  'kintal',
  // क्विंटल transliterates to "kvintal", not "quintal" — the English spelling
  // alone never matched anything a caller actually said.
  'kvintal',
  'kwintal',
  'kilo',
  'kg',
  // Speech recognition writes amounts as words ("दो हज़ार आठ सौ"), and those
  // words would otherwise be read as part of the mandi's name. Verified
  // against real Sarvam transcripts.
  'ek',
  'do',
  'tin',
  'char',
  'panch',
  'chah',
  'chhah',
  'sat',
  'ath',
  'nau',
  'das',
  'bis',
  'sau',
  'hajar',
  'hajaar',
  'hazar',
  'lakh',
  // place scaffolding
  'mandi',
  'mande',
  'market',
  'bajar',
  'bajaar',
  'apmc',
  'me',
  'mein',
  'men',
  'ka',
  'ki',
  'ke',
  'se',
  'par',
  'madhye', // Marathi "in"
  'cha', // Marathi possessive
  'chi',
  'che',
  'today',
  'aaj',
  'aj',
  'kal',
  'abhi',
  'ab',
  // Greetings. Stripped here so "नमस्ते" leaves nothing behind and is read as
  // a greeting, while "नमस्ते, लासलगाँव में प्याज़" still reads as a query.
  'namaste',
  'namaskar',
  'hello',
  'hi',
  'hay',
  'salam',
  // Yes and no, for the same reason: a bare "हाँ" is caught as an answer
  // before this point, so anything reaching here is politeness attached to a
  // real question ("हाँ, लासलगाँव में प्याज़ का भाव") and must not be mistaken
  // for part of the mandi's name.
  'han',
  'ha',
  'hanji',
  'nahin',
  'nahi',
  'na',
  'nako',
  'yes',
  'no',
  'ok',
  'okay',
  'thik',
  'bilkul',
  // Latin spellings of the same demonstratives and qualifiers.
  'vala',
  'vali',
  'vale',
  'wala',
  'wali',
  'wale',
  'vo',
  'ye',
  'yah',
  'us',
  'is',
  'are',
  'koi',
  'jara',
  'vaha',
  'vahan',
  'waha',
  'wahan',
  'yaha',
  'yahan',
  'udhar',
  'idhar',
];

/**
 * The matching set: every source word in the exact form the parser sees.
 */
const STOPWORDS = new Set(
  [...STOPWORD_SOURCES, ...STOPWORD_SOURCES_LATIN]
    .map((word) => matchForms(word).latin)
    .filter((word) => word !== ''),
);

/** Phrases that mean "say that again". */
const REPEAT_PATTERNS = [
  /phir\s*se/,
  /dobara/,
  /dubara/,
  /punha/, // Marathi
  /repeat/,
  /again/,
  /samajh\s*nahi\s*aya/,
];

/** Phrases that mean "I'm done". */
const BYE_PATTERNS = [
  /\bbas\b/,
  /\bbye\b/,
  /dhanyavad/,
  /dhanyawad/,
  /shukriya/,
  /thank/,
  /alvida/,
  /band\s*kar/,
  /nahi\s*chahiye/,
];

/** Phrases asking what this service can do. */
const HELP_PATTERNS = [
  /\bmadad\b/,
  /\bmadat\b/,
  /\bhelp\b/,
  /kaise\s*kam/,
  // Loose on the verb stem: transliteration yields "sakate", not "sakt".
  /kya\s*kar\s*sak/,
];

/**
 * "What does this mandi have?" — asked twice on a single real call and
 * refused both times, which is what made that call feel like a form.
 *
 * Deliberately broad: a caller asks this a dozen ways, and the cost of a
 * false positive is low because the answer is a short list of real crops.
 */
const LIST_CROPS_PATTERNS = [
  /kaun\s*kaun/,
  /kaun\s*si\s*(phasal|fasal|sabji|sabzi)/,
  /kya\s*kya/,
  /kis\s*(sabji|sabzi|phasal|fasal)/,
  /konti/, // Marathi "which"
  /\b(list|suchi)\b/,
  /(sab|sari|sabhi)\s*(phasal|fasal|sabji|sabzi)/,
  /(phasal|fasal|sabji|sabzi)(en|e)?\s*(bata|batai|hai|he|available|upalabdh)/,
  /kya\s*(milta|milega|available|upalabdh)/,
  /is\s*mandi\s*me\s*kya/,
  /(mandi|market)\s*me\s*kya/,
];

/** Greetings, which get the opening line rather than a shrug. */
const GREETING_PATTERNS = [/namaste/, /namaskar/, /\bhello\b/, /\bhi\b/, /\bhay\b/, /salam/];

/**
 * Yes and no, for accepting an offer like "shall I check the next mandi?".
 *
 * Anchored to the whole utterance on purpose: "हाँ" alone is an answer, while
 * "हाँ, पिंपलगाँव का" is a market query that merely starts politely.
 */
const AFFIRM_PATTERNS = [
  /^ha$/,
  /^han$/,
  /^hanji$/,
  /^ji$/,
  /^ji han$/,
  /^thik$/,
  /^thik hai$/,
  /^bilkul$/,
  /^jarur$/,
  /^hoy$/, // Marathi
  /^(yes|yeah|ok|okay|sure)$/,
];

const DENY_PATTERNS = [
  /^nahin?$/,
  /^na$/,
  /^nako$/, // Marathi
  /^rahane do$/,
  /^(no|nope)$/,
];

/**
 * Spoken ordinals, keyed by consonant skeleton.
 *
 * Keyed this way because the transliterator writes the inherent vowel, so
 * "पहला" arrives as "pahala" rather than "pahla" — and listing every vowel
 * variant of every ordinal by hand is exactly the kind of list that is always
 * missing the one a caller just said. The skeleton covers them all.
 */
const ORDINAL_SKELETONS: Record<string, number> = {
  phl: 1, // pahla, pahala, pehla, pehali, pahila
  dsr: 2, // dusra, dusara, dusri
  tsr: 3, // tisra, tisara, tisri
};

/** Spoken ordinals for picking from the disambiguation menu. */
const ORDINALS: Record<string, number> = {
  pahla: 1,
  pahli: 1,
  pehla: 1,
  pehli: 1,
  pahila: 1, // Marathi
  ek: 1,
  first: 1,
  one: 1,
  dusra: 2,
  dusri: 2,
  dusara: 2,
  do: 2,
  second: 2,
  two: 2,
  tisra: 3,
  tisri: 3,
  tisara: 3,
  tin: 3,
  teen: 3,
  third: 3,
  three: 3,
};

/**
 * Words that signal the caller is switching mandi while keeping the crop —
 * "और पिंपलगाँव का?". Used only to raise confidence; the absence of a crop is
 * what actually identifies a follow-up.
 */
const FOLLOWUP_HINTS = [/^aur\b/, /^ani\b/, /^and\b/, /\bwaha\b/, /\bvaha\b/];

/**
 * Removes the scaffolding words from a phrase, leaving the name behind.
 *
 * Exported because the LLM path needs exactly this: a model told to omit
 * "mandi" still returns "लासल गांव मंडी", and the market index would not match
 * it. Running both paths through one implementation means the two cannot
 * drift.
 *
 * Returns undefined when nothing is left.
 */
export function stripScaffolding(phrase: string): string | undefined {
  const kept: string[] = [];
  for (const word of clean(phrase).split(/\s+/)) {
    const trimmed = clean(word);
    if (trimmed === '') continue;

    const asLatin = matchForms(trimmed).latin;
    if (asLatin === '' || STOPWORDS.has(asLatin)) continue;
    if (/^\d+$/.test(asLatin)) continue;

    kept.push(trimmed);
  }
  return kept.length === 0 ? undefined : kept.join(' ');
}

/**
 * What the engine needs from a parser, whichever one is configured.
 *
 * `parse` may be synchronous (the rules) or asynchronous (the LLM-backed
 * hybrid), so the engine awaits it either way.
 */
export interface ConversationParser {
  parse(text: string, context?: ParserContext): Understanding | Promise<Understanding>;
  namedKnownCommodity(text: string): boolean;
}

export interface ParserContext {
  /** Whether a disambiguation menu is currently open, so digits mean a choice. */
  awaitingChoice?: boolean;
  /** The crop already under discussion, which makes a bare mandi a follow-up. */
  lastCommodity?: string | undefined;
}

export class RuleParser {
  constructor(private readonly dictionary: CommodityDictionary) {}

  /**
   * Reads one utterance.
   *
   * Never throws and never guesses a crop it cannot find in the dictionary:
   * an unknown crop produces an honest "not recognised" line, which is far
   * better than a price for something the caller did not ask about.
   */
  parse(text: string, context: ParserContext = {}): Understanding {
    const original = clean(text);
    if (original === '') {
      return { intent: 'unknown', confidence: 0 };
    }

    // One Latin form drives every rule below, so each pattern is written once
    // rather than once per script.
    const latin = matchForms(original).latin;

    // --- a menu choice, when one is open ---
    const choice = this.readChoice(original, latin);
    if (choice !== null && context.awaitingChoice === true) {
      return { intent: 'menu_choice', choice, confidence: 0.95 };
    }

    // --- conversational intents, checked before price parsing ---
    // Each of these contains no crop, so a parser that reached price handling
    // first would answer "which crop?" to a plain "yes".
    if (matchesAny(latin, AFFIRM_PATTERNS)) return { intent: 'affirm', confidence: 0.9 };
    if (matchesAny(latin, DENY_PATTERNS)) return { intent: 'deny', confidence: 0.9 };
    // "फिर से बोलिए" contains no crop and must not be read as a price query.
    // Before repeat/help: "कौन कौन सी फसल बता सकते हैं" carries "बता", which
    // other patterns would otherwise claim.
    if (matchesAny(latin, LIST_CROPS_PATTERNS)) {
      return { intent: 'list_crops', confidence: 0.85 };
    }
    if (matchesAny(latin, REPEAT_PATTERNS)) return { intent: 'repeat', confidence: 0.9 };
    if (matchesAny(latin, HELP_PATTERNS)) return { intent: 'help', confidence: 0.9 };
    if (matchesAny(latin, BYE_PATTERNS)) return { intent: 'bye', confidence: 0.9 };

    const commodity = this.findCommodity(original, latin);
    const marketWords = this.findMarketWords(original, commodity);

    // A greeting on its own opens the conversation. A greeting that also names
    // a crop is a price query that happens to be polite.
    if (commodity === null && marketWords === null && matchesAny(latin, GREETING_PATTERNS)) {
      return { intent: 'greeting', confidence: 0.9 };
    }

    if (commodity === null && marketWords === null) {
      return { intent: 'unknown', confidence: 0 };
    }

    // --- a bare mandi, with a crop already under discussion ---
    // "पिंपलगाँव का?" after asking about onion means onion at Pimpalgaon.
    if (commodity === null && marketWords !== null && context.lastCommodity !== undefined) {
      return {
        intent: 'followup_market',
        market: marketWords,
        confidence: matchesAny(latin, FOLLOWUP_HINTS) ? 0.9 : 0.75,
      };
    }

    const intent: Intent = 'price_query';
    return {
      intent,
      ...(commodity === null ? {} : { commodity }),
      ...(marketWords === null ? {} : { market: marketWords }),
      // Both parts present is a complete question; one part leaves a follow-up
      // question to ask, which is still a useful reading.
      confidence: commodity !== null && marketWords !== null ? 0.9 : 0.6,
    };
  }

  /**
   * Whether this utterance named a crop the dictionary knows.
   *
   * The engine needs this to describe a failure accurately: if no crop was
   * recognised here, unmatched words might be an unknown crop rather than an
   * unknown mandi, and saying "that mandi was not found" would be a guess.
   */
  namedKnownCommodity(text: string): boolean {
    const original = clean(text);
    if (original === '') return false;
    return this.findCommodity(original, matchForms(original).latin) !== null;
  }

  /** A keypad digit or a spoken ordinal, 1 to 3. */
  private readChoice(original: string, latin: string): number | null {
    // A bare digit, in either script — toLatin maps Devanagari digits.
    const digits = toLatin(original).trim();
    if (/^[1-9]$/.test(digits)) return Number(digits);

    const words = latin.split(' ');
    // Only treat a lone ordinal as a choice; "दो किलो" is not menu option 2.
    if (words.length === 1) {
      const word = words[0] as string;
      const ordinal = ORDINALS[word] ?? ORDINAL_SKELETONS[skeleton(word)];
      if (ordinal !== undefined) return ordinal;
    }

    // An ordinal inside a longer phrase ("दूसरा वाला"), matched on skeleton so
    // vowel variation does not matter.
    for (const word of words) {
      const bones = skeleton(word);
      const ordinal = ORDINAL_SKELETONS[bones];
      if (ordinal !== undefined) return ordinal;
    }

    return null;
  }

  /**
   * Finds the crop by scanning word windows against the dictionary.
   *
   * Longer phrases are tried first so "हरी मिर्च" resolves to Green Chilli
   * rather than matching "मिर्च" alone and landing on dry chillies.
   */
  private findCommodity(original: string, latin: string): string | null {
    for (const source of [original, latin]) {
      const words = source.split(/\s+/).filter((w) => w !== '');

      for (let size = Math.min(3, words.length); size >= 1; size -= 1) {
        for (let start = 0; start + size <= words.length; start += 1) {
          const phrase = words.slice(start, start + size).join(' ');
          const found = this.dictionary.canonicalName(phrase);
          if (found !== null) return found;
        }
      }
    }
    return null;
  }

  /**
   * Whatever is left once the crop and the scaffolding are removed.
   *
   * Returned as raw words rather than a resolved market, because resolving is
   * the index's job and it needs the caller's own spelling to work with.
   */
  private findMarketWords(original: string, commodity: string | null): string | null {
    const commodityTerms = new Set<string>();
    if (commodity !== null) {
      const entry = this.dictionary.lookup(commodity);
      if (entry !== null) {
        for (const term of [entry.canonical, entry.hi, ...entry.synonyms]) {
          // Index by transliterated word so either script is removed.
          for (const word of matchForms(term).latin.split(' ')) {
            if (word !== '') commodityTerms.add(word);
          }
        }
      }
    }

    const kept: string[] = [];
    for (const word of original.split(/\s+/)) {
      const trimmed = clean(word);
      if (trimmed === '') continue;

      const asLatin = matchForms(trimmed).latin;
      if (asLatin === '') continue;
      if (STOPWORDS.has(asLatin)) continue;
      if (commodityTerms.has(asLatin)) continue;
      // A bare number is a quantity or a menu choice, never a mandi.
      if (/^\d+$/.test(asLatin)) continue;

      kept.push(trimmed);
    }

    return kept.length === 0 ? null : kept.join(' ');
  }
}

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((p) => p.test(text));
}
