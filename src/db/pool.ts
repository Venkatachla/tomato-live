import { Pool } from 'pg';

export function createPool({ DATABASE_URL, DATABASE_SSL }: { DATABASE_URL: string; DATABASE_SSL: boolean }): Pool {
  // DATABASE_SSL encrypts the connection but does not verify the server certificate.
  return new Pool({ connectionString: DATABASE_URL, ...(DATABASE_SSL ? { ssl: { rejectUnauthorized: false } } : {}) });
}
