import { describe, expect, it } from 'vitest';
import { TokenCipher, tokenContext } from './token-cipher.js';

const key = Buffer.alloc(32, 1).toString('base64');
const ctx = tokenContext('user-1', 'google', 'refresh');

describe('TokenCipher', () => {
  const cipher = new TokenCipher(key);

  it('round-trips a token, with a fresh IV every time', () => {
    const a = cipher.encrypt('1//refresh-token', ctx);
    const b = cipher.encrypt('1//refresh-token', ctx);
    expect(a).toMatch(/^v1\.[\w-]+\.[\w-]+$/);
    expect(a).not.toBe(b);
    expect(cipher.decrypt(a, ctx)).toBe('1//refresh-token');
  });

  it('refuses a ciphertext moved to another user or token slot', () => {
    const stored = cipher.encrypt('secret', ctx);
    expect(() => cipher.decrypt(stored, tokenContext('user-2', 'google', 'refresh'))).toThrow();
    expect(() => cipher.decrypt(stored, tokenContext('user-1', 'google', 'access'))).toThrow();
  });

  it('refuses a tampered ciphertext and another key', () => {
    const stored = cipher.encrypt('secret', ctx);
    const [v, iv, body] = stored.split('.');
    const flipped = Buffer.from(body!, 'base64url');
    flipped[0]! ^= 1;
    expect(() => cipher.decrypt(`${v}.${iv}.${flipped.toString('base64url')}`, ctx)).toThrow();
    const other = new TokenCipher(Buffer.alloc(32, 2).toString('base64'));
    expect(() => other.decrypt(stored, ctx)).toThrow();
  });

  it('only accepts a 32-byte key', () => {
    expect(() => new TokenCipher(Buffer.alloc(16).toString('base64'))).toThrow(/32 bytes/);
  });
});
