import 'dotenv/config';
import { buildApp } from './app.js';
import { readConfig } from './config/env.js';

const config = readConfig();
const app = await buildApp({ config });

process.on('unhandledRejection', (reason) => {
  app.log.error({ reason }, 'unhandled promise rejection');
});
process.on('uncaughtExceptionMonitor', (error, origin) => {
  app.log.fatal({ err: error, origin }, 'uncaught exception');
});

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, 'shutting down');
  // Exit before Railway's 15s drainingSeconds runs out if something hangs.
  setTimeout(() => { app.log.error('shutdown timed out'); process.exit(1); }, 12_000).unref();
  try {
    await app.close(); // HTTP server, then worker, queue, Redis and Postgres (see app.ts)
    app.log.info('shutdown complete');
    process.exit(0);
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

try {
  await app.listen({ host: '0.0.0.0', port: config.PORT });
} catch (error) {
  app.log.error(error);
  process.exitCode = 1;
}
