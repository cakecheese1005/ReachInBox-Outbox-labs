// Bull Board: a read-only view of the existing queues (email-send + notifications).
//
// - Reuses the same Queue singletons the API already uses for enqueueing, so no new queue
//   or extra Redis keyspace is created.
// - Protected by the normal session (requireAuth). Any signed-in user can see the board.
//   It shows queue-wide job ids (= email row ids) and timings, NOT email bodies: job data
//   is only `{ emailId }`.
// - READ-ONLY on purpose. Postgres is the source of truth: removing or promoting a job
//   by hand would put the row and its job out of sync. Retrying a failed job is pointless,
//   because the worker skips rows that are not SCHEDULED. Use the API to schedule; use the
//   board to watch.
import express, { type RequestHandler } from 'express';
import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { ExpressAdapter } from '@bull-board/express';
import { env } from '../config/env.js';
import { getEmailQueue } from '../queue/email.queue.js';
import { getNotificationQueue } from '../queue/notification.queue.js';
import { requireAuth, requireSameOrigin } from '../modules/auth/auth.middleware.js';
import { AppError } from '../middleware/errors.js';

/**
 * A browser opening the board without a session is sent to the login page, instead of
 * getting raw JSON. API-style requests (the board's own XHRs, curl) still get a 401.
 */
const requireAuthOrRedirect: RequestHandler = async (req, res, next) => {
  try {
    await requireAuth(req, res, next);
  } catch (err) {
    const wantsHtml = req.method === 'GET' && (req.get('accept') ?? '').includes('text/html');
    if (err instanceof AppError && err.status === 401 && wantsHtml) {
      return res.redirect(302, `${env.WEB_BASE_URL}/login`);
    }
    throw err;
  }
};

export function createBullBoardRouter(): express.Router {
  const serverAdapter = new ExpressAdapter();
  serverAdapter.setBasePath(env.BULL_BOARD_PATH);

  createBullBoard({
    queues: [
      new BullMQAdapter(getEmailQueue(), {
        readOnlyMode: true,
        description: 'One job per scheduled email (jobId = email id)',
      }),
      new BullMQAdapter(getNotificationQueue(), {
        readOnlyMode: true,
        description: 'Slack rate-limit alerts',
      }),
    ],
    serverAdapter,
    options: { uiConfig: { boardTitle: 'ReachInbox queues' } },
  });

  const router = express.Router();
  router.use(requireSameOrigin, requireAuthOrRedirect);
  router.use(serverAdapter.getRouter() as express.Router);
  return router;
}
