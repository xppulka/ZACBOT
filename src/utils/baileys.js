/**
 * Ponto único de acesso ao Baileys. Os testes trocam `makeWASocket` aqui.
 */
const baileys = require('@whiskeysockets/baileys');

const HOUR = 3_600_000;
let cached = null; // { promise, expiresAt }

/** Versão do WhatsApp Web, consultada uma vez a cada 6 h e não por conexão. */
function getWaVersion() {
  if (!cached || cached.expiresAt < Date.now()) {
    const entry = { expiresAt: Date.now() + 6 * HOUR };
    entry.promise = baileys
      .fetchLatestBaileysVersion({ timeout: 8000 })
      .then(({ version, isLatest }) => {
        if (!isLatest) entry.expiresAt = Date.now() + HOUR / 6; // veio a embutida
        return version;
      });
    cached = entry;
  }
  return cached.promise;
}

/** O WhatsApp recusou a versão (405): consulta de novo na próxima conexão. */
function resetWaVersion() {
  cached = null;
}

// A libsignal imprime no console o objeto da sessão, com chaves privadas.
const LEAKY = /^(Closing session|Opening session|Removing old closed session|Session already)/;
for (const level of ['info', 'warn']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    if (typeof args[0] === 'string' && LEAKY.test(args[0])) return;
    original(...args);
  };
}

module.exports = {
  makeWASocket: baileys.default,
  getWaVersion,
  resetWaVersion,
};
