// Centralized error handling.
// Route handlers throw; this middleware turns errors into a consistent JSON shape:
//   { error: { code, message, details? } }
// Express 5 forwards rejected promises from async handlers here automatically.
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { isProduction } from '../config/env.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('http');

/** An expected error with an HTTP status, safe to show to the client. */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new AppError(404, 'NOT_FOUND', `Route ${req.method} ${req.path} not found`));
};

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof AppError) {
    res.status(err.status).json({
      error: { code: err.code, message: err.message, details: err.details },
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
    return;
  }

  // Malformed JSON body from express.json()
  if (err instanceof SyntaxError && 'body' in err) {
    res.status(400).json({ error: { code: 'BAD_JSON', message: 'Malformed JSON body' } });
    return;
  }

  // Redis/Postgres unreachable (e.g. restarting): not a bug, and the client may retry.
  // Without this, every authenticated request during a Redis restart was a 500, because
  // requireAuth checks the session revocation list in Redis.
  if (isDependencyUnavailable(err)) {
    log.warn(
      { err: String(err?.message ?? err), method: req.method, path: req.path },
      'dependency unavailable',
    );
    res.setHeader('Retry-After', '5');
    res.status(503).json({
      error: {
        code: 'DEPENDENCY_UNAVAILABLE',
        message: 'A backing service is temporarily unavailable. Please retry shortly.',
      },
    });
    return;
  }

  // Anything else is a bug: log the full error, hide internals from the client in production.
  log.error({ err, method: req.method, path: req.path }, 'unhandled error');
  res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: isProduction ? 'Internal server error' : String(err?.message ?? err),
    },
  });
};

const UNAVAILABLE_NAMES = new Set([
  'MaxRetriesPerRequestError', // ioredis: Redis down/reconnecting
  'PrismaClientInitializationError', // Postgres unreachable at connect time
]);
const UNAVAILABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'P1001',
  'P1002',
  'P1017',
]);

/** True for "a backing service is down" errors (Redis or Postgres), as opposed to bugs. */
export function isDependencyUnavailable(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  if (typeof e.name === 'string' && UNAVAILABLE_NAMES.has(e.name)) return true;
  if (typeof e.code === 'string' && UNAVAILABLE_CODES.has(e.code)) return true;
  return e.message === 'Connection is closed.'; // ioredis after quit/disconnect
}
