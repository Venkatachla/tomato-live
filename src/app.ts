import { setTimeout as delay } from 'node:timers/promises';
import Fastify, { type FastifyInstance } from 'fastify';
import type { FastifyError } from '@fastify/error';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import jwt from '@fastify/jwt';
import { readConfig, type AppConfig } from './config/env.js';
import { createPool } from './db/pool.js';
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
  const pool = createPool(config);
  // family: 0 resolves IPv4 and IPv6, which Railway private networking can require.
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null, family: 0 });
  const subscriber = redis.duplicate({ maxRetriesPerRequest: null });
  const queue = new Queue('dispatch', { connection: redis });
  const worker = new Worker('dispatch', async job => processDispatchJob(pool, redis, queue, job, 5000), { connection: redis });
  const logError = (source: string) => (error: Error) => app.log.error({ err: error }, `${source} error`);
  pool.on('error', logError('postgres'));
  redis.on('error', logError('redis'));
  subscriber.on('error', logError('redis subscriber'));
  queue.on('error', logError('dispatch queue'));
  worker.on('error', logError('dispatch worker'));
  worker.on('ready', () => app.log.info('dispatch worker ready'));
  app.addHook('onClose', async () => {
    // Closing a connection that is still opening raises EPIPE, so let startup finish first (2s cap if Redis is down).
    await Promise.race([Promise.all([worker.waitUntilReady(), queue.waitUntilReady(), subscriber.ping()]), delay(2000, undefined, { ref: false })]).catch(() => {});
    await worker.close(); await queue.close(); await subscriber.quit(); await redis.quit(); await pool.end();
  });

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

  app.get('/health', { schema: { hide: true } }, async (request, reply) => {
    let timer: NodeJS.Timeout | undefined;
    // With maxRetriesPerRequest: null a PING waits forever while Redis is down, hence the timeout.
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('health check timed out')), 2000); });
    try {
      await Promise.race([Promise.all([pool.query('SELECT 1'), redis.ping()]), timeout]);
      return { status: 'ok' };
    } catch (error) {
      request.log.error({ err: error }, 'health check failed');
      return reply.code(503).send({ status: 'unavailable' });
    } finally { clearTimeout(timer); }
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
