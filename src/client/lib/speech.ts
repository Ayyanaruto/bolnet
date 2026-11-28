/**
 * Browser speech, wrapped.
 *
 * This is the no-key voice path, and the hackathon requires it to work with no
 * secrets at all — so it uses the browser's own `SpeechRecognition` and
 * `speechSynthesis` rather than any service.
 *
 * The Web Speech API is unevenly implemented and quietly stateful, and three
 * of its quirks would each break the flow if ignored:
 *
 *  1. **Recognition must stop before synthesis starts.** Otherwise the device
 *     hears its own voice and transcribes the answer back as a new question.
 *  2. **`getVoices()` is often empty on first call**, populating asynchronously
 *     behind a `voiceschanged` event. Picking a voice eagerly gets you the
 *     wrong language on a cold page load.
 *  3. **Errors are routine, not exceptional** — `no-speech` fires whenever
 *     someone pauses, and `not-allowed` is a permission decision, not a fault.
 *     Each needs its own handling or the mic button sticks on "listening".
 *
 * Types are declared here because `SpeechRecognition` is still vendor-prefixed
 * and absent from the standard DOM typings.
 */

interface SpeechRecognitionAlternative {
  transcript: string;
  confidence: number;
}

interface SpeechRecognitionResult {
  readonly length: number;
  readonly isFinal: boolean;
  item(index: number): SpeechRecognitionAlternative;
  [index: number]: SpeechRecognitionAlternative;
}

interface SpeechRecognitionResultList {
  readonly length: number;
  item(index: number): SpeechRecognitionResult;
  [index: number]: SpeechRecognitionResult;
}

interface SpeechRecognitionEventLike extends Event {
  readonly resultIndex: number;
  readonly results: SpeechRecognitionResultList;
}

interface SpeechRecognitionErrorEventLike extends Event {
  readonly error: string;
  readonly message?: string;
}

interface SpeechRecognitionLike extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

interface SpeechWindow {
  SpeechRecognition?: SpeechRecognitionConstructor;
  webkitSpeechRecognition?: SpeechRecognitionConstructor;
}

function recognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as SpeechWindow;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function isRecognitionSupported(): boolean {
  return recognitionConstructor() !== null;
}

export function isSynthesisSupported(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

/** Why listening stopped, so the UI can say something useful. */
export type ListenFailure =
  | 'not-supported'
  | 'permission-denied'
  | 'no-speech'
  | 'no-mic'
  | 'network'
  | 'aborted'
  | 'unknown';

export interface ListenHandlers {
  /** Fired repeatedly with the best guess so far, for live captions. */
  onInterim?: (text: string) => void;
  /** Fired once with the settled transcript. */
  onFinal: (text: string) => void;
  onError?: (failure: ListenFailure) => void;
  /** Fired when recognition ends for any reason, success included. */
  onEnd?: () => void;
}

/**
 * One round of listening.
 *
 * `continuous` is deliberately off: a caller asks one question at a time, and
 * continuous mode on a phone keeps the mic hot and drains the battery.
 */
export class SpeechListener {
  private recognition: SpeechRecognitionLike | null = null;
  private stopped = false;

  get isListening(): boolean {
    return this.recognition !== null;
  }

  start(handlers: ListenHandlers): boolean {
    const Constructor = recognitionConstructor();
    if (Constructor === null) {
      handlers.onError?.('not-supported');
      return false;
    }

    this.stop();
    this.stopped = false;

    const recognition = new Constructor();
    recognition.lang = 'hi-IN';
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    let finalText = '';

    recognition.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        if (result === undefined) continue;
        const alternative = result[0];
        if (alternative === undefined) continue;

        if (result.isFinal) finalText += alternative.transcript;
        else interim += alternative.transcript;
      }

      // Interim text is what makes the caption feel live; it is replaced, not
      // appended, because the engine revises its guess as someone speaks.
      if (interim !== '') handlers.onInterim?.(interim);
      if (finalText !== '') handlers.onInterim?.(finalText);
    };

    recognition.onerror = (event) => {
      handlers.onError?.(mapError(event.error));
    };

    recognition.onend = () => {
      this.recognition = null;
      const settled = finalText.trim();
      // A pause produces an end with no transcript. Reporting that as a failed
      // turn would make the app feel broken when nothing went wrong.
      if (settled !== '' && !this.stopped) handlers.onFinal(settled);
      handlers.onEnd?.();
    };

    try {
      recognition.start();
      this.recognition = recognition;
      return true;
    } catch {
      // Thrown when start() is called while already running.
      handlers.onError?.('unknown');
      return false;
    }
  }

  /** Stops listening without delivering a transcript. */
  stop(): void {
    if (this.recognition === null) return;
    this.stopped = true;
    try {
      this.recognition.abort();
    } catch {
      // Already stopped.
    }
    this.recognition = null;
  }
}

function mapError(error: string): ListenFailure {
  switch (error) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'permission-denied';
    case 'no-speech':
      return 'no-speech';
    case 'audio-capture':
      return 'no-mic';
    case 'network':
      return 'network';
    case 'aborted':
      return 'aborted';
    default:
      return 'unknown';
  }
}

/**
 * Resolves once the voice list is populated.
 *
 * Chrome returns an empty array on the first call and fills it asynchronously,
 * so reading it eagerly on page load yields no Hindi voice even when one
 * exists.
 */
export function loadVoices(timeoutMs = 2_000): Promise<SpeechSynthesisVoice[]> {
  if (!isSynthesisSupported()) return Promise.resolve([]);

  const existing = window.speechSynthesis.getVoices();
  if (existing.length > 0) return Promise.resolve(existing);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      window.speechSynthesis.removeEventListener('voiceschanged', finish);
      resolve(window.speechSynthesis.getVoices());
    };

    window.speechSynthesis.addEventListener('voiceschanged', finish);
    // Some browsers never fire the event; do not hang the UI waiting for it.
    setTimeout(finish, timeoutMs);
  });
}

/**
 * Picks the best available voice for Hindi.
 *
 * Falls back to the default voice rather than refusing to speak: an answer
 * read in the wrong accent is still an answer, and the caption carries the
 * exact text either way.
 */
export function pickHindiVoice(voices: readonly SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  const hindi = voices.filter((v) => v.lang.toLowerCase().startsWith('hi'));
  if (hindi.length === 0) return null;
  // Prefer hi-IN specifically, then any Hindi, preferring a local voice since
  // a network voice can stall mid-sentence on a weak connection.
  return (
    hindi.find((v) => v.lang.toLowerCase() === 'hi-in' && v.localService) ??
    hindi.find((v) => v.lang.toLowerCase() === 'hi-in') ??
    hindi.find((v) => v.localService) ??
    hindi[0] ??
    null
  );
}

export interface SpeakOptions {
  voice?: SpeechSynthesisVoice | null;
  /** Slightly slower than default: these are numbers people act on. */
  rate?: number;
  onStart?: () => void;
  onEnd?: () => void;
}

/** Speaks text, resolving when playback finishes or fails. */
export function speak(text: string, options: SpeakOptions = {}): Promise<void> {
  if (!isSynthesisSupported() || text.trim() === '') {
    options.onEnd?.();
    return Promise.resolve();
  }

  // Cancel anything queued: a caller who asks a new question should not hear
  // the previous answer finish first.
  window.speechSynthesis.cancel();

  return new Promise((resolve) => {
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = options.voice?.lang ?? 'hi-IN';
    // Covers both null (no Hindi voice found) and undefined (not passed).
    if (options.voice !== null && options.voice !== undefined) utterance.voice = options.voice;
    utterance.rate = options.rate ?? 0.95;
    utterance.pitch = 1;

    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      options.onEnd?.();
      resolve();
    };

    utterance.onstart = () => options.onStart?.();
    utterance.onend = finish;
    // An error here is not worth surfacing: the caption already shows the text.
    utterance.onerror = finish;

    window.speechSynthesis.speak(utterance);
  });
}

/** Stops any speech immediately. */
export function stopSpeaking(): void {
  if (isSynthesisSupported()) window.speechSynthesis.cancel();
}
