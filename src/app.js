/** Aplicação Express: healthcheck público e rotas de sessão protegidas. */
const express = require('express');
const cors = require('cors');

const logger = require('./utils/logger');
const config = require('./config');
const { ping: redisPing } = require('./utils/redis');
const { getDLQSize } = require('./utils/webhook');
const { HttpError } = require('./utils/httpError');
const { apiKeyAuth, hasValidKey } = require('./middleware/auth');
const sessionRoutes = require('./routes/session');
const sessionManager = require('./services/sessionManager');
const notify = require('./services/notify/manager');
const { version } = require('../package.json');

const mb = (bytes) => Math.round((bytes / 1048576) * 10) / 10;

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors());

  // Público só o ok (é o que o Railway consulta); os detalhes pedem a chave
  app.get('/health', async (req, res) => {
    const redisOk = await redisPing();
    if (!hasValidKey(req)) return res.status(redisOk ? 200 : 503).json({ ok: redisOk });
    const { rss, heapUsed, external } = process.memoryUsage();
    return res.status(redisOk ? 200 : 503).json({
      ok: redisOk,
      redis: redisOk ? 'connected' : 'down',
      sessions: sessionManager.countByStatus(),
      notifySessions: notify.counts(),
      maxSessions: config.maxSessionsPerInstance,
      memoryMb: { rss: mb(rss), heapUsed: mb(heapUsed), external: mb(external) },
      dlqSize: redisOk ? await getDLQSize() : null,
      uptime: process.uptime(),
      version,
    });
  });

  // A chave é conferida antes do corpo: ninguém de fora faz o servidor ler 32 MB
  app.use('/session', apiKeyAuth, express.json({ limit: '32mb' }), sessionRoutes);

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
    }
    // O texto do erro de JSON traz um pedaço do corpo: não vai para o log
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'invalid_json', message: 'Corpo JSON inválido' });
    }
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'body_too_large', message: 'Corpo grande demais' });
    }
    logger.error({ err: err.message, stack: err.stack }, 'Erro não tratado');
    return res.status(500).json({ error: 'internal_error', message: 'Erro interno' });
  });

  return app;
}

module.exports = { createApp };
