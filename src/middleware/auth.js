/**
 * Autenticação por API key (header x-api-key), em tempo constante:
 * compara os hashes, então nem o tamanho da chave vaza pelo tempo.
 */
const { createHash, timingSafeEqual } = require('crypto');
const config = require('../config');

const digest = (v) => createHash('sha256').update(String(v)).digest();
const expected = digest(config.apiKey);

function hasValidKey(req) {
  const provided = req.header('x-api-key');
  return !!provided && timingSafeEqual(digest(provided), expected);
}

function apiKeyAuth(req, res, next) {
  if (!hasValidKey(req)) {
    return res.status(401).json({
      error: 'unauthorized',
      message: 'API key inválida ou ausente',
    });
  }
  next();
}

module.exports = { apiKeyAuth, hasValidKey };
