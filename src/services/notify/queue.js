/**
 * Fila de avisos: uma por número conectado, guardada no Redis.
 *
 * Cada pedido é um registro `job` (que também é a memória de idempotência, 7
 * dias) mais a posição na lista `queue`. Quem tem a trava da sessão consome.
 *
 * Queda no meio do envio: o ID da mensagem no WhatsApp é calculado a partir da
 * chave de idempotência. A nova tentativa sai com o MESMO ID, que o WhatsApp
 * trata como a mesma mensagem.
 */
const { createHash, randomUUID } = require('crypto');
const { redis } = require('../../utils/redis');
const { HttpError } = require('../../utils/httpError');
const { sendTextConfirmed, textMessage } = require('./socket');
const { deleteByPattern } = require('../redisAuthState');
const logger = require('../../utils/logger');
const config = require('../../config');
const K = require('./keys');

const cfg = config.notify;
const sha = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const waiters = new Map(); // chave do job -> Set<fn>: acorda o POST que espera
let draining = false;

const messageIdFor = (userId, key) =>
  `3EB0${sha(`${userId}\n${key}`).toUpperCase().slice(0, 18)}`;

const ERRORS = {
  number_not_on_whatsapp: [422, 'O número não tem WhatsApp'],
  session_not_connected: [409, 'A sessão não está conectada'],
  message_rejected: [502, 'O WhatsApp recusou a mensagem'],
  send_failed: [502, 'Não foi possível confirmar o envio'],
  expired: [410, 'O aviso ficou tempo demais na fila e não foi enviado'],
};

function toHttpError(code, extra) {
  const [status, message] = ERRORS[code] || [500, 'Falha no envio'];
  return new HttpError(status, code, message, extra);
}

// ---------- entrada ----------

async function readJob(userId, key) {
  const raw = await redis.get(K.job(userId, key));
  return raw ? JSON.parse(raw) : null;
}

/** Resultado de um registro já concluído; null se ainda está na fila. */
function outcome(job, key, replayed) {
  if (job.state === 'sent') {
    return { ok: true, status: 'sent', to: job.to, id: job.id, idempotencyKey: key, replayed };
  }
  if (job.state === 'failed') {
    throw toHttpError(job.code, { idempotencyKey: key, replayed, ...job.extra });
  }
  return null;
}

/**
 * Coloca na fila e espera o resultado até o limite de tempo.
 * `assertOnline` só é consultado para pedido novo: a repetição de um aviso já
 * resolvido responde mesmo com a sessão caída.
 */
async function submit({ userId, phone, text, key, assertOnline, onQueued }) {
  const idempotencyKey = key || randomUUID();
  const hash = sha(`${phone.digits}\n${text}`);

  let job = key ? await readJob(userId, idempotencyKey) : null;
  let replayed = !!job;
  if (!job) {
    await assertOnline();
    const fresh = {
      state: 'queued',
      hash,
      variants: phone.variants,
      text,
      attempts: 0,
      createdAt: Date.now(),
    };
    const reply = await redis.waEnqueue(
      K.job(userId, idempotencyKey),
      K.queue(userId),
      JSON.stringify(fresh),
      cfg.idempotencyTtlMs,
      idempotencyKey,
      cfg.queueMax
    );
    if (reply === 'FULL') {
      throw new HttpError(429, 'queue_full', 'Há avisos demais na fila deste número');
    }
    if (reply === 'OK') {
      job = fresh;
      onQueued();
    } else {
      job = JSON.parse(reply); // outro pedido igual chegou antes
      replayed = true;
    }
  }
  if (job.hash !== hash) {
    throw new HttpError(409, 'idempotency_key_conflict', 'A chave já foi usada com outro número ou texto', {
      state: job.state,
      ...(job.id && { id: job.id }),
    });
  }

  const deadline = Date.now() + cfg.httpWaitMs;
  for (;;) {
    const done = outcome(job, idempotencyKey, replayed);
    if (done) return done;
    const left = deadline - Date.now();
    if (left <= 0 || draining) return { ok: false, status: 'queued', idempotencyKey, replayed };
    // Acorda pelo evento local; a releitura cobre a fila consumida em outra instância
    await waitFor(K.job(userId, idempotencyKey), Math.min(left, 1000));
    job = await readJob(userId, idempotencyKey);
    if (!job) throw toHttpError('session_not_connected', { idempotencyKey });
  }
}

function waitFor(jobKey, ms) {
  return new Promise((resolve) => {
    const set = waiters.get(jobKey) || new Set();
    waiters.set(jobKey, set);
    const done = () => {
      clearTimeout(timer);
      set.delete(done);
      if (set.size === 0 && waiters.get(jobKey) === set) waiters.delete(jobKey);
      resolve();
    };
    const timer = setTimeout(done, ms);
    set.add(done);
  });
}

const wake = (jobKey) => [...(waiters.get(jobKey) || [])].forEach((fn) => fn());

// ---------- consumo ----------

const canWork = (r) => !draining && !r.closed && r.status === 'connected' && !!r.sock;

/** Consome a fila da sessão. Chamar de novo durante o consumo não faz nada. */
function run(record) {
  if (record.working || !canWork(record)) return record.working;
  record.working = work(record)
    .catch((err) => logger.error({ userId: record.userId, err: err.message }, 'Falha na fila de avisos'))
    .finally(() => { record.working = null; });
  return record.working;
}

async function work(record) {
  const { userId } = record;
  for (;;) {
    const pause = (record.nextSendAt || 0) - Date.now();
    // Dorme em fatias para largar a fila logo ao cair ou desligar
    if (canWork(record) && pause > 0) {
      await sleep(Math.min(pause, 250));
      continue;
    }
    if (!canWork(record)) return;
    const key = await redis.lindex(K.queue(userId), 0);
    if (!key) return;
    const job = await readJob(userId, key);
    if (!job || job.state !== 'queued') {
      await redis.lrem(K.queue(userId), 0, key);
      continue;
    }
    await processJob(record, key, job);
  }
}

async function processJob(record, key, job) {
  const { userId } = record;
  if (Date.now() - job.createdAt > cfg.queueMaxAgeMs) return finish(userId, key, job, fail('expired'));
  if (job.attempts >= cfg.maxAttempts) return finish(userId, key, job, fail('send_failed'));

  // Conta a tentativa antes de enviar: se o processo morrer, ela já valeu
  job.attempts += 1;
  if (!(await update(userId, key, job)) || !canWork(record)) return undefined;

  record.lastActivityAt = Date.now();
  let step = 'lookup';
  try {
    const jid = await findJid(record.sock, job.variants);
    if (!jid) {
      schedulePause(record);
      return await finish(userId, key, job, fail('number_not_on_whatsapp'));
    }
    const id = messageIdFor(userId, key);
    // Antes de enviar: o pedido de reenvio pode chegar logo em seguida
    await redis.set(K.sent(userId, id), job.text, 'PX', cfg.retryStoreMs);
    job.maybeSent = true;
    if (!(await update(userId, key, job))) return undefined;

    step = 'send';
    const reply = await sendTextConfirmed(record.sock, jid, job.text, id, cfg.ackTimeoutMs);
    schedulePause(record);
    if (reply.error) throw new Error(reply.error);
    if (reply.rejected) {
      logger.warn({ userId, providerCode: reply.rejected }, 'WhatsApp recusou o aviso');
      return await finish(userId, key, job, fail('message_rejected', { providerCode: String(reply.rejected) }));
    }
    logger.info({ userId, msgId: id }, 'Aviso enviado');
    return await finish(userId, key, job, { state: 'sent', to: jid, id });
  } catch (err) {
    // O job continua na frente da fila e volta com o mesmo ID de mensagem
    logger.warn({ userId, step, attempt: job.attempts, err: err.message }, 'Envio não confirmado, vai repetir');
    record.nextSendAt = Math.max(record.nextSendAt || 0, Date.now() + cfg.retryDelayMs * job.attempts);
    return undefined;
  }
}

/** XX: se a sessão foi encerrada no meio, o registro apagado não volta. */
const update = (userId, key, job) =>
  redis.set(K.job(userId, key), JSON.stringify(job), 'PX', cfg.idempotencyTtlMs, 'XX');

const fail = (code, extra) => ({ state: 'failed', code, ...(extra && { extra }) });

/** Grava o resultado sem telefone nem texto do pedido e tira da fila. */
async function finish(userId, key, job, result) {
  const jobKey = K.job(userId, key);
  await redis
    .multi()
    .set(jobKey, JSON.stringify({ ...result, hash: job.hash, createdAt: job.createdAt }), 'PX', cfg.idempotencyTtlMs, 'XX')
    .lrem(K.queue(userId), 0, key)
    .exec();
  wake(jobKey);
}

function schedulePause(record) {
  const { sendIntervalMinMs: min, sendIntervalMaxMs: max } = cfg;
  record.nextSendAt = Date.now() + min + Math.floor(Math.random() * (Math.max(0, max - min) + 1));
}

/**
 * JID registrado para uma das grafias do número; null se nenhuma existe.
 * Falha na consulta lança: "não sei" não pode virar "não existe".
 */
async function findJid(sock, variants) {
  const results = await sock.onWhatsApp(...variants);
  if (!Array.isArray(results)) throw new Error('lookup_failed');
  const found = results.filter((r) => r && r.exists && r.jid).map((r) => r.jid);
  return variants.map((v) => `${v}@s.whatsapp.net`).find((j) => found.includes(j)) || found[0] || null;
}

/**
 * Sessão caiu de vez: libera quem espera. Aviso que nunca saiu é esquecido (a
 * mesma chave pode ser usada de novo); o que pode ter saído fica como falha.
 */
async function abandon(userId, { keepMaybeSent = false } = {}) {
  const keys = await redis.lrange(K.queue(userId), 0, -1);
  for (const key of keys) {
    const job = await readJob(userId, key);
    if (job?.state === 'queued' && job.maybeSent) {
      if (!keepMaybeSent) await finish(userId, key, job, fail('send_failed'));
      continue;
    }
    const jobKey = K.job(userId, key);
    const tx = redis.multi().lrem(K.queue(userId), 0, key);
    if (job?.state === 'queued') tx.del(jobKey);
    await tx.exec();
    wake(jobKey);
  }
}

/** getMessage do Baileys: só devolve o que este servidor enviou. */
async function getSentMessage(userId, msgKey) {
  if (!msgKey?.id) return undefined;
  const text = await redis.get(K.sent(userId, msgKey.id));
  return text ? textMessage(text) : undefined;
}

const forgetSent = (userId) => deleteByPattern(K.sent(userId, '*'));

/** Desligamento: responde quem espera (o pedido segue no Redis) e para de consumir. */
function stopAccepting() {
  draining = true;
  for (const jobKey of [...waiters.keys()]) wake(jobKey);
}

module.exports = {
  submit,
  run,
  abandon,
  getSentMessage,
  forgetSent,
  stopAccepting,
  isDraining: () => draining,
};
