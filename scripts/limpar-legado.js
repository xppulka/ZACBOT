#!/usr/bin/env node
/**
 * Mostra (ou apaga) sessões e fila morta do modo com webhook.
 *   node scripts/limpar-legado.js            só mostra
 *   node scripts/limpar-legado.js --apagar   apaga, sem volta
 */
const { redis } = require('../src/utils/redis');
const { cleanupLegacy } = require('../src/services/legacyCleanup');

cleanupLegacy({ erase: process.argv.includes('--apagar') })
  .then((report) => console.log(JSON.stringify(report, null, 2)))
  .catch((err) => {
    console.error('Falha na limpeza:', err.message);
    process.exitCode = 1;
  })
  .finally(() => redis.disconnect());
