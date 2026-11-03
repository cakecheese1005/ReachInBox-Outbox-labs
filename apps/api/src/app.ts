// Builds the Express app. Kept separate from server.ts so tests can create
// an app without binding a port.
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { env } from './config/env.js';
import { logger } from './lib/logger.js';
import cookieParser from 'cookie-parser';
import { healthRouter } from './routes/health.js';
import { apiRouter } from './routes/api.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { slackCallbackRouter } from './modules/slack/slack.routes.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { createBullBoardRouter } from './admin/bull-board.js';

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1); // correct client IP / protocol behind a tunnel or proxy

  app.use(helmet());
  app.use(
    cors({
      origin: env.WEB_BASE_URL,
      credentials: true, // session cookie (Phase 2)
    }),
  );
  app.use(express.json({ limit: '2mb' })); // up to MAX_RECIPIENTS_PER_REQUEST addresses
  app.use(cookieParser());
  app.use(
    pinoHttp({
      logger,
      // Health checks are polled constantly; don't flood the logs with them.
      autoLogging: { ignore: (req) => req.url?.startsWith('/health') ?? false },
      // Never log OAuth codes/state from the callback query string.
      serializers: {
        req: (req: { method: string; url: string }) => ({
          method: req.method,
          url: req.url.split('?')[0],
        }),
      },
    }),
  );

  app.use('/health', healthRouter); // public
  app.use('/auth/slack', slackCallbackRouter); // public: Slack redirects here (state-validated)
  app.use('/auth', authRouter); // public: login flow, /auth/me checks the session itself
  app.use('/api', apiRouter); // everything here requires a session
  app.use(env.BULL_BOARD_PATH, createBullBoardRouter()); // session required, read-only

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
