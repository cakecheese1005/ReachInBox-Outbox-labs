// Regression: while Redis restarts, authenticated requests failed with a 500 INTERNAL_ERROR
// (requireAuth checks the revocation list in Redis). They must be a retryable 503.
import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { errorHandler, isDependencyUnavailable } from './errors.js';

function appThrowing(err: unknown) {
  const app = express();
  app.get('/x', () => {
    throw err;
  });
  app.use(errorHandler);
  return app;
}

const named = (name: string, message = 'boom') => Object.assign(new Error(message), { name });
const coded = (code: string) => Object.assign(new Error('connect failed'), { code });

describe('dependency outages → 503, not 500', () => {
  it.each([
    ['ioredis max retries (Redis down)', named('MaxRetriesPerRequestError')],
    ['ioredis closed connection', new Error('Connection is closed.')],
    ['ECONNREFUSED', coded('ECONNREFUSED')],
    ['Prisma cannot reach Postgres', coded('P1001')],
    ['Prisma init error', named('PrismaClientInitializationError')],
  ])('%s', async (_label, err) => {
    const res = await request(appThrowing(err)).get('/x');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.error.code).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('real bugs are still a 500', async () => {
    const res = await request(appThrowing(new TypeError('x is undefined'))).get('/x');
    expect(res.status).toBe(500);
    expect(isDependencyUnavailable(new TypeError('x'))).toBe(false);
    expect(isDependencyUnavailable(null)).toBe(false);
  });
});
