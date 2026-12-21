import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { readConfig } from '../src/config/env.js';

const config = readConfig({
  NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '3000',
  DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
  REDIS_URL: 'redis://localhost:6379', JWT_SECRET: 'a'.repeat(40),
  PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test', EVAL_ENABLED: 'false',
});

describe('foundation', () => {
  it('serves the OpenAPI UI at /docs', async () => {
    const app = await buildApp({ config, logger: false });
    const response = await app.inject({ method: 'GET', url: '/docs' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    await app.close();
  });

  it('rejects unsafe JWT secrets during configuration parsing', () => {
    expect(() => readConfig({
      NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '3000',
      DATABASE_URL: 'postgres://localhost/db', REDIS_URL: 'redis://localhost',
      JWT_SECRET: 'short', PAYMENT_WEBHOOK_SECRET: 'test', EVAL_ENABLED: 'false',
    })).toThrow(/JWT_SECRET/);
  });
});
