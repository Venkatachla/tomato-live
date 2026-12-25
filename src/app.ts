import Fastify, { type FastifyInstance } from 'fastify';
import type { FastifyError } from '@fastify/error';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import jwt from '@fastify/jwt';
import type { EventEmitter } from 'node:events';
import { readConfig, type AppConfig } from './config/env.js';
import { Pool } from 'pg';
import { registerAuthRoutes } from './routes/auth.js';
import { registerEvalRoutes } from './routes/eval.js';
import { registerOrderRoutes } from './routes/orders.js';
import { registerPaymentRoutes } from './routes/payments.js';
import { Redis } from 'ioredis';
import { Queue, Worker } from 'bullmq';
import { registerRiderRoutes } from './routes/riders.js';
import { processDispatchJob } from './dispatch/engine.js';
import { registerSupportRoutes } from './routes/support.js';

export type BuildAppOptions = {
  config?: AppConfig;
  logger?: boolean;
};

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const config = options.config ?? readConfig();
  const app = Fastify({ logger: options.logger ?? config.NODE_ENV !== 'test' });
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    if (request.url === '/api/payments/webhook') {
      (request as typeof request & { rawBody?: Buffer }).rawBody = body as Buffer;
    }
    const raw = (body as Buffer).toString('utf8');
    if (!raw.trim()) { done(null, {}); return; }
    try { done(null, JSON.parse(raw)); } catch {
      const error = new Error('Malformed JSON request body') as Error & { statusCode: number; code: string };
      error.statusCode = 400;
      error.code = 'INVALID_JSON';
      done(error, undefined);
    }
  });

  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live API', version: '0.1.0' },
      tags: [
        { name: 'auth' }, { name: 'eval' }, { name: 'orders' }, { name: 'payments' },
        { name: 'riders' }, { name: 'dispatch' }, { name: 'tracking' }, { name: 'support' },
      ],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(jwt, { secret: config.JWT_SECRET });
  const pool = new Pool({ connectionString: config.DATABASE_URL });
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  const subscriber = redis.duplicate({ maxRetriesPerRequest: null });
  const queue = new Queue('dispatch', { connection: redis });
  const worker = new Worker('dispatch', async job => processDispatchJob(pool, redis, queue, job, 5000), { connection: redis });
  // Log only the message: Redis error objects can carry the AUTH arguments, including the password.
  const sources: Record<string, EventEmitter> = { redis, subscriber, queue, worker };
  for (const [name, source] of Object.entries(sources)) {
    source.on('error', (error: Error) => app.log.error({ source: name }, error.message));
  }
  app.addHook('onClose', async () => { await worker.close(); await queue.close(); await subscriber.quit(); await redis.quit(); await pool.end(); });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const statusCode = error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    if (statusCode === 500) request.log.error({ message: error.message, stack: error.stack }, 'request failed');
    else request.log.error(error);
    void reply.status(statusCode).send({
      error: {
        code: statusCode === 500 ? 'INTERNAL_ERROR' : (error as FastifyError & { code?: string }).code === 'INVALID_JSON' ? 'INVALID_JSON' : 'REQUEST_ERROR',
        message: statusCode === 500 ? 'An unexpected error occurred' : error.message,
      },
    });
  });

  app.get('/health', async (_request, reply) => {
    const check = async (probe: () => Promise<unknown>) => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error('timeout')), 2000); });
      try { await Promise.race([probe(), timeout]); return 'ok'; } catch { return 'error'; } finally { clearTimeout(timer); }
    };
    const [database, cache] = await Promise.all([check(() => pool.query('SELECT 1')), check(() => redis.ping())]);
    const healthy = database === 'ok' && cache === 'ok';
    return reply.code(healthy ? 200 : 503).send({ status: healthy ? 'ok' : 'error', database, redis: cache });
  });

  await registerAuthRoutes(app, pool);
  await registerEvalRoutes(app, pool, config.EVAL_ENABLED);
  await registerOrderRoutes(app, pool, queue, redis);
  await registerPaymentRoutes(app, pool, config.PAYMENT_WEBHOOK_SECRET);
  await registerRiderRoutes(app, pool, redis, subscriber);
  await registerSupportRoutes(app, pool, redis);
  app.decorate('dispatchQueue', queue);

  return app;
}
