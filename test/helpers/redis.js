/** Redis dos testes: em memória, ou de verdade com TEST_REDIS_URL (apaga o banco!). */
const { fakeRedis, Store } = require('./fakeRedis');
const { defineCommands } = require('../../src/utils/redisCommands');

/** Devolve uma função que cria clientes ligados ao mesmo banco vazio. */
async function redisFactory(t) {
  if (!process.env.TEST_REDIS_URL) {
    const store = new Store();
    return () => fakeRedis(store);
  }
  const Redis = require('ioredis');
  const clients = [];
  const make = () => {
    const c = new Redis(process.env.TEST_REDIS_URL);
    defineCommands(c);
    // `down` simula a morte súbita da instância
    Object.defineProperty(c, 'down', { set: (v) => v && c.disconnect() });
    c.on('error', () => {});
    clients.push(c);
    return c;
  };
  await make().flushdb();
  t.after(() => clients.forEach((c) => c.disconnect()));
  return make;
}

module.exports = { redisFactory };
