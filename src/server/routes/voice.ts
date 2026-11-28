/**
 * The speech endpoints: POST /api/stt and POST /api/tts.
 *
 * Both answer 501 with `{"error":"key not set"}` when no Sarvam key is
 * configured, which is the hackathon's rule — the browser's own speech is the
 * default path and these are the upgrade, never a requirement.
 */

import type { FastifyInstance, RawServerDefault } from 'fastify';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { SarvamVoice } from '../voice/sarvam.js';
import { MAX_TTS_CHARS } from '../voice/sarvam.js';
import type { Metrics } from '../metrics.js';

type BolnetApp = FastifyInstance<
  RawServerDefault,
  IncomingMessage,
  ServerResponse<IncomingMessage>,
  Logger
>;

/** Largest audio upload accepted. 30s of WAV is comfortably inside this. */
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;

const SpeakBody = z.object({
  text: z.string().min(1).max(MAX_TTS_CHARS),
});

export interface VoiceRouteDeps {
  /** Absent when SARVAM_API_KEY is not set. */
  sarvam?: SarvamVoice | undefined;
  metrics?: Metrics | undefined;
}

export function registerVoiceRoutes(app: BolnetApp, deps: VoiceRouteDeps): void {
  const unavailable = { error: 'key not set' } as const;

  /** Speech in: multipart audio, Hindi transcript out. */
  app.post('/api/stt', async (request, reply) => {
    const sarvam = deps.sarvam;
    if (sarvam === undefined) return reply.code(501).send(unavailable);

    const file = await request.file({ limits: { fileSize: MAX_AUDIO_BYTES } });
    if (file === undefined) {
      return reply.code(400).send({ error: 'invalid_request', detail: 'expected an audio file' });
    }

    let audio: Buffer;
    try {
      audio = await file.toBuffer();
    } catch {
      // Thrown when the upload exceeds the limit above.
      return reply.code(413).send({ error: 'audio_too_large' });
    }

    try {
      const transcript = deps.metrics
        ? await deps.metrics.time('stt', () => sarvam.transcribe(audio, file.mimetype))
        : await sarvam.transcribe(audio, file.mimetype);

      // Length only — the transcript is what a caller said out loud.
      request.log.info({ bytes: audio.length, chars: transcript.length }, 'transcribed');
      return reply.send({ transcript });
    } catch (err) {
      request.log.warn({ err: err instanceof Error ? err.message : err }, 'stt failed');
      // The client falls back to browser recognition, so this is recoverable.
      return reply.code(502).send({ error: 'stt_failed' });
    }
  });

  /** Text in, Hindi audio out. */
  app.post('/api/tts', async (request, reply) => {
    const sarvam = deps.sarvam;
    if (sarvam === undefined) return reply.code(501).send(unavailable);

    const parsed = SpeakBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }

    try {
      const audio = deps.metrics
        ? await deps.metrics.time('tts', () => sarvam.speak(parsed.data.text))
        : await sarvam.speak(parsed.data.text);

      return reply
        .header('content-type', 'audio/wav')
        .header('cache-control', 'no-store')
        .send(Buffer.from(audio));
    } catch (err) {
      request.log.warn({ err: err instanceof Error ? err.message : err }, 'tts failed');
      // The client still shows the caption and can fall back to browser speech.
      return reply.code(502).send({ error: 'tts_failed' });
    }
  });
}
