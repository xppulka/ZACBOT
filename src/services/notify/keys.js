/**
 * Chaves do modo notify no Redis. O índice de sessões é separado do índice do
 * modo com webhook (wa:sessions:active): assim nenhum código daquele modo abre
 * uma conexão que promete não ler mensagens.
 */
module.exports = {
  PAIRED_SET: 'wa:notify:paired',
  state: (userId) => `wa:notify:state:${userId}`,
  lock: (userId) => `wa:notify:lock:${userId}`,
  stop: (userId) => `wa:notify:stop:${userId}`,
  queue: (userId) => `wa:notify:queue:${userId}`,
  job: (userId, key) => `wa:notify:job:${userId}:${key}`,
  sent: (userId, msgId) => `wa:notify:sent:${userId}:${msgId}`,
};
