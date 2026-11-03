// A real SMTP server for tests (smtp-server, by the Nodemailer authors).
// The worker talks actual SMTP to it; tests can inject failures at specific protocol stages.
import { SMTPServer, type SMTPServerSession } from 'smtp-server';

export interface ReceivedMessage {
  from: string;
  to: string[];
  raw: string;
  messageId: string | null;
  /** When the message started arriving (DATA) — i.e. when the worker began sending it. */
  startedAt: number;
  receivedAt: number;
}

type Stage = 'mail' | 'rcpt' | 'data';
interface Fault {
  stage: Stage;
  code: number;
  message: string;
  times: number; // Infinity = always
}

export class TestSmtpServer {
  readonly messages: ReceivedMessage[] = [];
  private faults: Fault[] = [];
  private dataDelayMs = 0;
  private server: SMTPServer;

  constructor(readonly port: number) {
    this.server = new SMTPServer({
      authOptional: true,
      allowInsecureAuth: true, // plain TCP in tests; Ethereal uses STARTTLS in real use
      disabledCommands: ['STARTTLS'],
      logger: false,
      onAuth: (auth, _session, cb) =>
        auth.password === 'wrong-password'
          ? cb(new Error('Invalid credentials'))
          : cb(null, { user: auth.username }),
      onMailFrom: (_addr, _session, cb) => cb(this.takeFault('mail')),
      onRcptTo: (_addr, _session, cb) => cb(this.takeFault('rcpt')),
      onData: (stream, session, cb) => this.onData(stream, session, cb),
    });
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, '127.0.0.1', () => resolve());
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  reset(): void {
    this.messages.length = 0;
    this.faults = [];
    this.dataDelayMs = 0;
    this.active = 0;
    this.maxActive = 0;
  }

  /** Messages being received at the same moment (= SMTP sends in flight). */
  active = 0;
  maxActive = 0;

  /** Reply with an SMTP error at `stage` for the next `times` messages. */
  failNext(stage: Stage, code: number, times = 1, message = `Injected ${code} at ${stage}`): void {
    this.faults.push({ stage, code, message, times });
  }

  /** Delay the final reply to DATA (simulates a slow server). */
  delayData(ms: number): void {
    this.dataDelayMs = ms;
  }

  private takeFault(stage: Stage): Error | null | undefined {
    const fault = this.faults.find((f) => f.stage === stage && f.times > 0);
    if (!fault) return undefined;
    fault.times--;
    return Object.assign(new Error(fault.message), { responseCode: fault.code });
  }

  private onData(
    stream: NodeJS.ReadableStream,
    session: SMTPServerSession,
    cb: (err?: Error | null) => void,
  ): void {
    const chunks: Buffer[] = [];
    const startedAt = Date.now();
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    stream.on('data', (c: Buffer) => chunks.push(c));
    stream.on('end', () => {
      const fault = this.takeFault('data');
      const finish = () => {
        this.active--;
        if (fault) return cb(fault);
        const raw = Buffer.concat(chunks).toString('utf8');
        this.messages.push({
          from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
          to: session.envelope.rcptTo.map((r) => r.address),
          raw,
          messageId: /^Message-ID:\s*(.+)$/im.exec(raw)?.[1]?.trim() ?? null,
          startedAt,
          receivedAt: Date.now(),
        });
        cb();
      };
      if (this.dataDelayMs > 0) setTimeout(finish, this.dataDelayMs);
      else finish();
    });
  }
}
