import { buildApp } from './app.js';
import { config } from './config.js';
import { startMaintenance } from './maintenance.js';

const app = await buildApp();
await app.realtime.start();
const stopMaintenance = process.env.DISABLE_MAINTENANCE === '1' ? () => {} : startMaintenance(app.pool, app.log);

await app.listen({ port: config.port, host: config.host });

let closing = false;
async function shutdown(sig) {
  if (closing) return;
  closing = true;
  app.log.info(`${sig} reçu : arrêt propre`);
  stopMaintenance();
  await app.close();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => app.log.error(e, 'unhandledRejection'));
