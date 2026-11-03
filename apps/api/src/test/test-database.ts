// Resolves and validates the TEST database URL. Shared by vitest.config.ts (which hands it to
// the test processes as DATABASE_URL) and global-setup.ts (which migrates it).
import path from 'node:path';
import { config } from 'dotenv';

const DEFAULT_TEST_DATABASE_URL =
  'postgresql://reachinbox:reachinbox@localhost:5432/reachinbox_test?schema=public';

/** Root .env, loaded without overriding variables already set in the shell. */
export function loadRootEnv(): void {
  config({ path: path.resolve(import.meta.dirname, '../../../../.env'), quiet: true });
}

/** TEST_DATABASE_URL from the shell or root .env, else the docker-compose default. */
export function resolveTestDatabaseUrl(): string {
  loadRootEnv();
  return process.env.TEST_DATABASE_URL?.trim() || DEFAULT_TEST_DATABASE_URL;
}

/** postgresql://user:***@host:port/db (never print the password). */
export function maskDatabaseUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '<unparseable DATABASE_URL>';
  }
}

export function databaseName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
}

/**
 * Throws unless `url` is clearly a test database: its name ends in `_test`, and it is not
 * the development database from DATABASE_URL.
 */
export function assertIsTestDatabase(url: string, devUrl = process.env.DATABASE_URL): void {
  const name = databaseName(url);
  if (!name.endsWith('_test')) {
    throw new Error(
      `Refusing to use ${maskDatabaseUrl(url)} for tests: the database name must end in "_test".`,
    );
  }
  if (devUrl) {
    const dev = new URL(devUrl);
    const test = new URL(url);
    if (dev.host === test.host && databaseName(devUrl) === name) {
      throw new Error(`TEST_DATABASE_URL points at the development database "${name}".`);
    }
  }
}
