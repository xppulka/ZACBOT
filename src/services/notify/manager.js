/**
 * Sessões do modo notify: conexão, trava entre instâncias, estado e reconexão.
 *
 * O mapa em memória guarda só sessões vivas nesta instância. O estado de todas
 * é publicado no Redis, então qualquer instância responde sobre qualquer uma.
 */
const { randomUUID } = require('crypto');
const QRCode = require('qrcode');
const { Boom } = require('@hapi/boom');
const { redis } = require('../../utils/redis');
const { getWaVersion, resetWaVersion } = require('../../utils/baileys');
const { HttpError } = require('../../utils/httpError');
const { parsePhone, phoneFromJid } = require('../../utils/phone');
const { useRedisAuthState, clearRedisAuthState } = require('../redisAuthState');
const { createNotifySocket } = require('./socket');
const queue = require('./queue');
const baseLogger = require('../../utils/logger');
const config = require('../../config');
const K = require('./keys');

const cfg = config.notify;
const INSTANCE = randomUUID();
const STATE_TTL_MS = 30 * 86_400_000;
const PAIRING_CODE_REUSE_MS = 60_000;

const sessions = new Map(); // userId -> registro
const chains = new Map(); // userId -> operação em curso (start/stop não se cruzam)
const timers = new Set();
let shuttingDown = false;
let reconciling = null;

const REASONS = {
  401: 'logged_out',
  403: 'forbidden',
  405: 'client_outdated',
  408: 'timed_out',
  411: 'multidevice_mismatch',
  428: 'connection_closed',
  440: 'connection_replaced',
  500: 'bad_session',
  503: 'service_unavailable',
  515: 'restart_required',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isPaired = (r) => !!r.auth?.state.creds.account;

function exclusive(userId, fn) {
  const next = (chains.get(userId) || Promise.resolve()).catch(() => {}).then(fn);
  chains.set(userId, next);
  const clean = () => { if (chains.get(userId) === next) chains.delete(userId); };
  next.then(clean, clean);
  return next;
}

// ---------- estado ----------

const publicState = (s) => ({
  userId: s.userId,
  mode: 'notify',
  status: s.status,
  qr: s.qr ?? null,
  pairingCode: s.pairingCode ?? null,
  phone: s.phone ?? null,
  lastError: s.lastError ?? null,
  reconnectAttempts: s.attempts ?? 0,
});

function setState(record, changes) {
  if (record.closed) return Promise.resolve();
  Object.assign(record, changes);
  const body = JSON.stringify(publicState(record));
  // Em ordem: um "conectando" atrasado não pode sobrescrever o "conectado"
  record.publishing = (record.publishing || Promise.resolve())
    .then(() => redis.set(K.state(record.userId), body, 'PX', STATE_TTL_MS))
    .catch((err) => record.log.warn({ err: err.message }, 'Falha ao publicar estado'));
  return record.publishing;
}

/** Estado de várias sessões com uma única ida ao Redis. */
async function getStatuses(userIds) {
  const remote = userIds.filter((id) => !sessions.has(id));
  const found = new Map();
  if (remote.length) {
    const pipe = redis.pipeline();
    for (const id of remote) {
      pipe.get(K.state(id)).sismember(K.PAIRED_SET, id).exists(K.lock(id));
    }
    const replies = await pipe.exec();
    const failed = replies.find(([err]) => err);
    if (failed) throw failed[0];
    remote.forEach((id, i) => {
      const [raw, paired, locked] = replies.slice(i * 3, i * 3 + 3).map(([, v]) => v);
      found.set(id, describeRemote(id, raw && JSON.parse(raw), paired === 1, locked === 1));
    });
  }
  return userIds.map((id) => (sessions.has(id) ? publicState(sessions.get(id)) : found.get(id)));
}

/** Sessão que não está nesta instância: em outra, à espera de restauração ou encerrada. */
function describeRemote(userId, state, paired, locked) {
  const base = publicState({ status: 'not_started', ...state, userId });
  if (locked && state) return base;
  if (paired) {
    // Tem credencial e ninguém conectou ainda (boot ou troca de versão)
    return { ...base, status: 'reconnecting', qr: null, pairingCode: null, restoring: true };
  }
  if (base.status === 'connecting' || base.status === 'waiting_qr') {
    // A instância que mostrava este QR morreu
    return { ...base, status: 'qr_expired', qr: null, pairingCode: null, lastError: 'qr_expired' };
  }
  return base;
}

const getStatus = async (userId) => (await getStatuses([userId]))[0];

// ---------- conexão ----------

async function acquireLock(userId) {
  return (await redis.set(K.lock(userId), INSTANCE, 'PX', cfg.lockTtlMs, 'NX')) === 'OK';
}
const releaseLock = (userId) => redis.waLockRelease(K.lock(userId), INSTANCE);

function newRecord(userId) {
  const record = {
    userId,
    status: 'connecting',
    qr: null,
    pairingCode: null,
    pairingPhone: null,
    pairingAt: 0,
    phone: null,
    lastError: null,
    attempts: 0,
    downSince: Date.now(),
    sock: null,
    auth: null,
    closed: false,
    generation: 0,
    timer: null,
    watchdog: null,
    qrShown: false,
    qrDeadline: 0,
    working: null,
    nextSendAt: 0,
    log: baseLogger.child({ userId, mode: 'notify' }),
  };
  sessions.set(userId, record);
  return record;
}

const loadAuth = (record) =>
  useRedisAuthState(record.userId, {
    // Credencial sem pareamento não tem valor: nem chega ao Redis
    canWrite: () => !record.closed && isPaired(record),
  });

function clearTimers(record) {
  clearTimeout(record.timer);
  clearTimeout(record.watchdog);
  record.timer = null;
  record.watchdog = null;
}

function dropSocket(record) {
  const { sock } = record;
  record.sock = null; // antes do end: os eventos dele passam a ser ignorados
  if (sock) {
    try {
      sock.end(undefined);
    } catch { /* já fechado */ }
  }
}

/** Pareamento sempre começa do zero, com chaves e janela de QR novas. */
function beginPairing(record, pairingPhone = null) {
  record.auth = null;
  record.pairingPhone = pairingPhone;
  record.pairingCode = null;
  record.qr = null;
  record.qrShown = false;
  record.attempts = 0;
  record.qrDeadline = Date.now() + cfg.qrWindowMs;
}

async function openSocket(record) {
  if (record.closed || shuttingDown) return;
  const generation = ++record.generation;
  clearTimers(record);
  dropSocket(record);
  try {
    if (!record.auth) {
      const auth = await loadAuth(record);
      if (record.closed || generation !== record.generation) return;
      record.auth = auth;
    }
    const version = await getWaVersion();
    if (record.closed || shuttingDown || generation !== record.generation) return;

    const sock = createNotifySocket({
      auth: record.auth.state,
      version,
      byCode: !!record.pairingPhone,
      getMessage: (key) => queue.getSentMessage(record.userId, key),
      options: module.exports._socketOptions,
    });
    record.sock = sock;
    sock.ev.on('creds.update', () => {
      if (record.closed) return;
      record.auth.saveCreds().catch((err) =>
        record.log.error({ err: err.message }, 'Falha ao gravar credenciais'));
    });
    sock.ev.on('connection.update', (update) => {
      if (record.sock !== sock) return; // socket já substituído
      onUpdate(record, sock, update).catch((err) =>
        record.log.error({ err: err.message }, 'Falha ao tratar evento da conexão'));
    });
    // O Baileys pode ficar mudo depois do aperto de mão; aí ninguém reconecta
    record.watchdog = setTimeout(() => {
      if (record.sock === sock) {
        sock.end(new Boom('Sem resposta do WhatsApp', { statusCode: 408 }));
      }
    }, cfg.connectTimeoutMs);
  } catch (err) {
    record.log.error({ err: err.message }, 'Falha ao abrir conexão');
    if (record.closed || generation !== record.generation) return;
    if (record.auth && !isPaired(record) && Date.now() > record.qrDeadline) {
      terminateSoon(record, 'disconnected', 'connection_failed'); // sem await: start espera por aqui
    } else {
      scheduleReconnect(record, 'connection_failed');
    }
  }
}

async function onUpdate(record, sock, update) {
  if (update.qr) {
    clearTimeout(record.watchdog); // daqui em diante quem limita é a janela do QR
    if (record.pairingPhone) {
      if (record.qrShown) return;
      record.qrShown = true;
      const code = await sock.requestPairingCode(record.pairingPhone);
      if (record.sock !== sock || isPaired(record)) return;
      record.pairingAt = Date.now();
      setState(record, { status: 'waiting_qr', pairingCode: code });
    } else {
      record.qrShown = true;
      const qr = await QRCode.toDataURL(update.qr, { margin: 1, scale: 6 });
      if (record.sock !== sock || isPaired(record)) return;
      setState(record, { status: 'waiting_qr', qr });
    }
  }

  if (update.isNewLogin) {
    record.log.info('Aparelho pareado');
    await redis.sadd(K.PAIRED_SET, record.userId);
    setState(record, { status: 'connecting', qr: null, pairingCode: null, phone: ownPhone(record) });
  }

  if (update.connection === 'open') {
    clearTimeout(record.watchdog);
    record.attempts = 0;
    record.downSince = null;
    record.pairingPhone = null;
    setState(record, {
      status: 'connected', qr: null, pairingCode: null, phone: ownPhone(record), lastError: null,
    });
    record.log.info('Conectado ao WhatsApp');
    await redis.sadd(K.PAIRED_SET, record.userId);
    if (record.sock !== sock) return;
    queue.run(record);
  }

  if (update.connection === 'close') {
    record.sock = null;
    clearTimers(record);
    await onClose(record, update.lastDisconnect?.error?.output?.statusCode);
  }
}

const ownPhone = (record) => phoneFromJid(record.auth?.state.creds.me?.id) || record.phone;

async function onClose(record, code) {
  if (record.closed || shuttingDown) return;
  const reason = REASONS[code] || (code ? `code_${code}` : 'connection_closed');
  record.log.info({ code, reason }, 'Conexão fechada');

  if (!isPaired(record)) {
    const gaveUp = Date.now() > record.qrDeadline || record.attempts >= 5;
    // QR vencido, ou código na tela que o socket novo deixaria sem efeito
    if (record.qrShown && (code === 408 || gaveUp || record.pairingPhone)) {
      return terminateSoon(record, 'qr_expired', 'qr_expired');
    }
    if (gaveUp) return terminateSoon(record, 'disconnected', reason);
    record.auth = null;
    record.attempts += 1;
    setState(record, { status: 'connecting', qr: null, lastError: reason });
    record.timer = setTimeout(() => openSocket(record), 2000);
    return undefined;
  }

  if (code === 401) return terminateSoon(record, 'logged_out', reason);
  if (code === 405) resetWaVersion();
  if (code === 515) {
    // Reinício normal logo após o pareamento
    record.timer = setTimeout(() => openSocket(record), 200);
    return undefined;
  }
  scheduleReconnect(record, reason);
  return undefined;
}

/** Tenta para sempre: primeiro com espera crescente, depois com intervalo longo. */
function scheduleReconnect(record, reason) {
  record.attempts += 1;
  if (!record.downSince) record.downSince = Date.now();
  const long = record.attempts > config.reconnectMaxAttempts || reason === 'forbidden';
  const base = long
    ? cfg.reconnectLongMs
    : Math.min(config.reconnectInitialMs * 2 ** (record.attempts - 1), config.reconnectMaxMs);
  const delay = Math.round(base * (0.8 + Math.random() * 0.4));
  setState(record, {
    status: long ? 'disconnected' : 'reconnecting', qr: null, pairingCode: null, lastError: reason,
  });
  record.log.info({ attempt: record.attempts, delay }, 'Nova tentativa agendada');
  clearTimeout(record.timer);
  record.timer = setTimeout(() => openSocket(record), delay);
}

/** Fim da sessão: apaga credenciais, solta a trava e deixa só o estado publicado. */
async function terminate(record, status, lastError) {
  if (record.closed) return;
  const { userId } = record;
  const published = setState(record, { status, lastError, qr: null, pairingCode: null });
  record.closed = true;
  record.generation += 1;
  clearTimers(record);
  dropSocket(record);
  await published;
  await wipe(userId);
  if (sessions.get(userId) === record) sessions.delete(userId);
  await releaseLock(userId);
  record.log.info({ status }, 'Sessão finalizada');
}

/** Para quem está fora de start/stop: entra na fila para não se cruzar com eles. */
const terminateSoon = (record, status, lastError) =>
  exclusive(record.userId, () => terminate(record, status, lastError)).catch((err) =>
    record.log.error({ err: err.message }, 'Falha ao finalizar sessão'));

async function wipe(userId) {
  await redis.srem(K.PAIRED_SET, userId);
  await clearRedisAuthState(userId);
  await queue.abandon(userId);
  await queue.forgetSent(userId);
}

// ---------- operações ----------

function assertAccepting() {
  if (shuttingDown) throw new HttpError(503, 'shutting_down', 'Servidor reiniciando, tente de novo');
}

/** Registro desta instância; null se a sessão está em outra. */
async function claim(userId) {
  const existing = sessions.get(userId);
  if (existing) return existing;
  const paired = (await redis.sismember(K.PAIRED_SET, userId)) === 1;
  if (!paired && sessions.size >= config.maxSessionsPerInstance) {
    throw new HttpError(429, 'max_sessions_reached',
      `Limite de ${config.maxSessionsPerInstance} sessões por instância atingido`);
  }
  // Conta no teto já aqui, antes de qualquer espera
  const record = newRecord(userId);
  try {
    if (!(await acquireLock(userId))) {
      sessions.delete(userId);
      return null;
    }
    const previous = await redis.get(K.state(userId));
    record.phone = (paired && previous && JSON.parse(previous).phone) || null;
    record.auth = await loadAuth(record);
    if (!isPaired(record)) {
      if (paired) await redis.srem(K.PAIRED_SET, userId); // índice sem credencial
      beginPairing(record);
    }
    return record;
  } catch (err) {
    record.closed = true;
    sessions.delete(userId);
    releaseLock(userId).catch(() => {});
    throw err;
  }
}

function start(userId) {
  assertAccepting();
  return exclusive(userId, async () => {
    assertAccepting();
    const known = sessions.get(userId);
    if (known) {
      // Só há o que fazer se estiver esperando a próxima tentativa
      if (known.timer && !known.sock) await openSocket(known);
      return publicState(known);
    }
    const record = await claim(userId);
    if (!record) return getStatus(userId);
    setState(record, { status: isPaired(record) ? 'reconnecting' : 'connecting' });
    await openSocket(record);
    return publicState(record);
  });
}

/** Código de 8 letras para quem abre o sistema no mesmo celular do WhatsApp. */
async function pairingCode(userId, phoneInput) {
  assertAccepting();
  const phone = parsePhone(phoneInput);
  if (!phone) throw new HttpError(400, 'invalid_phone', 'Telefone inválido');

  const record = await exclusive(userId, async () => {
    const r = await claim(userId);
    if (!r) throw new HttpError(503, 'try_again', 'Sessão em outra instância, tente de novo');
    if (isPaired(r)) {
      if (!r.sock && !r.timer) await openSocket(r); // acabou de ser assumida
      throw new HttpError(409, 'already_paired', 'Este número já está pareado');
    }
    // Toque repetido no botão: o código na tela continua valendo
    const reusable =
      r.pairingCode && r.pairingPhone === phone.digits && Date.now() - r.pairingAt < PAIRING_CODE_REUSE_MS;
    if (!reusable) {
      beginPairing(r, phone.digits);
      setState(r, { status: 'connecting', lastError: null });
      await openSocket(r);
    }
    return r;
  });

  const deadline = Date.now() + cfg.httpWaitMs;
  while (Date.now() < deadline && !record.closed && !shuttingDown) {
    if (record.pairingCode) return { code: record.pairingCode };
    await sleep(100);
  }
  throw new HttpError(504, 'pairing_code_timeout', 'O WhatsApp não devolveu o código a tempo');
}

function stop(userId) {
  return exclusive(userId, async () => {
    const record = sessions.get(userId);
    if (!record) await stopElsewhere(userId);
    if (record) {
      const { sock } = record;
      const logout = isPaired(record) && sock && record.status === 'connected';
      record.closed = true;
      record.generation += 1;
      clearTimers(record);
      record.sock = null;
      if (logout) {
        // Tira o servidor da lista de aparelhos conectados do lojista
        await Promise.race([sock.logout().catch(() => {}), sleep(5000)]);
      }
      try {
        sock?.end(undefined);
      } catch { /* já fechado */ }
      await record.publishing;
      sessions.delete(userId);
    }
    await wipe(userId);
    await redis.del(K.state(userId), K.stop(userId));
    await releaseLock(userId);
    baseLogger.info({ userId }, 'Sessão encerrada');
  });
}

/** Pede o encerramento à instância dona da conexão e espera ela soltar a trava. */
async function stopElsewhere(userId) {
  if (!(await redis.exists(K.lock(userId)))) return;
  await redis.set(K.stop(userId), '1', 'PX', 60_000);
  const deadline = Date.now() + cfg.lockRenewMs + 3000;
  while (Date.now() < deadline) {
    await sleep(250);
    if (!(await redis.exists(K.lock(userId)))) return;
  }
  await redis.del(K.lock(userId)); // dona travada: perde a sessão na próxima renovação
}

async function send({ userId, number, message, idempotencyKey }) {
  assertAccepting();
  const phone = parsePhone(number);
  if (!phone) throw new HttpError(400, 'invalid_number', 'Número de telefone inválido');
  return queue.submit({
    userId,
    phone,
    text: message,
    key: idempotencyKey,
    assertOnline: () => assertOnline(userId),
    onQueued: () => {
      const record = sessions.get(userId);
      if (record) queue.run(record); // em outra instância, a renovação da trava percebe a fila
    },
  });
}

/** Aceita conectada ou em queda curta; caída de verdade é recusada na hora. */
async function assertOnline(userId) {
  const record = sessions.get(userId);
  let ok;
  if (record) {
    ok = record.status === 'connected' ||
      (isPaired(record) && Date.now() - record.downSince < cfg.reconnectGraceMs);
  } else {
    const { status } = await getStatus(userId);
    ok = status === 'connected' || status === 'reconnecting';
  }
  if (!ok) throw new HttpError(409, 'session_not_connected', 'A sessão não está conectada');
}

// ---------- manutenção ----------

/** Renova as travas e descobre fila ou encerramento pedidos por outra instância. */
async function renewLocks() {
  const records = [...sessions.values()].filter((r) => r.auth && !r.closed);
  if (!records.length) return;
  const pipe = redis.pipeline();
  for (const { userId } of records) {
    pipe.waLockRenew(K.lock(userId), K.queue(userId), K.stop(userId), INSTANCE, cfg.lockTtlMs);
  }
  const replies = await pipe.exec();
  await Promise.all(records.map(async (record, i) => {
    const [err, value] = replies[i];
    // Redis fora: ninguém mais consegue a trava, então segue conectado
    if (err || record.closed) return;
    if (value === -1 && !(await acquireLock(record.userId))) {
      record.log.warn('Outra instância assumiu a sessão');
      yieldSession(record);
    } else if (value === -2) {
      await stop(record.userId);
    } else if (value > 0) {
      if (record.status === 'connected') queue.run(record);
      else if (record.downSince && Date.now() - record.downSince > cfg.reconnectGraceMs) {
        // Quem espera recebe 409 e pode usar outro número sem risco de repetir
        await queue.abandon(record.userId, { keepMaybeSent: true });
      }
    }
  }));
}

function yieldSession(record) {
  record.closed = true;
  record.generation += 1;
  clearTimers(record);
  dropSocket(record);
  if (sessions.get(record.userId) === record) sessions.delete(record.userId);
}

/** Assume sessões pareadas sem dona: boot, troca de versão ou queda de outra instância. */
function reconcile() {
  if (!reconciling) reconciling = takeOver().finally(() => { reconciling = null; });
  return reconciling;
}

async function takeOver() {
  const missing = (await redis.smembers(K.PAIRED_SET)).filter((id) => !sessions.has(id));
  if (!missing.length) return 0;
  const locks = await redis.mget(missing.map(K.lock));
  let count = 0;
  for (const [i, userId] of missing.entries()) {
    if (shuttingDown) break;
    if (locks[i] || sessions.has(userId)) continue;
    try {
      const taken = await exclusive(userId, async () => {
        if (shuttingDown || sessions.has(userId)) return false;
        const record = await claim(userId);
        if (!record) return false;
        if (!isPaired(record)) {
          // Credencial sumiu: não abre QR sozinho
          await terminate(record, 'logged_out', 'credentials_missing');
          return false;
        }
        setState(record, { status: 'reconnecting' });
        await openSocket(record);
        return true;
      });
      if (taken) {
        count += 1;
        await sleep(config.restoreStaggerMs);
      }
    } catch (err) {
      baseLogger.error({ userId, err: err.message }, 'Falha ao restaurar sessão');
    }
  }
  if (count) baseLogger.info({ count }, 'Sessões de aviso restauradas');
  return count;
}

function startMaintenance() {
  const every = (ms, fn) => {
    let busy = false;
    const timer = setInterval(async () => {
      if (busy || shuttingDown) return;
      busy = true;
      try {
        await fn();
      } catch (err) {
        baseLogger.warn({ err: err.message }, 'Falha na manutenção das sessões');
      } finally {
        busy = false;
      }
    }, ms);
    timers.add(timer);
  };
  every(cfg.lockRenewMs, renewLocks);
  every(cfg.reconcileMs, reconcile);
  return reconcile();
}

/**
 * Desligamento: responde quem espera, conclui o envio em curso e solta as
 * travas. O que ficou na fila é enviado pela próxima instância.
 */
async function shutdown() {
  shuttingDown = true;
  timers.forEach(clearInterval);
  queue.stopAccepting();
  const records = [...sessions.values()];
  records.forEach(clearTimers);
  await Promise.race([
    Promise.allSettled(records.map((r) => r.working)),
    sleep(cfg.shutdownGraceMs),
  ]);
  records.forEach(dropSocket);
  await Promise.allSettled(records.map(async (r) => {
    await r.publishing;
    if (r.auth && isPaired(r)) await r.auth.saveCreds();
    r.closed = true;
    await releaseLock(r.userId);
  }));
  sessions.clear();
}

function counts() {
  const out = { total: sessions.size };
  for (const { status } of sessions.values()) out[status] = (out[status] || 0) + 1;
  return out;
}

module.exports = {
  start,
  stop,
  send,
  pairingCode,
  getStatus,
  getStatuses,
  counts,
  list: () => [...sessions.values()].map((r) => {
    const { qr, pairingCode: code, ...rest } = publicState(r);
    return { ...rest, hasQr: !!qr || !!code };
  }),
  startMaintenance,
  shutdown,
  _sessions: sessions,
  _renewLocks: renewLocks,
  _reconcile: reconcile,
  _socketOptions: undefined, // testes e medição apontam para um servidor local
};
