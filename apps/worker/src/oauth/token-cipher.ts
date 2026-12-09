import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * AES-256-GCM for OAuth tokens at rest. A database dump alone does not give anyone access to a
 * user's YouTube account: the key lives only in the environment (SSM in production).
 *
 * Stored as `v1.<iv>.<ciphertext+tag>` (base64url). The version prefix leaves room for key
 * rotation. `context` is bound as additional authenticated data (user id, provider, token kind),
 * so a ciphertext copied into another user's row fails to decrypt instead of granting access.
 */
export class TokenCipher {
  private readonly key: Buffer;

  constructor(base64Key: string) {
    this.key = Buffer.from(base64Key, 'base64');
    if (this.key.length !== 32) {
      throw new Error('TOKEN_ENCRYPTION_KEY must be 32 bytes, base64 encoded');
    }
  }

  encrypt(plaintext: string, context: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(context));
    const body = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return [VERSION, iv.toString('base64url'), body.toString('base64url')].join('.');
  }

  /** Throws when the value was tampered with, belongs to another context, or used another key */
  decrypt(stored: string, context: string): string {
    const [version, ivPart, bodyPart] = stored.split('.');
    if (version !== VERSION || !ivPart || !bodyPart) throw new Error('unknown token format');
    const iv = Buffer.from(ivPart, 'base64url');
    const body = Buffer.from(bodyPart, 'base64url');
    if (iv.length !== IV_BYTES || body.length < TAG_BYTES) throw new Error('unknown token format');
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
    return Buffer.concat([
      decipher.update(body.subarray(0, body.length - TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
  }
}

/** The AAD for one token: a token only decrypts in the row and slot it was written for */
export const tokenContext = (userId: string, provider: string, kind: 'access' | 'refresh') =>
  `${userId}:${provider}:${kind}`;
