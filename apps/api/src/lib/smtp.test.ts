import { describe, expect, it } from 'vitest';
import { classifySmtpError } from './smtp.js';

const err = (props: Record<string, unknown>) => Object.assign(new Error('boom'), props);

describe('classifySmtpError', () => {
  it.each([
    [{ responseCode: 421, command: 'MAIL FROM' }, 'transient'], // server busy
    [{ responseCode: 451, command: 'DATA' }, 'transient'], // 4xx after DATA = not accepted
    [{ responseCode: 550, command: 'RCPT TO' }, 'permanent'], // mailbox unavailable
    [{ responseCode: 535, code: 'EAUTH' }, 'permanent'], // bad credentials
    [{ code: 'EAUTH' }, 'permanent'],
    [{ code: 'EENVELOPE' }, 'permanent'],
    [{ code: 'ECONNECTION', command: 'CONN' }, 'transient'], // couldn't connect
    [{ code: 'ETIMEDOUT', command: 'CONN' }, 'transient'],
    [{ code: 'ESOCKET', command: 'RCPT TO' }, 'transient'], // before the body was sent
    [{ code: 'ESOCKET', command: 'DATA' }, 'ambiguous'], // body sent, no final reply
    [{ code: 'ETIMEDOUT', command: 'DATA' }, 'ambiguous'],
    [{}, 'transient'], // unknown → bounded by max attempts
  ])('%j → %s', (props, kind) => {
    expect(classifySmtpError(err(props)).kind).toBe(kind);
  });
});
