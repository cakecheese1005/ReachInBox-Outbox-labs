// Standalone fake Slack for live multi-process runs. Usage: tsx src/test/fake-slack-server.ts <port> <logfile>
import { appendFileSync } from 'node:fs';
import { FakeSlack } from './fake-slack.js';

const [port = '2599', out = 'fake-slack.log'] = process.argv.slice(2);
const slack = new FakeSlack(Number(port));
const push = slack.calls.push.bind(slack.calls);
slack.calls.push = (...calls) => {
  for (const c of calls)
    appendFileSync(out, JSON.stringify({ method: c.method, text: c.body.text ?? null }) + '\n');
  return push(...calls);
};
await slack.start();
console.log(`fake slack on ${port}`);
