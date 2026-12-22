/**
 * Carrega uma "instância" do servidor isolada das outras: módulos próprios,
 * Redis compartilhado e Baileys real apontado para o servidor de mentira.
 */
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'src') + path.sep;
const API_KEY = 'chave-de-teste';

const DEFAULTS = {
  API_KEY,
  WEBHOOK_SECRET: 'segredo',
  LOG_LEVEL: 'debug',
  REDIS_URL: 'redis://127.0.0.1:1/0',
  LOVABLE_WEBHOOK_URL: 'http://127.0.0.1:9/nunca',
  RESTORE_STAGGER_MS: '5',
  RECONNECT_INITIAL_MS: '30',
  RECONNECT_MAX_MS: '100',
  NOTIFY_SEND_INTERVAL_MIN_MS: '0',
  NOTIFY_SEND_INTERVAL_MAX_MS: '0',
  NOTIFY_HTTP_WAIT_MS: '4000',
  NOTIFY_ACK_TIMEOUT_MS: '300',
  NOTIFY_RETRY_DELAY_MS: '20',
  NOTIFY_LOCK_TTL_MS: '600',
  NOTIFY_LOCK_RENEW_MS: '150',
  NOTIFY_RECONCILE_MS: '100',
};

async function startInstance({ redis, wa, env = {}, socketOptions = {} }) {
  const saved = { ...process.env };
  Object.assign(process.env, DEFAULTS, env);
  for (const k of Object.keys(require.cache)) if (k.startsWith(SRC)) delete require.cache[k];

  const logs = [];
  const stub = (file, exports) => {
    const id = path.join(SRC, file);
    const m = new Module(id);
    m.filename = id;
    m.loaded = true;
    m.exports = exports;
    require.cache[id] = m;
  };
  stub('utils/redis.js', { redis, ping: async () => redis.ping().then((r) => r === 'PONG', () => false) });
  const log = (level, base) => (obj, msg) => logs.push({ level, ...base, ...(typeof obj === 'string' ? { msg: obj } : { ...obj, msg }) });
  const logger = (base = {}) => ({
    debug: log('debug', base), info: log('info', base), warn: log('warn', base), error: log('error', base),
    child: (more) => logger({ ...base, ...more }),
  });
  stub('utils/logger.js', logger());

  const baileys = require(path.join(SRC, 'utils/baileys.js'));
  baileys.getWaVersion = async () => [2, 3000, 1];
  const configs = [];
  const make = baileys.makeWASocket;
  baileys.makeWASocket = (config) => {
    configs.push(config);
    return make({ ...config, waWebSocketUrl: wa.url, noiseCertificateRoot: wa.certificateRoot, ...socketOptions });
  };
  // manager.js desestrutura getWaVersion: precisa ser carregado depois da troca
  const notify = require(path.join(SRC, 'services/notify/manager.js'));
  const { cleanupLegacy } = require(path.join(SRC, 'services/legacyCleanup.js'));
  const queue = require(path.join(SRC, 'services/notify/queue.js'));
  const sessionManager = require(path.join(SRC, 'services/sessionManager.js'));
  const { createApp } = require(path.join(SRC, 'app.js'));
  process.env = saved;

  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => { server.once('listening', r); });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(method, url, body, headers = {}) {
    const res = await fetch(base + url, {
      method,
      headers: { 'x-api-key': API_KEY, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  const instance = {
    notify, queue, cleanupLegacy, redis, sessionManager, logs, configs, base,
    get: (url, headers) => call('GET', url, undefined, headers),
    post: (url, body, headers) => call('POST', url, body, headers),
    status: async (id) => (await call('GET', `/session/status/${id}`)).body,
    until: async (id, wanted, ms = 5000) => {
      const end = Date.now() + ms;
      let s;
      do {
        s = await instance.status(id);
        if (s.status === wanted) return s;
        await sleep(15);
      } while (Date.now() < end);
      throw new Error(`esperava ${wanted}, está ${JSON.stringify({ ...s, qr: !!s.qr })}`);
    },
    /** Morte súbita: nada é solto nem avisado. */
    kill: async () => {
      redis.down = true;
      instance.dead = true;
      await notify.shutdown();
      server.closeAllConnections();
      server.close();
    },
    close: async () => {
      if (instance.dead) return;
      instance.dead = true;
      await notify.shutdown();
      await sessionManager.shutdownAll();
      server.closeAllConnections();
      server.close();
    },
  };
  return instance;
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function waitUntil(fn, ms = 5000, what = 'condição') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(10);
  }
  throw new Error(`tempo esgotado esperando ${what}`);
}

module.exports = { startInstance, sleep, waitUntil, API_KEY };
