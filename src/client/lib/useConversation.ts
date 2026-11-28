/**
 * The conversation, as the browser experiences it.
 *
 * Owns the one piece of genuinely awkward state in the client: a four-way
 * machine (idle → listening → thinking → speaking) where each transition has
 * to stop the previous activity. Keeping it in one hook is what lets the
 * components stay declarative.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Capabilities, PriceRecord, Step, TurnResult } from '../../shared/types.js';
import { getCapabilities, getSessionId, postTurn, subscribeToSteps } from './api.js';
import {
  isRecognitionSupported,
  isSynthesisSupported,
  loadVoices,
  pickHindiVoice,
  SpeechListener,
  speak,
  stopSpeaking,
  type ListenFailure,
} from './speech.js';

export type Phase = 'idle' | 'listening' | 'thinking' | 'speaking';

export interface Bubble {
  id: number;
  who: 'caller' | 'bolnet';
  text: string;
}

/**
 * How long a lookup may run before the caller hears a filler line, and how
 * often it repeats. The brief's rule is that the line is never silent for
 * more than five seconds, which is what these two numbers implement.
 */
const FILLER_AFTER_MS = 3_000;
const FILLER_EVERY_MS = 5_000;

/** Said while waiting. Kept here so the client can speak it without a round trip. */
const FILLER_LINE = 'बस एक पल...';

export interface Conversation {
  phase: Phase;
  /** Live transcript while listening, replaced as the guess is revised. */
  caption: string;
  bubbles: Bubble[];
  steps: Step[];
  /** The record behind the most recent answer, for the official-record card. */
  record: PriceRecord | null;
  lastResult: TurnResult | null;
  capabilities: Capabilities | null;
  /** Set when the mic cannot be used, so the UI can explain what to do. */
  micProblem: ListenFailure | null;
  voiceSupported: boolean;
  speechSupported: boolean;
  /** True when no Hindi voice exists, so the UI can lean on captions. */
  usingFallbackVoice: boolean;
  error: string | null;

  startListening: () => void;
  stopListening: () => void;
  sendText: (text: string) => void;
  pressKey: (key: string) => void;
  replay: () => void;
}

export function useConversation(): Conversation {
  const [phase, setPhase] = useState<Phase>('idle');
  const [caption, setCaption] = useState('');
  const [bubbles, setBubbles] = useState<Bubble[]>([]);
  const [steps, setSteps] = useState<Step[]>([]);
  const [record, setRecord] = useState<PriceRecord | null>(null);
  const [lastResult, setLastResult] = useState<TurnResult | null>(null);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [micProblem, setMicProblem] = useState<ListenFailure | null>(null);
  const [usingFallbackVoice, setUsingFallbackVoice] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sessionId = useRef(getSessionId());
  const listener = useRef(new SpeechListener());
  const voice = useRef<SpeechSynthesisVoice | null>(null);
  const bubbleId = useRef(0);
  const fillerTimers = useRef<number[]>([]);

  const voiceSupported = isRecognitionSupported();
  const speechSupported = isSynthesisSupported();

  const addBubble = useCallback((who: Bubble['who'], text: string) => {
    bubbleId.current += 1;
    setBubbles((current) => [...current, { id: bubbleId.current, who, text }]);
  }, []);

  const clearFillers = useCallback(() => {
    for (const timer of fillerTimers.current) {
      // The array holds both a timeout and an interval id. Browsers share one
      // id space, but clearing explicitly both ways avoids depending on that.
      window.clearTimeout(timer);
      window.clearInterval(timer);
    }
    fillerTimers.current = [];
  }, []);

  // --- capabilities and voices, once ---
  useEffect(() => {
    let cancelled = false;

    getCapabilities()
      .then((caps) => {
        if (!cancelled) setCapabilities(caps);
      })
      .catch(() => {
        if (!cancelled) setError('सेवा से संपर्क नहीं हुआ');
      });

    void loadVoices().then((voices) => {
      if (cancelled) return;
      const hindi = pickHindiVoice(voices);
      voice.current = hindi;
      // No Hindi voice: still speak, using the default, and let the UI say so
      // rather than silently reading Devanagari in an English accent.
      setUsingFallbackVoice(voices.length > 0 && hindi === null);
    });

    return () => {
      cancelled = true;
    };
  }, []);

  // --- the step log ---
  useEffect(() => {
    const unsubscribe = subscribeToSteps(sessionId.current, (step) => {
      setSteps((current) =>
        // The server replays its buffer on connect, so drop anything already held.
        current.some((s) => s.seq === step.seq) ? current : [...current, step],
      );
    });
    return unsubscribe;
  }, []);

  useEffect(() => () => clearFillers(), [clearFillers]);

  /** Sends a turn, narrates the answer, and keeps the line from going quiet. */
  const send = useCallback(
    async (input: { text?: string; keypad?: string }, echo: string | null) => {
      // Never listen while speaking: the device would transcribe its own voice.
      listener.current.stop();
      stopSpeaking();
      clearFillers();

      if (echo !== null) addBubble('caller', echo);
      setCaption('');
      setPhase('thinking');
      setError(null);

      // A silent wait feels broken on a phone, so a filler line starts after
      // three seconds and repeats until the answer lands.
      fillerTimers.current.push(
        window.setTimeout(() => {
          void speak(FILLER_LINE, { voice: voice.current });
          fillerTimers.current.push(
            window.setInterval(
              () => void speak(FILLER_LINE, { voice: voice.current }),
              FILLER_EVERY_MS,
            ) as unknown as number,
          );
        }, FILLER_AFTER_MS),
      );

      try {
        const result = await postTurn(sessionId.current, input);
        clearFillers();

        setLastResult(result);
        setRecord(result.record ?? null);
        addBubble('bolnet', result.reply);

        setPhase('speaking');
        await speak(result.reply, { voice: voice.current });
        setPhase('idle');
      } catch (err) {
        clearFillers();
        setPhase('idle');
        setError(err instanceof Error ? err.message : 'कुछ गड़बड़ हुई');
      }
    },
    [addBubble, clearFillers],
  );

  const startListening = useCallback(() => {
    // Stop talking first, so pressing the mic mid-answer interrupts cleanly.
    stopSpeaking();
    setMicProblem(null);
    setError(null);
    setCaption('');

    const started = listener.current.start({
      onInterim: setCaption,
      onFinal: (text) => void send({ text }, text),
      onError: (failure) => {
        // A pause is not a failure worth reporting; everything else is.
        if (failure !== 'no-speech' && failure !== 'aborted') setMicProblem(failure);
        setPhase('idle');
      },
      onEnd: () => {
        setPhase((current) => (current === 'listening' ? 'idle' : current));
      },
    });

    if (started) setPhase('listening');
  }, [send]);

  const stopListening = useCallback(() => {
    listener.current.stop();
    setPhase('idle');
    setCaption('');
  }, []);

  const sendText = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (trimmed === '') return;
      void send({ text: trimmed }, trimmed);
    },
    [send],
  );

  const pressKey = useCallback(
    (key: string) => {
      void send({ keypad: key }, key);
    },
    [send],
  );

  /** Re-speaks the last answer without another lookup. */
  const replay = useCallback(() => {
    const reply = lastResult?.reply;
    if (reply === undefined) return;
    setPhase('speaking');
    void speak(reply, { voice: voice.current }).then(() => setPhase('idle'));
  }, [lastResult]);

  return {
    phase,
    caption,
    bubbles,
    steps,
    record,
    lastResult,
    capabilities,
    micProblem,
    voiceSupported,
    speechSupported,
    usingFallbackVoice,
    error,
    startListening,
    stopListening,
    sendText,
    pressKey,
    replay,
  };
}
