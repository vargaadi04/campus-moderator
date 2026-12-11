import { z } from 'zod';
import { AppError } from '../../shared/errors.js';
import type { UserRepository } from '../users/repository.js';
import type { Passwords } from './passwords.js';

const emailAddress = z.email();

export class AuthService {
  constructor(
    private readonly users: UserRepository,
    private readonly passwords: Passwords,
  ) {}

  async register(email: string, password: string) {
    const normalized = email.trim().toLowerCase();
    if (!emailAddress.safeParse(normalized).success) {
      throw new AppError(400, 'INVALID_REQUEST', 'Invalid email address');
    }
    const user = await this.users.create(normalized, await this.passwords.hash(password));
    if (!user) throw new AppError(409, 'EMAIL_ALREADY_REGISTERED', 'Email is already registered');
    return user;
  }

  async authenticate(email: string, password: string) {
    const normalized = email.trim().toLowerCase();
    const user = emailAddress.safeParse(normalized).success
      ? await this.users.findCredentials(normalized)
      : undefined;
    const matches = await this.passwords.verify(password, user?.passwordHash);
    if (!matches || !user) throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid credentials');
    return user.id;
  }
}
