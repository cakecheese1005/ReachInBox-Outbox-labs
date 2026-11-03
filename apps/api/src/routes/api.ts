// Everything under /api requires a signed-in user. Feature routers mounted here never need
// to repeat the auth check, and can't accidentally be left public.
import { Router } from 'express';
import { requireAuth, requireSameOrigin } from '../modules/auth/auth.middleware.js';
import { sendersRouter } from '../modules/senders/senders.routes.js';
import { emailsRouter } from '../modules/emails/emails.routes.js';
import { slackApiRouter } from '../modules/slack/slack.routes.js';

export const apiRouter = Router();

apiRouter.use(requireSameOrigin, requireAuth);

apiRouter.use('/senders', sendersRouter);
apiRouter.use('/emails', emailsRouter);
apiRouter.use('/integrations/slack', slackApiRouter);
// Phase 6: /search
