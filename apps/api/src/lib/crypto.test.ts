import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, sha256 } from './crypto.js';

describe('secret encryption (AES-256-GCM)', () => {
  it('round-trips a value', () => {
    expect(decryptSecret(encryptSecret('xoxb-slack-token'))).toBe('xoxb-slack-token');
  });

  it('produces different ciphertext each time (random IV)', () => {
    expect(encryptSecret('same')).not.toBe(encryptSecret('same'));
  });

  it('rejects tampered ciphertext', () => {
    const parts = encryptSecret('secret').split('.');
    const ct = Buffer.from(parts[3]!, 'base64url');
    ct[0] = ct[0]! ^ 0xff; // flip bits
    parts[3] = ct.toString('base64url');
    expect(() => decryptSecret(parts.join('.'))).toThrow();
  });

  it('rejects malformed input', () => {
    expect(() => decryptSecret('not-encrypted')).toThrow('Malformed');
  });

  it('sha256 is deterministic', () => {
    expect(sha256('a:b')).toBe(sha256('a:b'));
    expect(sha256('a:b')).toHaveLength(64);
  });
});
