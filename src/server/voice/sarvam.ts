/**
 * Sarvam speech, in one adapter.
 *
 * Every endpoint, header and field below was verified against the live API on
 * 2026-11-28 rather than taken from memory, including a full round trip:
 * synthesising a Hindi sentence and transcribing the result back.
 *
 *   STT  POST https://api.sarvam.ai/speech-to-text
 *        multipart: file, model, language_code
 *        -> { request_id, transcript, language_code }
 *   TTS  POST https://api.sarvam.ai/text-to-speech
 *        json: { text, language_code, model }
 *        -> { request_id, audios: [base64 wav] }
 *
 * Auth is the `api-subscription-key` header — not a bearer token.
 *
 * What that round trip also showed, and what the rest of the system had to
 * absorb: recognition mishears names. "लासलगाँव" came back as "लासल गांव" and
 * "जुलासल गांव", and "प्याज़" (onion) as "प्यास" (thirst). The matching layers
 * handle the first; the dictionary carries the second as an explicit alias.
 */

import type { Logger } from 'pino';
import { z } from 'zod';

const BASE_URL = 'https://api.sarvam.ai';

/**
 * Transcription model. `saarika:v2.5` is used because, on the verified round
 * trip, it returned digits ("₹2800") where `saaras:v4` spelled amounts out in
 * words ("दो हज़ार आठ सौ"). Digits survive the parser's number handling more
 * predictably.
 */
const STT_MODEL = 'saarika:v2.5';

/** Speech model. The flash variant is the lower-latency one, which a phone call needs. */
const TTS_MODEL = 'bulbul:v4-flash';

const LANGUAGE = 'hi-IN';

/** Upstream caps real-time REST transcription at 30 seconds of audio. */
export const MAX_AUDIO_SECONDS = 30;

/** Upstream caps synthesis input at 2,500 characters. */
export const MAX_TTS_CHARS = 2_500;

const TranscribeResponse = z.object({
  request_id: z.string().optional(),
  transcript: z.string(),
  language_code: z.string().optional(),
});

const SpeakResponse = z.object({
  request_id: z.string().optional(),
  audios: z.array(z.string()).min(1),
});

export interface SarvamOptions {
  apiKey: string;
  logger: Logger;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class SarvamVoice {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: SarvamOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.baseUrl = options.baseUrl ?? BASE_URL;
    // Generous relative to the turn budget: a failed STT means the caller has
    // to repeat themselves, which costs more than waiting a moment longer.
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  /** Transcribes recorded audio to Hindi text. */
  async transcribe(audio: Uint8Array, contentType = 'audio/wav'): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([audio as BlobPart], { type: contentType }), 'audio.wav');
    form.append('model', STT_MODEL);
    form.append('language_code', LANGUAGE);

    const response = await this.call('/speech-to-text', { body: form });
    const parsed = TranscribeResponse.safeParse(response);
    if (!parsed.success) {
      throw new Error('speech-to-text returned an unexpected shape');
    }

    // Never log the transcript itself beyond a length: it is what a caller
    // said out loud.
    this.options.logger.debug(
      { chars: parsed.data.transcript.length },
      'sarvam transcription complete',
    );
    return parsed.data.transcript;
  }

  /** Synthesises Hindi speech, returning WAV bytes. */
  async speak(text: string): Promise<Uint8Array> {
    const trimmed = text.slice(0, MAX_TTS_CHARS);

    const response = await this.call('/text-to-speech', {
      body: JSON.stringify({
        text: trimmed,
        language_code: LANGUAGE,
        model: TTS_MODEL,
      }),
      headers: { 'content-type': 'application/json' },
    });

    const parsed = SpeakResponse.safeParse(response);
    if (!parsed.success) {
      throw new Error('text-to-speech returned an unexpected shape');
    }

    const first = parsed.data.audios[0] as string;
    return Uint8Array.from(Buffer.from(first, 'base64'));
  }

  private async call(
    path: string,
    init: { body: BodyInit; headers?: Record<string, string> },
  ): Promise<unknown> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      // The header is `api-subscription-key`, not Authorization: Bearer.
      headers: {
        'api-subscription-key': this.options.apiKey,
        ...(init.headers ?? {}),
      },
      body: init.body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      // The key must never reach a log line, so only the status is recorded.
      this.options.logger.warn(
        { path, status: response.status },
        'sarvam request failed',
      );
      throw new Error(`sarvam ${path} failed: HTTP ${response.status} ${detail.slice(0, 200)}`);
    }

    return response.json();
  }
}
