// Standalone SMTP sink for live multi-process tests: logs every received message as a JSON line.
// Usage: [SINK_DATA_DELAY_MS=3000] tsx src/test/smtp-sink.ts <port> <outfile>
import { appendFileSync } from 'node:fs';
import { TestSmtpServer } from './smtp-server.js';

const [port = '2526', out = 'smtp-sink.log'] = process.argv.slice(2);
const server = new TestSmtpServer(Number(port));
if (process.env.SINK_DATA_DELAY_MS) server.delayData(Number(process.env.SINK_DATA_DELAY_MS));
const push = server.messages.push.bind(server.messages);
server.messages.push = (...msgs) => {
  for (const m of msgs)
    appendFileSync(out, JSON.stringify({ to: m.to, messageId: m.messageId }) + '\n');
  return push(...msgs);
};
await server.start();
console.log(`smtp sink listening on ${port}`);
