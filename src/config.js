/**
 * Configuração centralizada — lê env vars uma vez, valida e exporta.
 * Falha rápido (process.exit) se algo essencial estiver faltando.
 */
require('dotenv').config();

function required(name) {
  const v = process.env[name];
  if (!v || !String(v).trim()) {
    console.error(`❌ Variável de ambiente obrigatória ausente: ${name}`);
    process.exit(1);
  }
  return v;
}

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isNaN(n) ? fallback : n;
}

const config = {
  port: int('PORT', 3000),
  logLevel: process.env.LOG_LEVEL || 'info',

  apiKey: required('API_KEY'),
  // Só o modo com webhook usa estas duas
  webhookSecret: process.env.WEBHOOK_SECRET || '',
  webhookUrl: process.env.LOVABLE_WEBHOOK_URL || '',

  redisUrl: required('REDIS_URL'),

  // Limites e timings
  maxSessionsPerInstance: int('MAX_SESSIONS_PER_INSTANCE', 300),
  sessionIdleTtlHours: int('SESSION_IDLE_TTL_HOURS', 0), // 0 = desativado
  webhookRetryAttempts: int('WEBHOOK_RETRY_ATTEMPTS', 3),
  responseDelayMinMs: int('RESPONSE_DELAY_MIN_MS', 1000),
  responseDelayMaxMs: int('RESPONSE_DELAY_MAX_MS', 3000),
  messageDebounceMs: int('MESSAGE_DEBOUNCE_MS', 2000),

  // Reconexão
  reconnectInitialMs: int('RECONNECT_INITIAL_MS', 3000),
  reconnectMaxMs: int('RECONNECT_MAX_MS', 60000),
  reconnectMaxAttempts: int('RECONNECT_MAX_ATTEMPTS', 10),

  // 'simular' só conta; 'apagar' remove sessões e fila morta do modo com webhook
  legacyCleanup: ['simular', 'apagar'].includes(process.env.LEGACY_CLEANUP)
    ? process.env.LEGACY_CLEANUP
    : '',

  // Boot: espera entre uma sessão restaurada e a próxima
  restoreStaggerMs: int('RESTORE_STAGGER_MS', 250),

  // Modo "notify" (só envia avisos)
  notify: {
    // Ritmo por número conectado
    sendIntervalMinMs: int('NOTIFY_SEND_INTERVAL_MIN_MS', 4000),
    sendIntervalMaxMs: int('NOTIFY_SEND_INTERVAL_MAX_MS', 12000),
    // Quanto o POST /session/send espera antes de responder 202 "queued"
    httpWaitMs: int('NOTIFY_HTTP_WAIT_MS', 20000),
    ackTimeoutMs: int('NOTIFY_ACK_TIMEOUT_MS', 15000),
    maxAttempts: int('NOTIFY_MAX_ATTEMPTS', 5),
    retryDelayMs: int('NOTIFY_RETRY_DELAY_MS', 5000),
    queueMax: int('NOTIFY_QUEUE_MAX', 200),
    queueMaxAgeMs: int('NOTIFY_QUEUE_MAX_AGE_MIN', 30) * 60_000,
    idempotencyTtlMs: int('NOTIFY_IDEMPOTENCY_DAYS', 7) * 86_400_000,
    // Texto enviado fica guardado para o reenvio que o WhatsApp pede
    // quando o aparelho do cliente não consegue descriptografar
    retryStoreMs: int('NOTIFY_RETRY_STORE_HOURS', 72) * 3_600_000,

    // Trava por sessão entre instâncias
    lockTtlMs: int('NOTIFY_LOCK_TTL_MS', 30000),
    lockRenewMs: int('NOTIFY_LOCK_RENEW_MS', 10000),
    reconcileMs: int('NOTIFY_RECONCILE_MS', 5000),

    // Conexão
    connectTimeoutMs: int('NOTIFY_CONNECT_TIMEOUT_MS', 90000),
    qrWindowMs: int('NOTIFY_QR_WINDOW_MS', 200000),
    reconnectGraceMs: int('NOTIFY_RECONNECT_GRACE_MS', 60000),
    reconnectLongMs: int('NOTIFY_RECONNECT_LONG_MS', 15 * 60_000),
    shutdownGraceMs: int('SHUTDOWN_GRACE_MS', 10000),
  },
};

module.exports = config;
