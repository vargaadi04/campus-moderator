import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { makePool } from './database.js';
import { transaction } from './database.js';

const migrations = new URL('../../../migrations/', import.meta.url);

export async function migrate(pool: Pool): Promise<string[]> {
  const files = (await readdir(migrations))
    .filter((file) => /^\d{3}_[a-z_]+\.sql$/.test(file))
    .sort();
  if (!files.length) throw new Error('No database migrations found');
  return transaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(610351241)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
    const known = new Set(applied.rows.map((row) => row.name));
    const executed: string[] = [];
    for (const file of files) {
      if (known.has(file)) continue;
      await client.query(await readFile(new URL(file, migrations), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      executed.push(file);
    }
    return executed;
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is required');
    process.exitCode = 1;
  } else {
    const pool = makePool(url);
    try {
      const applied = await migrate(pool);
      console.log(
        applied.length ? `Applied migrations: ${applied.join(', ')}` : 'Database is up to date',
      );
    } catch {
      console.error('Database migration failed');
      process.exitCode = 1;
    } finally {
      await pool.end();
    }
  }
}
