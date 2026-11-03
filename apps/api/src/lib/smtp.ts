// SMTP sending through Nodemailer, plus the error classification the worker relies on.
import nodemailer, { type SentMessageInfo, type Transporter } from 'nodemailer';
import { decryptSecret } from './crypto.js';

export interface SmtpSender {
  id: string;
  email: string;
  displayName: string;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPassEnc: string;
  updatedAt: Date;
}

function createTransport(host: string, port: number, user: string, pass: string): Transporter {
  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465, // implicit TLS on 465; STARTTLS upgrade on 587
    auth: { user, pass },
    pool: true, // reuse connections across jobs for the same sender
    maxConnections: 2,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });
}

// One pooled transporter per sender. The key includes updatedAt, so editing a sender's
// credentials naturally creates a fresh transporter.
const transporters = new Map<string, { key: string; transporter: Transporter }>();

export function getTransporter(sender: SmtpSender): Transporter {
  const key = `${sender.id}:${sender.updatedAt.getTime()}`;
  const cached = transporters.get(sender.id);
  if (cached?.key === key) return cached.transporter;
  cached?.transporter.close();
  const transporter = createTransport(
    sender.smtpHost,
    sender.smtpPort,
    sender.smtpUser,
    decryptSecret(sender.smtpPassEnc),
  );
  transporters.set(sender.id, { key, transporter });
  return transporter;
}

export function closeTransporters(): void {
  for (const { transporter } of transporters.values()) transporter.close();
  transporters.clear();
}

/** Checks credentials by connecting and authenticating; sends nothing. */
export async function verifySmtpCredentials(
  host: string,
  port: number,
  user: string,
  pass: string,
): Promise<void> {
  const t = createTransport(host, port, user, pass);
  try {
    await t.verify();
  } finally {
    t.close();
  }
}

export interface OutgoingEmail {
  idempotencyKey: string;
  emailId: string;
  recipient: string;
  subject: string;
  body: string;
}

export async function sendViaSmtp(
  sender: SmtpSender,
  email: OutgoingEmail,
): Promise<{ messageId: string; previewUrl: string | null }> {
  const info: SentMessageInfo = await getTransporter(sender).sendMail({
    from: { name: sender.displayName, address: sender.email },
    to: email.recipient,
    subject: email.subject,
    text: email.body,
    // Deterministic Message-ID: if a duplicate ever slipped through, mail systems that
    // de-duplicate by Message-ID (e.g. Gmail) would show it once.
    messageId: `<${email.idempotencyKey}@reachinbox.local>`,
    headers: { 'X-ReachInbox-Email-Id': email.emailId },
  });
  const preview = nodemailer.getTestMessageUrl(info);
  return { messageId: info.messageId, previewUrl: typeof preview === 'string' ? preview : null };
}

// ─────────────────────────────────────────────────────────────
// Error classification
//
//   transient  — the message was definitely NOT accepted; retrying is safe
//                (connect/auth-stage network errors, 4xx "try again later")
//   permanent  — retrying won't help (5xx: bad recipient, rejected sender, auth failure)
//   ambiguous  — the connection died after the message body was sent but before the
//                server's final reply. The server MAY have accepted it. Retrying risks a
//                duplicate, so we stop and record "outcome unknown".
// ─────────────────────────────────────────────────────────────

export type SmtpFailureKind = 'transient' | 'permanent' | 'ambiguous';

interface NodemailerError extends Error {
  code?: string;
  responseCode?: number;
  command?: string;
}

const PERMANENT_CODES = new Set(['EAUTH', 'EENVELOPE', 'EMESSAGE']);

export function classifySmtpError(err: unknown): { kind: SmtpFailureKind; message: string } {
  const e = err as NodemailerError;
  const message = (e?.message ?? String(err)).slice(0, 500);
  const code = e?.code;
  const responseCode = typeof e?.responseCode === 'number' ? e.responseCode : undefined;

  // The server answered: its reply code says whether to retry.
  if (responseCode !== undefined) {
    if (responseCode >= 500) return { kind: 'permanent', message };
    if (responseCode >= 400) return { kind: 'transient', message };
  }
  if (code && PERMANENT_CODES.has(code)) return { kind: 'permanent', message };

  // No reply code: a network-level failure. Where did it happen?
  if (e?.command === 'DATA' || e?.command === 'MESSAGE') {
    return { kind: 'ambiguous', message };
  }
  return { kind: 'transient', message };
}
