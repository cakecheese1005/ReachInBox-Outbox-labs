// Mounted at /api/emails (behind requireAuth).
//
//   POST /schedule          create a campaign + one delayed job per recipient
//   GET  /                  ?view=scheduled|sent|failed (default scheduled)
//   GET  /scheduled|/sent|/failed
//   GET  /:id               full detail incl. body
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { EMAIL_LIST_VIEWS, type EmailListView } from '@reachinbox/shared';
import { getAuth } from '../auth/auth.middleware.js';
import { idempotencyKeySchema, scheduleEmailsSchema } from './schedule.schema.js';
import { scheduleEmails } from './schedule.service.js';
import { getEmailDetail, listEmails, listQuerySchema } from './emails.query.js';

export const emailsRouter = Router();

emailsRouter.post('/schedule', async (req, res) => {
  const { user } = getAuth(req);
  const idempotencyKey = idempotencyKeySchema.parse(req.get('idempotency-key'));
  const input = scheduleEmailsSchema.parse(req.body);
  const { httpStatus, response } = await scheduleEmails(user.id, input, idempotencyKey);
  res.status(httpStatus).json(response);
});

async function handleList(req: Request, res: Response, view: EmailListView, rawQuery: unknown) {
  const { user } = getAuth(req);
  const query = listQuerySchema.parse(rawQuery);
  res.json(await listEmails(user.id, view, query));
}

const viewSchema = z.enum(EMAIL_LIST_VIEWS).default('scheduled');

emailsRouter.get('/', async (req, res) => {
  const { view, ...rest } = req.query; // req.query is read-only in Express 5: copy, don't mutate
  await handleList(req, res, viewSchema.parse(view), rest);
});

for (const view of EMAIL_LIST_VIEWS) {
  emailsRouter.get(`/${view}`, (req, res) => handleList(req, res, view, req.query));
}

emailsRouter.get('/:id', async (req, res) => {
  const { user } = getAuth(req);
  const id = z.uuid().parse(req.params.id);
  res.json(await getEmailDetail(user.id, id));
});
