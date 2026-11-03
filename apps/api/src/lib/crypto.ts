// Encryption at rest for third-party secrets (Slack bot tokens, SMTP passwords).
//
// AES-256-GCM is authenticated encryption: decrypting tampered ciphertext throws instead of
// returning garbage. Each value gets a fresh random 12-byte IV, so encrypting the same token
// twice produces different ciphertext.
//
// Stored format (one string column):  v1.<iv>.<authTag>.<ciphertext>   (base64url parts)
// The version prefix leaves room for key rotation later.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { env } from '../config/env.js';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12; // NIST-recommended IV size for GCM
const VERSION = 'v1';

const key = Buffer.from(env.ENCRYPTION_KEY, 'base64');

export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv, tag, ciphertext]
    .map((p) => (typeof p === 'string' ? p : p.toString('base64url')))
    .join('.');
}

export function decryptSecret(payload: string): string {
  const [version, iv, tag, ciphertext] = payload.split('.');
  if (version !== VERSION || !iv || !tag || ciphertext === undefined) {
    throw new Error('Malformed encrypted value');
  }
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64url')),
    decipher.final(), // throws if the auth tag doesn't match
  ]).toString('utf8');
}

/** Hex SHA-256. Used for deterministic idempotency keys. */
export function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}
