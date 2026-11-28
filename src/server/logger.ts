/**
 * Logging.
 *
 * JSON in production, pretty in development. Two things are deliberately never
 * logged, because this service hears people speak: raw audio, and transcripts
 * beyond a short prefix. Keys are redacted structurally rather than by trusting
 * call sites to remember.
 */

import { pino, type Logger } from 'pino';
import type { Config } from './config.js';

/** Longest transcript fragment allowed into a log line. */
const TRANSCRIPT_LOG_LIMIT = 200;

/**
 * Truncates caller speech before it reaches a log line. Callers say their own
 * village and crop names; there is no reason to retain more than enough to
 * debug a parse failure.
 */
export function safeTranscript(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= TRANSCRIPT_LOG_LIMIT) return collapsed;
  return `${collapsed.slice(0, TRANSCRIPT_LOG_LIMIT)}…[${collapsed.length} chars]`;
}

export function createLogger(config: Config): Logger {
  return pino({
    level: config.LOG_LEVEL,
    // Structural redaction: even if a key is accidentally attached to a log
    // object, it never reaches stdout.
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'apiKey',
        'api_key',
        'token',
        '*.apiKey',
        '*.token',
        'DATAGOV_API_KEY',
        'OPENAI_API_KEY',
        'SARVAM_API_KEY',
        'BOLNET_TOOL_TOKEN',
      ],
      censor: '[redacted]',
    },
    ...(config.isProduction
      ? {}
      : {
          transport: {
            target: 'pino-pretty',
            options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
          },
        }),
  });
}
