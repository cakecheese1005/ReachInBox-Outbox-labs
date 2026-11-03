import { pino } from 'pino';
import { env, isProduction } from '../config/env.js';

export const logger = pino({
  level: env.LOG_LEVEL,
  base: { pid: process.pid },
  // Never log secrets that might appear in request objects.
  redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
  // Pretty output locally; plain JSON in production (for log aggregators).
  transport: isProduction
    ? undefined
    : { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss.l' } },
});

/** Child logger tagged with the process role, e.g. `api` or `worker`. */
export const createLogger = (component: string) => logger.child({ component });
