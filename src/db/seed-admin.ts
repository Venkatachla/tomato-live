import 'dotenv/config';
import { Pool } from 'pg';
import { hashPassword } from '../auth.js';
import { readConfig } from '../config/env.js';

const email = process.env.ADMIN_EMAIL;
const password = process.env.ADMIN_PASSWORD;
if (!email || !password || password.length < 12) throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD (at least 12 characters)');
const pool = new Pool({ connectionString: readConfig().DATABASE_URL });
try {
  await pool.query('INSERT INTO users(email,password_hash,role) VALUES($1,$2,$3) ON CONFLICT (email) DO NOTHING', [email.toLowerCase(), await hashPassword(password), 'admin']);
  console.log('Admin account ensured');
} finally { await pool.end(); }
