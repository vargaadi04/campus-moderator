import { describe, expect, it, vi } from 'vitest';
import { passwords } from '../../src/modules/auth/passwords.js';
import { AuthService } from '../../src/modules/auth/service.js';
import type { UserRepository } from '../../src/modules/users/repository.js';

describe('password hashing', () => {
  it('uses a distinct salt per password and takes the same verification path for missing accounts', async () => {
    const password = 'a secure test password';
    const [first, second] = await Promise.all([passwords.hash(password), passwords.hash(password)]);
    expect(first).toMatch(/^scrypt-v1\$/);
    expect(first).not.toEqual(second);
    expect(first).not.toContain(password);
    await expect(passwords.verify(password, first)).resolves.toBe(true);
    await expect(passwords.verify('incorrect', first)).resolves.toBe(false);
    await expect(passwords.verify(password, undefined)).resolves.toBe(false);
    await expect(passwords.verify(password, 'invalid')).resolves.toBe(false);
  });
});

describe('AuthService', () => {
  const account = { id: 'id', email: 'student@example.com', createdAt: new Date() };
  const makeService = () => {
    const users = {
      create: vi.fn<UserRepository['create']>().mockResolvedValue(account),
      findCredentials: vi.fn<UserRepository['findCredentials']>(),
    };
    const hashing = { hash: vi.fn().mockResolvedValue('hash'), verify: vi.fn() };
    return { users, hashing, service: new AuthService(users, hashing) };
  };

  it('normalizes email before storing the password hash and handles a duplicate', async () => {
    const { users, service } = makeService();
    await expect(service.register(' Student@Example.com ', 'password')).resolves.toEqual(account);
    expect(users.create).toHaveBeenCalledWith(account.email, 'hash');
    users.create.mockResolvedValue(undefined);
    await expect(service.register(account.email, 'password')).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it('uses a single client error for an unknown account and an incorrect password', async () => {
    const { users, hashing, service } = makeService();
    hashing.verify.mockResolvedValue(false);
    await expect(service.authenticate(account.email, 'wrong')).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
    expect(hashing.verify).toHaveBeenCalledWith('wrong', undefined);
    users.findCredentials.mockResolvedValue({ id: account.id, passwordHash: 'hash' });
    await expect(service.authenticate(account.email, 'wrong')).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
    hashing.verify.mockResolvedValue(true);
    await expect(service.authenticate(' Student@Example.com ', 'right')).resolves.toBe(account.id);
    expect(hashing.verify).toHaveBeenLastCalledWith('right', 'hash');
  });
});
