import 'dotenv/config';
import { readFile, readdir } from 'node:fs/promises';
import { readDatabaseConfig } from '../config/env.js';
import { createPool } from './pool.js';

const directory = new URL('./migrations/', import.meta.url);
const pool = createPool(readDatabaseConfig());
try {
  const files = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
  if (!files.length) throw new Error(`No migrations found in ${directory.pathname}`);
  const client = await pool.connect();
  try {
    // Held until the connection closes, so two deploys cannot migrate at once.
    await client.query("SELECT pg_advisory_lock(hashtext('tomato-live:migrations'))");
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const applied = new Set((await client.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((row) => row.name));
    for (const file of files) {
      if (applied.has(file)) { console.log(`Skipped migration ${file} (already applied)`); continue; }
      try {
        await client.query('BEGIN');
        await client.query(await readFile(new URL(file, directory), 'utf8'));
        await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [file]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed`, { cause: error });
      }
      console.log(`Applied migration ${file}`);
    }
  } finally { client.release(true); }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally { await pool.end(); }
