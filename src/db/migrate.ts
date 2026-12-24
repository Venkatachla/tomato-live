import 'dotenv/config';
import { readFile, readdir } from 'node:fs/promises';
import { Pool } from 'pg';
import { readConfig } from '../config/env.js';

const pool = new Pool({ connectionString: readConfig().DATABASE_URL });
try {
  let directory = new URL('./migrations/', import.meta.url);
  try { await readdir(directory); } catch { directory = new URL('../../src/db/migrations/', import.meta.url); }
  for (const file of (await readdir(directory)).filter(x => x.endsWith('.sql')).sort()) {
    await pool.query(await readFile(new URL(file, directory), 'utf8'));
    console.log(`Applied migration ${file}`);
  }
} finally { await pool.end(); }
