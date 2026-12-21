import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { readConfig } from '../config/env.js';

const pool = new Pool({ connectionString: readConfig().DATABASE_URL });
try {
  const sqlUrl = new URL('../../src/db/migrations/001_users.sql', import.meta.url);
  const builtSqlUrl = new URL('./migrations/001_users.sql', import.meta.url);
  let sql: string;
  try { sql = await readFile(builtSqlUrl, 'utf8'); } catch { sql = await readFile(sqlUrl, 'utf8'); }
  await pool.query(sql);
  console.log('Applied migration 001_users.sql');
} finally { await pool.end(); }
