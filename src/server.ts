import 'dotenv/config';
import { buildApp } from './app.js';
import { readConfig } from './config/env.js';

const config = readConfig();
const app = await buildApp({ config });

process.on('unhandledRejection', (reason) => {
  app.log.error({ reason: reason instanceof Error ? reason.message : String(reason) }, 'unhandled promise rejection');
});
process.on('uncaughtExceptionMonitor', (error, origin) => {
  app.log.fatal({ err: error, origin }, 'uncaught exception');
});

try {
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (error) {
  app.log.error(error);
  process.exitCode = 1;
}
