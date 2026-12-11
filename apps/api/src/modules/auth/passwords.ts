import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const parameters = { N: 32768, r: 8, p: 3, maxmem: 40 * 1024 * 1024 };
const keyLength = 32;
const saltLength = 16;
const scheme = 'scrypt-v1';

function derive(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, keyLength, parameters, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export interface Passwords {
  hash(password: string): Promise<string>;
  verify(password: string, stored: string | undefined): Promise<boolean>;
}

export const passwords: Passwords = {
  async hash(password) {
    const salt = randomBytes(saltLength);
    const key = await derive(password, salt);
    return [scheme, salt.toString('hex'), key.toString('hex')].join('$');
  },
  async verify(password, stored) {
    const [format, saltHex, keyHex] = stored?.split('$') ?? [];
    const valid =
      format === scheme &&
      saltHex !== undefined &&
      keyHex !== undefined &&
      /^[a-f0-9]{32}$/.test(saltHex) &&
      /^[a-f0-9]{64}$/.test(keyHex);
    const salt = valid ? Buffer.from(saltHex, 'hex') : Buffer.alloc(saltLength);
    const expected = valid ? Buffer.from(keyHex, 'hex') : Buffer.alloc(keyLength);
    const actual = await derive(password, salt);
    return timingSafeEqual(actual, expected) && valid;
  },
};
