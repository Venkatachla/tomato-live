import Fastify, { type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import jwt from '@fastify/jwt';
import { readConfig, type AppConfig } from './config/env.js';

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
        { name: 'auth' }, { name: 'orders' }, { name: 'payments' },
        { name: 'riders' }, { name: 'dispatch' }, { name: 'tracking' }, { name: 'support' },
      ],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(jwt, { secret: config.JWT_SECRET });

  app.setErrorHandler((error, request, reply) => {
    request.log.error(error);
    const statusCode = error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    void reply.status(statusCode).send({
      error: {
        code: statusCode === 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR',
        message: statusCode === 500 ? 'An unexpected error occurred' : error.message,
      },
    });
  });

  return app;
}
