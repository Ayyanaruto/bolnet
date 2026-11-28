/**
 * Environment parsing and validation.
 *
 * Two rules drive the shape of this file, both from the hackathon brief:
 *
 *  1. The app must start and the core flow must work with **no .env at all**.
 *     So every variable is optional and a missing key disables one feature
 *     rather than failing a boot.
 *  2. An *invalid* value is different from a missing one, and fails fast with a
 *     readable message — a typo'd port should not silently become 3000.
 */

import { z } from 'zod';

/**
 * Docker's `env_file` and most shells happily pass `KEY=` through as an empty
 * string. An empty key is a missing key, not a key of length zero, so these are
 * dropped before validation — otherwise `DATAGOV_API_KEY=` would look present
 * and switch on live mode with a credential that cannot work.
 */
function withoutBlanks(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && value.trim() !== '') out[key] = value.trim();
  }
  return out;
}

/** Accepts the spellings of "true" that people actually write in a .env file. */
const booleanish = z
  .enum(['true', 'false', '1', '0', 'yes', 'no'])
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('0.0.0.0'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),

  // --- Live data (data.gov.in / Agmarknet) ---
  /** Absent → no upstream calls at all; the store and seed serve every answer. */
  DATAGOV_API_KEY: z.string().min(8).optional(),
  /**
   * Verified live on 2026-11-28; see docs/data-source.md. Overridable because
   * data.gov.in occasionally retires a resource id.
   */
  DATAGOV_RESOURCE_ID: z.string().min(8).default('9ef84268-d588-465a-a308-a864a43d0070'),
  /** Comma-separated states the background refresher pulls. */
  REFRESH_STATES: z.string().default('Maharashtra'),
  REFRESH_INTERVAL_MIN: z.coerce.number().int().min(1).max(1440).default(60),

  // --- Understanding (optional upgrade over the rule parser) ---
  OPENAI_API_KEY: z.string().min(8).optional(),
  /**
   * Default chosen by measuring this exact task rather than by reputation:
   * gpt-5.4-mini answered a real Hindi utterance in 1.16s against
   * gpt-5.4-nano's 2.47s and gpt-4o-mini's 1.67s, all three correct.
   */
  OPENAI_MODEL: z.string().default('gpt-5.4-mini'),

  // --- Voice (optional upgrade over browser speech) ---
  SARVAM_API_KEY: z.string().min(8).optional(),

  // --- Phone channel ---
  /** Bearer token the Sarvam voice agent sends to /api/tools/*. */
  BOLNET_TOOL_TOKEN: z.string().min(16).optional(),
  PUBLIC_BASE_URL: z.string().url().optional(),

  /** Seed only, never call upstream. Useful for a reproducible demo. */
  DEMO_MODE: booleanish.default('false'),

  /** SQLite file. Mounted as a Docker named volume so it survives restarts. */
  DB_PATH: z.string().default('var/bolnet.db'),
});

export type Config = z.infer<typeof EnvSchema> & {
  /** True when live upstream calls are both configured and permitted. */
  liveDataEnabled: boolean;
  isProduction: boolean;
};

/** Human-readable notes about disabled features, logged once at start-up. */
export interface ConfigNotice {
  feature: string;
  message: string;
}

export interface LoadedConfig {
  config: Config;
  notices: ConfigNotice[];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  const parsed = EnvSchema.safeParse(withoutBlanks(env));

  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    // Fail fast and loudly: a malformed value is a deployment mistake, and
    // guessing a default here would hide it until a caller hit the bug.
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }

  const env2 = parsed.data;
  const liveDataEnabled = Boolean(env2.DATAGOV_API_KEY) && !env2.DEMO_MODE;

  const notices: ConfigNotice[] = [];
  if (!env2.DATAGOV_API_KEY) {
    notices.push({
      feature: 'live-data',
      message:
        'DATAGOV_API_KEY not set — serving stored and seed prices only. Answers still state each market\'s own date.',
    });
  }
  if (env2.DEMO_MODE) {
    notices.push({
      feature: 'live-data',
      message: 'DEMO_MODE is on — no upstream calls will be made.',
    });
  }
  if (!env2.OPENAI_API_KEY) {
    notices.push({
      feature: 'nlu',
      message: 'OPENAI_API_KEY not set — using the rule-based Hindi parser.',
    });
  }
  if (!env2.SARVAM_API_KEY) {
    notices.push({
      feature: 'voice',
      message: 'SARVAM_API_KEY not set — /api/stt and /api/tts return 501; browser speech is used.',
    });
  }
  if (!env2.BOLNET_TOOL_TOKEN) {
    notices.push({
      feature: 'phone-tool',
      message:
        'BOLNET_TOOL_TOKEN not set — /api/tools/* is UNAUTHENTICATED. Fine for local testing, set it before exposing this to the internet.',
    });
  }

  return {
    config: {
      ...env2,
      liveDataEnabled,
      isProduction: env2.NODE_ENV === 'production',
    },
    notices,
  };
}
