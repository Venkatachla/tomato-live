import Fastify, { type FastifyInstance } from 'fastify';
import type { FastifyError } from '@fastify/error';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import jwt from '@fastify/jwt';
import { readConfig, type AppConfig } from './config/env.js';
import { Pool } from 'pg';
import { registerAuthRoutes } from './routes/auth.js';
import { registerEvalRoutes } from './routes/eval.js';
import { registerOrderRoutes } from './routes/orders.js';

export type BuildAppOptions = {
  config?: AppConfig;
  logger?: boolean;
};

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const config = options.config ?? readConfig();
  const app = Fastify({ logger: options.logger ?? config.NODE_ENV !== 'test' });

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
  app.addHook('onClose', async () => { await pool.end(); });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    request.log.error(error);
    const statusCode = error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    void reply.status(statusCode).send({
      error: {
        code: statusCode === 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR',
        message: statusCode === 500 ? 'An unexpected error occurred' : error.message,
      },
    });
  });

  await registerAuthRoutes(app, pool);
  await registerEvalRoutes(app, pool, config.EVAL_ENABLED);
  await registerOrderRoutes(app, pool);

  return app;
}
