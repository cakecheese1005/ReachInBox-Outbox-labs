// Mounted at /api/senders (behind requireAuth).
//
//   GET   /        list my senders
//   GET   /:id     one sender
//   POST  /        add a sender (Ethereal credentials from env unless provided; verified first)
//   PATCH /:id     update display name, limits, or deactivate
import { Router } from 'express';
import { z } from 'zod';
import type { SenderAccountDto } from '@reachinbox/shared';
import { env } from '../../config/env.js';
import { prisma } from '../../lib/prisma.js';
import { encryptSecret } from '../../lib/crypto.js';
import { verifySmtpCredentials } from '../../lib/smtp.js';
import { AppError } from '../../middleware/errors.js';
import { Prisma } from '../../generated/prisma/client.js';
import { effectiveLimits } from '../../queue/rate-limiter.js';
import { getAuth } from '../auth/auth.middleware.js';

export const sendersRouter = Router();

/** Columns safe to return. SMTP credentials never leave the server. */
const publicSenderSelect = {
  id: true,
  email: true,
  displayName: true,
  hourlyLimit: true,
  minDelayMs: true,
  isActive: true,
  createdAt: true,
} as const;

type PublicSender = Prisma.SenderAccountGetPayload<{ select: typeof publicSenderSelect }>;
const toDto = (s: PublicSender): SenderAccountDto => {
  const effective = effectiveLimits(s);
  return {
    ...s,
    effectiveHourlyLimit: effective.hourlyLimit,
    effectiveMinDelayMs: effective.minDelayMs,
    createdAt: s.createdAt.toISOString(),
  };
};

const limits = {
  hourlyLimit: z.number().int().min(1).max(10_000),
  minDelayMs: z.number().int().min(0).max(3_600_000),
};

const createSenderSchema = z
  .object({
    email: z.string().trim().toLowerCase().pipe(z.email()),
    displayName: z.string().trim().min(1).max(100),
    hourlyLimit: limits.hourlyLimit.default(env.MAX_EMAILS_PER_HOUR_PER_SENDER),
    minDelayMs: limits.minDelayMs.default(Math.round(env.MIN_DELAY_BETWEEN_EMAILS_SECONDS * 1000)),
    smtp: z
      .object({
        host: z.string().trim().toLowerCase().min(1),
        port: z.number().int().min(1).max(65535),
        user: z.string().min(1),
        pass: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

const updateSenderSchema = z
  .object({
    displayName: z.string().trim().min(1).max(100).optional(),
    hourlyLimit: limits.hourlyLimit.optional(),
    minDelayMs: limits.minDelayMs.optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Provide at least one field to update');

sendersRouter.get('/', async (req, res) => {
  const { user } = getAuth(req);
  const senders = await prisma.senderAccount.findMany({
    where: { userId: user.id },
    select: publicSenderSelect,
    orderBy: { createdAt: 'asc' },
  });
  res.json({ senders: senders.map(toDto) });
});

sendersRouter.get('/:id', async (req, res) => {
  const { user } = getAuth(req);
  const id = z.uuid().parse(req.params.id);
  // Ownership is part of the WHERE clause. Someone else's sender looks exactly like a
  // missing one (404, not 403), so ids can't be probed for existence.
  const sender = await prisma.senderAccount.findFirst({
    where: { id, userId: user.id },
    select: publicSenderSelect,
  });
  if (!sender) throw new AppError(404, 'NOT_FOUND', 'Sender not found');
  res.json({ sender: toDto(sender) });
});

sendersRouter.post('/', async (req, res) => {
  const { user } = getAuth(req);
  const input = createSenderSchema.parse(req.body);

  const smtp = input.smtp ?? {
    host: env.ETHEREAL_HOST.toLowerCase(),
    port: env.ETHEREAL_PORT,
    user: env.ETHEREAL_USER,
    pass: env.ETHEREAL_PASS,
  };
  // The server will open connections to this host, so only allow known SMTP hosts.
  if (!env.SMTP_ALLOWED_HOSTS.includes(smtp.host)) {
    throw new AppError(
      422,
      'SMTP_HOST_NOT_ALLOWED',
      `SMTP host must be one of: ${env.SMTP_ALLOWED_HOSTS.join(', ')}`,
    );
  }

  try {
    await verifySmtpCredentials(smtp.host, smtp.port, smtp.user, smtp.pass);
  } catch (err) {
    throw new AppError(
      422,
      'SMTP_VERIFY_FAILED',
      `Could not sign in to SMTP: ${(err as Error).message}`,
    );
  }

  try {
    const sender = await prisma.senderAccount.create({
      data: {
        userId: user.id,
        email: input.email,
        displayName: input.displayName,
        hourlyLimit: input.hourlyLimit,
        minDelayMs: input.minDelayMs,
        smtpHost: smtp.host,
        smtpPort: smtp.port,
        smtpUser: smtp.user,
        smtpPassEnc: encryptSecret(smtp.pass),
      },
      select: publicSenderSelect,
    });
    res.status(201).json({ sender: toDto(sender) });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new AppError(409, 'SENDER_EXISTS', 'You already have a sender with this email');
    }
    throw err;
  }
});

sendersRouter.patch('/:id', async (req, res) => {
  const { user } = getAuth(req);
  const id = z.uuid().parse(req.params.id);
  const input = updateSenderSchema.parse(req.body);
  // updateMany lets ownership live in the WHERE clause (update() only accepts unique fields).
  const { count } = await prisma.senderAccount.updateMany({
    where: { id, userId: user.id },
    data: input,
  });
  if (count === 0) throw new AppError(404, 'NOT_FOUND', 'Sender not found');
  const sender = await prisma.senderAccount.findUniqueOrThrow({
    where: { id },
    select: publicSenderSelect,
  });
  res.json({ sender: toDto(sender) });
});
