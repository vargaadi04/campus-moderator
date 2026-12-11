import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

export interface User {
  id: string;
  email: string;
  createdAt: Date;
}

export interface UserRepository {
  create(email: string, passwordHash: string): Promise<User | undefined>;
  findCredentials(email: string): Promise<{ id: string; passwordHash: string } | undefined>;
}

export function postgresUsers(pool: Pool): UserRepository {
  return {
    async create(email, passwordHash) {
      const result = await pool.query<User>(
        `INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)
         ON CONFLICT (email) DO NOTHING RETURNING id, email, created_at AS "createdAt"`,
        [randomUUID(), email, passwordHash],
      );
      return result.rows[0];
    },
    async findCredentials(email) {
      const result = await pool.query<{ id: string; passwordHash: string }>(
        'SELECT id, password_hash AS "passwordHash" FROM users WHERE email = $1',
        [email],
      );
      return result.rows[0];
    },
  };
}
