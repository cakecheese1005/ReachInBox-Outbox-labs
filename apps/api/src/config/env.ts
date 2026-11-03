// Loads and validates environment variables once, at startup.
// Every other module imports `env` from here instead of reading process.env directly,
// so a missing or malformed variable fails fast with a readable message.
import path from 'node:path';
import { config } from 'dotenv';
import { z } from 'zod';

// Repo-root .env. Same relative depth from src/config and dist/config.
config({ path: path.resolve(import.meta.dirname, '../../../../.env'), quiet: true });

/** Treat `FOO=` (empty) the same as an unset variable. */
const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

const optionalString = (schema: z.ZodString = z.string()) =>
  z.preprocess(emptyToUndefined, schema.optional());

const port = z.coerce.number().int().min(1).max(65535);
const positiveInt = z.coerce.number().int().positive();

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    // API server
    API_PORT: port.default(4000),
    API_BASE_URL: z.url(),
    WEB_BASE_URL: z.url(),
    SHUTDOWN_TIMEOUT_MS: positiveInt.default(30_000),

    // Data stores
    DATABASE_URL: z
      .string()
      .regex(/^postgres(ql)?:\/\//, 'must be a postgresql:// connection string'),
    REDIS_URL: z.string().regex(/^rediss?:\/\//, 'must be a redis:// or rediss:// URL'),
    ELASTICSEARCH_URL: z.url(),
    ELASTICSEARCH_EMAIL_INDEX: z.string().min(1).default('emails'),
    HEALTHCHECK_TIMEOUT_MS: positiveInt.default(2_000),

    // Worker / queue (Phase 3)
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(5),
    EMAIL_QUEUE_NAME: z
      .string()
      .min(1)
      .regex(/^[\w-]+$/, 'letters, digits, - and _ only')
      .default('email-send'),
    /** Total SMTP attempts per email (1 = no retries). */
    EMAIL_JOB_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),
    /** Base delay for exponential backoff: base, 2×base, 4×base, … */
    EMAIL_JOB_BACKOFF_MS: z.coerce.number().int().min(1).default(10_000),
    MAX_RECIPIENTS_PER_REQUEST: z.coerce.number().int().min(1).max(50_000).default(5_000),

    // SMTP (Ethereal). New senders use these credentials unless they bring their own.
    ETHEREAL_HOST: z.string().min(1).default('smtp.ethereal.email'),
    ETHEREAL_PORT: port.default(587),
    ETHEREAL_USER: z
      .string({ error: 'missing — run `npm run ethereal:create` and paste the output' })
      .min(1, 'missing — run `npm run ethereal:create` and paste the output'),
    ETHEREAL_PASS: z
      .string({ error: 'missing — run `npm run ethereal:create` and paste the output' })
      .min(1, 'missing — run `npm run ethereal:create` and paste the output'),
    /** Hosts a sender's SMTP settings may point at (prevents using the server to reach arbitrary hosts). */
    SMTP_ALLOWED_HOSTS: z
      .string()
      .default('smtp.ethereal.email')
      .transform((v) =>
        v
          .split(',')
          .map((h) => h.trim().toLowerCase())
          .filter(Boolean),
      ),

    // Per-sender throttling (Phase 4). These are system-wide caps AND the defaults for new
    // senders. Effective limits: hourly = min(sender.hourlyLimit, MAX_EMAILS_PER_HOUR_PER_SENDER),
    // gap = max(sender.minDelayMs, MIN_DELAY_BETWEEN_EMAILS_SECONDS).
    MAX_EMAILS_PER_HOUR_PER_SENDER: positiveInt.default(100),
    MIN_DELAY_BETWEEN_EMAILS_SECONDS: z.coerce.number().min(0).max(3600).default(2),
    /** Rate-limit window length. Keep 3600000 (1 h) in real use; shorter only for demos/tests. */
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1_000).default(3_600_000),
    SENDING_LEASE_MS: positiveInt.default(120_000),

    // Auth (Phase 2)
    JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
    /** Session lifetime, e.g. "7d", "12h" (jose time-span format). */
    JWT_EXPIRES_IN: z
      .string()
      .regex(/^\d+\s*(s|m|h|d|w)$/, 'must look like 30m, 12h or 7d')
      .default('7d'),
    ENCRYPTION_KEY: z
      .string()
      .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded'),
    GOOGLE_CLIENT_ID: z
      .string()
      .endsWith('.apps.googleusercontent.com', 'must be a Google OAuth client ID'),
    GOOGLE_CLIENT_SECRET: z.string().min(1),

    // Slack (optional: the app runs without it; rate-limit alerts need it)
    SLACK_CLIENT_ID: optionalString(),
    SLACK_CLIENT_SECRET: optionalString(),
    /** Must be HTTPS (Slack requirement). Locally: an HTTPS tunnel to the API. */
    SLACK_REDIRECT_URI: z.preprocess(emptyToUndefined, z.url().optional()),
    SLACK_API_BASE_URL: z.url().default('https://slack.com/api'),
    SLACK_AUTHORIZE_URL: z.url().default('https://slack.com/oauth/v2/authorize'),
    /** Collect rate-limit deferrals for this long before posting one Slack message. */
    SLACK_NOTIFY_DEBOUNCE_MS: z.coerce.number().int().min(0).default(15_000),
    SLACK_NOTIFY_RETRY_BACKOFF_MS: z.coerce.number().int().min(1).default(5_000),
    NOTIFICATION_QUEUE_NAME: z
      .string()
      .regex(/^[\w-]+$/)
      .default('notifications'),

    // Bull Board (Phase 7)
    BULL_BOARD_PATH: z.string().startsWith('/').default('/admin/queues'),
  })
  .refine((e) => Boolean(e.SLACK_CLIENT_ID) === Boolean(e.SLACK_CLIENT_SECRET), {
    path: ['SLACK_CLIENT_SECRET'],
    message: 'set both SLACK_CLIENT_ID and SLACK_CLIENT_SECRET, or neither',
  });

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  • ${i.path.join('.')}: ${i.message}`);
    // Logger isn't available yet (it depends on env), so write directly.
    console.error(`\n❌ Invalid environment configuration:\n${lines.join('\n')}\n`);
    console.error('   Copy .env.example to .env at the repo root and fill in the values.\n');
    process.exit(1);
  }
  return result.data;
}

export const env = loadEnv();
export const isProduction = env.NODE_ENV === 'production';
export const slackConfigured = Boolean(env.SLACK_CLIENT_ID && env.SLACK_CLIENT_SECRET);
export const slackRedirectUri = env.SLACK_REDIRECT_URI ?? `${env.API_BASE_URL}/auth/slack/callback`;
