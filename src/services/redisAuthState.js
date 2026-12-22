/**
 * Credenciais do Baileys no Redis (substitui useMultiFileAuthState).
 *
 *   wa:session:{userId}:creds              credenciais
 *   wa:session:{userId}:keys:{type}:{id}   chaves Signal
 *
 * `canWrite` barra gravação tardia: sem ela, um evento atrasado do socket
 * recriaria no Redis as credenciais de uma sessão que acabou de ser encerrada.
 */
const { initAuthCreds, BufferJSON, proto } = require('@whiskeysockets/baileys');
const { redis } = require('../utils/redis');

const NS = 'wa:session';
const credsKey = (userId) => `${NS}:${userId}:creds`;
const keyKey = (userId, type, id) => `${NS}:${userId}:keys:${type}:${id}`;

async function useRedisAuthState(userId, { canWrite = () => true } = {}) {
  const raw = await redis.get(credsKey(userId));
  const creds = raw ? JSON.parse(raw, BufferJSON.reviver) : initAuthCreds();

  // Gravações em fila: vários creds.update seguidos viram uma escrita só
  let running = null;
  let dirty = false;
  async function drain() {
    while (dirty) {
      dirty = false;
      if (!canWrite()) return;
      await redis.set(credsKey(userId), JSON.stringify(creds, BufferJSON.replacer));
    }
  }

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (!ids || ids.length === 0) return data;
          const values = await redis.mget(ids.map((id) => keyKey(userId, type, id)));
          ids.forEach((id, i) => {
            if (!values[i]) return;
            let parsed = JSON.parse(values[i], BufferJSON.reviver);
            if (type === 'app-state-sync-key' && parsed) {
              parsed = proto.Message.AppStateSyncKeyData.fromObject(parsed);
            }
            data[id] = parsed;
          });
          return data;
        },
        set: async (data) => {
          if (!canWrite()) return;
          const pipeline = redis.pipeline();
          for (const type of Object.keys(data)) {
            for (const id of Object.keys(data[type])) {
              const value = data[type][id];
              const k = keyKey(userId, type, id);
              if (value) pipeline.set(k, JSON.stringify(value, BufferJSON.replacer));
              else pipeline.del(k);
            }
          }
          const results = await pipeline.exec();
          // Chave Signal perdida quebra a conversa: o Baileys repete se lançar
          const failed = results && results.find(([err]) => err);
          if (failed) throw failed[0];
        },
      },
    },
    saveCreds: () => {
      dirty = true;
      if (!running) running = drain().finally(() => { running = null; });
      return running;
    },
  };
}

/** SCAN + DEL, para não travar o Redis em bases grandes. */
async function deleteByPattern(pattern) {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

/** Apaga todas as credenciais de um userId. */
async function clearRedisAuthState(userId) {
  await redis.del(credsKey(userId));
  await deleteByPattern(keyKey(userId, '*', '*'));
}

async function hasRedisAuthState(userId) {
  return (await redis.exists(credsKey(userId))) === 1;
}

module.exports = {
  useRedisAuthState,
  clearRedisAuthState,
  hasRedisAuthState,
  deleteByPattern,
};
