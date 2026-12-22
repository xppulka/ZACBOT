/** Entrypoint: sobe o HTTP, restaura as sessões e cuida do desligamento. */
const config = require('./config');
const logger = require('./utils/logger');
const { redis } = require('./utils/redis');
const { createApp } = require('./app');
const sessionManager = require('./services/sessionManager');
const notify = require('./services/notify/manager');
const { cleanupLegacy } = require('./services/legacyCleanup');

const server = createApp().listen(config.port, async () => {
  logger.info({ port: config.port }, 'Servidor no ar');
  if (config.legacyCleanup) {
    await cleanupLegacy({ erase: config.legacyCleanup === 'apagar' }).then(
      (report) => logger.info(report, 'Limpeza do modo com webhook'),
      (err) => logger.error({ err: err.message }, 'Falha na limpeza')
    );
  }
  // Em paralelo: um modo não espera a restauração do outro
  const results = await Promise.allSettled([
    notify.startMaintenance(),
    sessionManager.restoreAllSessions(),
  ]);
  for (const r of results) {
    if (r.status === 'rejected') logger.error({ err: r.reason.message }, 'Falha ao restaurar sessões');
  }
});

let stopping = false;
async function gracefulShutdown(signal) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'Encerrando');
  const closed = new Promise((resolve) => { server.close(resolve); });
  await Promise.allSettled([notify.shutdown(), sessionManager.shutdownAll()]);
  server.closeIdleConnections();
  await Promise.race([closed, new Promise((r) => { setTimeout(r, 2000); })]);
  await redis.quit().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  logger.error({ reason: String(reason) }, 'Unhandled promise rejection');
});
