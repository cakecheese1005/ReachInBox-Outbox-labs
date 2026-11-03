import { defineConfig } from 'vitest/config';
import { assertIsTestDatabase, resolveTestDatabaseUrl } from './src/test/test-database.js';

// TEST_DATABASE_URL from the shell or the root .env (this file is evaluated before env.ts,
// so .env must be loaded here for TEST_DATABASE_URL to be seen at all).
const testDatabaseUrl = resolveTestDatabaseUrl();
assertIsTestDatabase(testDatabaseUrl);

// Integration tests run against REAL Postgres, Redis and a real (in-process) SMTP server,
// isolated from dev data: a separate database, Redis DB 15 and a separate queue name.
// These values win over the root .env because env.ts loads dotenv without overriding
// variables that are already set.
export default defineConfig({
  test: {
    environment: 'node',
    globalSetup: ['./src/test/global-setup.ts'], // migrates the TEST database before any test
    include: ['src/**/*.test.ts'],
    fileParallelism: false, // tests share one database and Redis DB
    testTimeout: 20_000,
    hookTimeout: 20_000,
    env: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'warn',
      DATABASE_URL: testDatabaseUrl,
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15',
      EMAIL_QUEUE_NAME: 'email-send-test',
      // Fast retries/lease so failure paths finish in milliseconds.
      EMAIL_JOB_ATTEMPTS: '3',
      EMAIL_JOB_BACKOFF_MS: '100',
      SENDING_LEASE_MS: '600',
      WORKER_CONCURRENCY: '5',
      // Default sender credentials point at the in-process test SMTP server.
      ETHEREAL_HOST: '127.0.0.1',
      ETHEREAL_PORT: '2526',
      ETHEREAL_USER: 'default@test.local',
      ETHEREAL_PASS: 'test-smtp-password',
      SMTP_ALLOWED_HOSTS: '127.0.0.1,smtp.ethereal.email',
      // Throttling: senders set their own limits per test. The window is SCALED to 4 s so a
      // full "limit hit → reschedule → next window → sent" cycle runs in seconds. The logic is
      // identical for 3600000 ms; only the window length changes.
      MAX_EMAILS_PER_HOUR_PER_SENDER: '100000',
      MIN_DELAY_BETWEEN_EMAILS_SECONDS: '0',
      RATE_LIMIT_WINDOW_MS: '4000',
      // Slack: the code talks real HTTP to a local fake (src/test/fake-slack.ts).
      SLACK_CLIENT_ID: 'test-slack-client',
      SLACK_CLIENT_SECRET: 'test-slack-secret',
      SLACK_REDIRECT_URI: 'https://tunnel.example.test/auth/slack/callback',
      SLACK_API_BASE_URL: 'http://127.0.0.1:2599/api',
      SLACK_AUTHORIZE_URL: 'http://127.0.0.1:2599/oauth/v2/authorize',
      SLACK_NOTIFY_DEBOUNCE_MS: '1000',
      SLACK_NOTIFY_RETRY_BACKOFF_MS: '100',
      NOTIFICATION_QUEUE_NAME: 'notifications-test',
    },
  },
});
