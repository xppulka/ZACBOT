/**
 * Limpeza do que sobrou do modo com webhook: sessões, credenciais e a fila
 * morta (que guarda conversas de clientes). Sem `erase`, só conta.
 * Conexões do modo notify nunca são tocadas.
 */
const { redis } = require('../utils/redis');
const { clearRedisAuthState } = require('./redisAuthState');
const { getDLQSize, clearDLQ } = require('../utils/webhook');
const K = require('./notify/keys');

const ACTIVE_SET = 'wa:sessions:active';

async function cleanupLegacy({ erase = false } = {}) {
  const ids = new Set(await redis.smembers(ACTIVE_SET));
  // Credenciais fora do índice também contam: sobra de sessão encerrada pela metade
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'wa:session:*', 'COUNT', 500);
    cursor = next;
    keys.forEach((k) => ids.add(k.split(':')[2]));
  } while (cursor !== '0');

  const legacy = [];
  for (const id of ids) {
    const isNotify =
      (await redis.sismember(K.PAIRED_SET, id)) === 1 ||
      (await redis.exists(K.state(id), K.lock(id))) > 0;
    if (!isNotify) legacy.push(id);
  }
  const report = { apagado: erase, sessoes: legacy, mensagensNaFilaMorta: await getDLQSize() };
  if (erase) {
    for (const id of legacy) {
      await clearRedisAuthState(id);
      await redis.srem(ACTIVE_SET, id);
    }
    await clearDLQ();
  }
  return report;
}

module.exports = { cleanupLegacy };
