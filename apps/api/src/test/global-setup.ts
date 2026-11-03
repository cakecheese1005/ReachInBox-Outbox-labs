// Vitest global setup: runs ONCE, before any test file, in the main Vitest process.
//
// Applies pending Prisma migrations to the TEST database (`prisma migrate deploy`), so a fresh
// or outdated reachinbox_test can't make every DB-backed test fail with
// `42P01 relation "User" does not exist`.
//
// Safety:
//   - only a database whose name ends in `_test` (and isn't the dev DATABASE_URL) is touched
//   - `migrate deploy` only applies pending migrations: it never drops, resets or truncates
//   - the dev database is never passed to Prisma here
// Opt out with TEST_SKIP_DB_MIGRATE=1 (e.g. where Prisma's migrate engine can't be downloaded).
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import pg from 'pg';
import {
  assertIsTestDatabase,
  databaseName,
  maskDatabaseUrl,
  resolveTestDatabaseUrl,
} from './test-database.js';

const apiDir = path.resolve(import.meta.dirname, '../..');

export default async function setup(): Promise<void> {
  const url = resolveTestDatabaseUrl();
  assertIsTestDatabase(url); // process.env.DATABASE_URL here is still the DEV url from .env
  const masked = maskDatabaseUrl(url);

  await assertReachable(url, masked);

  if (process.env.TEST_SKIP_DB_MIGRATE === '1') {
    console.log(`[test-db] ${masked}: migration step skipped (TEST_SKIP_DB_MIGRATE=1)`);
  } else {
    console.log(`[test-db] applying pending migrations to ${masked}`);
    try {
      execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
        cwd: apiDir,
        env: { ...process.env, DATABASE_URL: url }, // prisma.config.ts reads DATABASE_URL
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: process.platform === 'win32', // npx is npx.cmd on Windows
      });
    } catch (err) {
      const e = err as { stdout?: Buffer; stderr?: Buffer };
      const out = `${e.stdout ?? ''}${e.stderr ?? ''}`.replaceAll(url, masked);
      throw new Error(`[test-db] prisma migrate deploy failed for ${masked}:\n${out}`, {
        cause: err,
      });
    }
  }

  await assertSchemaPresent(url, masked);
}

async function assertReachable(url: string, masked: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === '3D000') {
      throw new Error(
        `[test-db] database "${databaseName(url)}" does not exist (${masked}). Create it once:\n` +
          `  docker compose exec postgres createdb -U <POSTGRES_USER> ${databaseName(url)}`,
        { cause: err },
      );
    }
    throw new Error(`[test-db] cannot connect to ${masked}: ${(err as Error).message}`, {
      cause: err,
    });
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Fails fast with one clear message instead of 127 copies of 42P01. */
async function assertSchemaPresent(url: string, masked: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{ t: string | null }>(
      `select to_regclass('public."User"') as t`,
    );
    if (!rows[0]?.t) {
      throw new Error(
        `[test-db] ${masked} has no schema (table "User" missing). Run migrations against it:\n` +
          `  (apps/api) DATABASE_URL=<TEST_DATABASE_URL> npx prisma migrate deploy`,
      );
    }
  } finally {
    await client.end();
  }
}
