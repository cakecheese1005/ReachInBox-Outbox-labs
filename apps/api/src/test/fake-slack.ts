// Local stand-in for slack.com used ONLY by tests (SLACK_API_BASE_URL points here in
// vitest.config.ts). It speaks the same HTTP contract as the real Web API: form-encoded
// oauth.v2.access with Basic auth, JSON chat.postMessage with a Bearer token, HTTP 429 with
// Retry-After, `{ ok:false, error }` bodies, and incoming webhooks answering plain "ok".
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface RecordedCall {
  method: string;
  token: string | null;
  body: Record<string, unknown>;
}

type Scripted =
  | { status: 200; body: Record<string, unknown> }
  | { status: 429; retryAfter: number }
  | { status: 500 }
  | { status: 404; text: string };

export const FAKE_SLACK = {
  clientId: 'test-slack-client',
  clientSecret: 'test-slack-secret',
  goodCode: 'good-oauth-code',
  teamId: 'T0TEST',
  teamName: 'Test Workspace',
  channelId: 'C0ALERTS',
  channelName: '#alerts',
};

export class FakeSlack {
  readonly calls: RecordedCall[] = [];
  private postScript: Scripted[] = [];
  private webhookScript: Scripted[] = [];
  private tokenSeq = 0;
  private server: Server;

  constructor(readonly port: number) {
    this.server = createServer((req, res) => void this.handle(req, res));
  }

  start(): Promise<void> {
    return new Promise((r) => this.server.listen(this.port, '127.0.0.1', () => r()));
  }
  stop(): Promise<void> {
    return new Promise((r) => {
      this.server.closeAllConnections();
      this.server.close(() => r());
    });
  }
  reset(): void {
    this.calls.length = 0;
    this.postScript = [];
    this.webhookScript = [];
  }

  /** Next chat.postMessage responses, in order; afterwards: success. */
  scriptPostMessage(...responses: Scripted[]): void {
    this.postScript.push(...responses);
  }
  scriptWebhook(...responses: Scripted[]): void {
    this.webhookScript.push(...responses);
  }

  callsTo(method: string): RecordedCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await new Promise<string>((resolve) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => resolve(data));
    });
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`);
    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const body: Record<string, unknown> = (req.headers['content-type'] ?? '').includes('json')
      ? (JSON.parse(raw || '{}') as Record<string, unknown>)
      : Object.fromEntries(new URLSearchParams(raw));

    const method = url.pathname.startsWith('/webhook/')
      ? 'webhook'
      : url.pathname.replace(/^\/api\//, '');
    this.calls.push({ method, token, body });

    const send = (r: Scripted) => {
      if (r.status === 429) {
        res.writeHead(429, { 'retry-after': String(r.retryAfter) }).end();
      } else if (r.status === 500) {
        res.writeHead(500).end('server error');
      } else if (r.status === 404) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end(r.text);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(r.body));
      }
    };

    switch (method) {
      case 'oauth.v2.access': {
        const expected = `Basic ${Buffer.from(`${FAKE_SLACK.clientId}:${FAKE_SLACK.clientSecret}`).toString('base64')}`;
        if (auth !== expected)
          return send({ status: 200, body: { ok: false, error: 'invalid_client_id' } });
        if (body.code !== FAKE_SLACK.goodCode)
          return send({ status: 200, body: { ok: false, error: 'invalid_code' } });
        this.tokenSeq++;
        return send({
          status: 200,
          body: {
            ok: true,
            access_token: `xoxb-fake-${this.tokenSeq}`,
            token_type: 'bot',
            scope: 'chat:write,chat:write.public,incoming-webhook',
            bot_user_id: 'U0BOT',
            team: { id: FAKE_SLACK.teamId, name: FAKE_SLACK.teamName },
            incoming_webhook: {
              channel: FAKE_SLACK.channelName,
              channel_id: FAKE_SLACK.channelId,
              url: `http://127.0.0.1:${this.port}/webhook/${FAKE_SLACK.teamId}`,
            },
          },
        });
      }
      case 'chat.postMessage': {
        if (!token) return send({ status: 200, body: { ok: false, error: 'not_authed' } });
        const scripted = this.postScript.shift();
        if (scripted) return send(scripted);
        return send({
          status: 200,
          body: { ok: true, channel: body.channel, ts: `${Date.now()}.000100` },
        });
      }
      case 'auth.revoke':
        return send({ status: 200, body: { ok: true, revoked: true } });
      case 'webhook': {
        const scripted = this.webhookScript.shift();
        if (scripted) return send(scripted);
        res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
        return;
      }
      default:
        return send({ status: 200, body: { ok: false, error: 'unknown_method' } });
    }
  }
}
