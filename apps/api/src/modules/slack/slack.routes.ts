// /api/integrations/slack (behind requireAuth + same-origin check)
//   GET    /         status (never includes tokens)
//   POST   /connect  → { authorizeUrl } — the browser then navigates there
//   POST   /test     send a test message to the connected channel
//   DELETE /         disconnect (revokes the token at Slack, deletes it here)
//
// /auth/slack/callback (public: Slack redirects the browser here, possibly via a tunnel)
import { Router } from 'express';
import { env } from '../../config/env.js';
import { getAuth } from '../auth/auth.middleware.js';
import {
  completeSlackOAuth,
  createSlackAuthorizeUrl,
  disconnectSlack,
  getSlackStatus,
  sendSlackTestMessage,
} from './slack.service.js';

export const slackApiRouter = Router();

slackApiRouter.get('/', async (req, res) => {
  res.json(await getSlackStatus(getAuth(req).user.id));
});

slackApiRouter.post('/connect', async (req, res) => {
  res.json({ authorizeUrl: await createSlackAuthorizeUrl(getAuth(req).user.id) });
});

slackApiRouter.post('/test', async (req, res) => {
  res.json(await sendSlackTestMessage(getAuth(req).user.id));
});

slackApiRouter.delete('/', async (req, res) => {
  await disconnectSlack(getAuth(req).user.id);
  res.status(204).end();
});

export const slackCallbackRouter = Router();

slackCallbackRouter.get('/callback', async (req, res) => {
  const result = await completeSlackOAuth(req.query);
  const target = new URL('/dashboard', env.WEB_BASE_URL);
  if (result.ok) target.searchParams.set('slack', 'connected');
  else {
    target.searchParams.set('slack', 'error');
    target.searchParams.set('reason', result.reason);
  }
  res.redirect(302, target.toString());
});
