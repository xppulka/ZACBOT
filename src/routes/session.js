/**
 * Rotas REST para gerenciar sessões WhatsApp.
 * A autenticação (x-api-key) é aplicada em app.js, antes de ler o corpo.
 */
const express = require('express');
const config = require('../config');
const {
  isValidUserId,
  validateUserIdParam,
  validateUserIdBody,
} = require('../middleware/validateUserId');
const sessionManager = require('../services/sessionManager');
const notify = require('../services/notify/manager');

const router = express.Router();

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const MAX_BATCH = 200;

/** Áudio, imagem, presença e leitura não existem no modo que só envia avisos. */
function refuseNotify(req, res, next) {
  notify
    .getStatus(req.body.userId)
    .then((state) => {
      if (state.status === 'not_started' || sessionManager.has(req.body.userId)) return next();
      return res.status(409).json({
        error: 'not_supported_in_notify_mode',
        message: 'Esta sessão só envia avisos de texto',
      });
    })
    .catch(next);
}

/**
 * POST /session/start
 * body: { userId, mode?: "notify" }
 */
router.post('/start', validateUserIdBody, async (req, res, next) => {
  try {
    const { userId, mode } = req.body;
    if (mode !== undefined && mode !== null && mode !== 'notify') {
      return res.status(400).json({ error: 'invalid_mode', message: 'mode aceita apenas "notify"' });
    }
    const isWebhookSession = sessionManager.has(userId);
    if (mode === 'notify' && isWebhookSession) {
      return res.status(409).json({
        error: 'mode_conflict',
        message: 'A sessão está aberta no modo com webhook; encerre antes de trocar',
      });
    }
    // Sessão de aviso continua de aviso mesmo se esquecerem o mode
    const useNotify =
      mode === 'notify' ||
      (!isWebhookSession && (await notify.getStatus(userId)).status !== 'not_started');
    if (useNotify) return res.json(await notify.start(userId));
    if (!config.webhookSecret) {
      return res.status(503).json({
        error: 'webhook_not_configured',
        message: 'Defina WEBHOOK_SECRET para usar o modo com webhook, ou envie mode "notify"',
      });
    }
    return res.json(await sessionManager.startSession(userId));
  } catch (err) {
    if (err.code === 'MAX_SESSIONS_REACHED') {
      return res.status(429).json({ error: 'max_sessions_reached', message: err.message });
    }
    return next(err);
  }
});

/**
 * POST /session/pairing-code
 * body: { userId, phone } -> { code }
 * Abre a sessão em modo notify, se preciso, e devolve o código de pareamento.
 */
router.post('/pairing-code', validateUserIdBody, async (req, res, next) => {
  try {
    const { userId, phone } = req.body;
    if (!phone) return res.status(400).json({ error: 'missing_fields', required: ['phone'] });
    if (sessionManager.has(userId)) {
      return res.status(409).json({
        error: 'mode_conflict',
        message: 'A sessão está aberta no modo com webhook; encerre antes de trocar',
      });
    }
    return res.json(await notify.pairingCode(userId, phone));
  } catch (err) {
    return next(err);
  }
});

/**
 * GET /session/status/:userId
 */
router.get('/status/:userId', validateUserIdParam, async (req, res, next) => {
  try {
    const { userId } = req.params;
    res.json(sessionManager.has(userId)
      ? sessionManager.getStatus(userId)
      : await notify.getStatus(userId));
  } catch (err) {
    next(err);
  }
});

/**
 * POST /session/status-batch
 * body: { userIds: string[] } (até 200) -> { sessions: [{ userId, status, phone, lastError }] }
 */
router.post('/status-batch', async (req, res, next) => {
  try {
    const { userIds } = req.body || {};
    if (!Array.isArray(userIds) || userIds.length > MAX_BATCH) {
      return res.status(400).json({
        error: 'invalid_userIds',
        message: `userIds deve ser uma lista com até ${MAX_BATCH} itens`,
      });
    }
    if (!userIds.every(isValidUserId)) {
      return res.status(400).json({
        error: 'invalid_userId',
        message: 'userId deve ter 3-64 caracteres alfanuméricos, _ ou -',
      });
    }
    const states = await notify.getStatuses(userIds);
    return res.json({
      sessions: states.map((state, i) => {
        const s = sessionManager.has(userIds[i]) ? sessionManager.getStatus(userIds[i]) : state;
        return { userId: s.userId, status: s.status, phone: s.phone, lastError: s.lastError };
      }),
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * GET /session/list
 * Lista todas as sessões ativas em memória.
 */
router.get('/list', (_req, res) => {
  res.json({
    counts: sessionManager.countByStatus(),
    sessions: sessionManager.listSessions(),
    notify: { counts: notify.counts(), sessions: notify.list() },
  });
});

/**
 * POST /session/send
 * body: { userId, number, message, idempotencyKey? }
 */
router.post('/send', validateUserIdBody, async (req, res, next) => {
  try {
    const { userId, number, message, idempotencyKey } = req.body || {};
    if (!number || !message) {
      return res
        .status(400)
        .json({ error: 'missing_fields', required: ['number', 'message'] });
    }
    if (typeof message !== 'string' || message.length > 4096) {
      return res
        .status(400)
        .json({ error: 'invalid_message', message: 'message deve ser string até 4096 chars' });
    }
    const hasKey = idempotencyKey !== undefined && idempotencyKey !== null;
    if (hasKey && !(typeof idempotencyKey === 'string' && IDEMPOTENCY_KEY_RE.test(idempotencyKey))) {
      return res.status(400).json({
        error: 'invalid_idempotencyKey',
        message: 'idempotencyKey deve ter até 200 caracteres entre letras, números e _ . : -',
      });
    }

    if (sessionManager.has(userId)) {
      if (hasKey) {
        return res.status(400).json({
          error: 'idempotency_requires_notify_mode',
          message: 'idempotencyKey só vale para sessões em modo notify',
        });
      }
      return res.json(await sessionManager.sendMessage(userId, number, message));
    }
    const result = await notify.send({ userId, number, message, idempotencyKey });
    return res.status(result.status === 'queued' ? 202 : 200).json(result);
  } catch (err) {
    if (err.code === 'SESSION_NOT_CONNECTED') {
      return res.status(409).json({ error: 'session_not_connected', message: err.message });
    }
    return next(err);
  }
});

/**
 * POST /session/send-audio
 * body: { userId, number, audioBase64, mimeType? }
 * Envia áudio como mensagem de voz (PTT) no WhatsApp.
 */
router.post('/send-audio', validateUserIdBody, refuseNotify, async (req, res, next) => {
  try {
    const { userId, number, audioBase64, mimeType } = req.body || {};
    if (!number || !audioBase64) {
      return res.status(400).json({
        error: 'missing_fields',
        required: ['number', 'audioBase64'],
      });
    }
    if (typeof audioBase64 !== 'string' || audioBase64.length > 28_000_000) {
      return res.status(400).json({
        error: 'invalid_audio',
        message: 'audioBase64 deve ser string até ~20MB',
      });
    }

    let buffer;
    try {
      buffer = Buffer.from(audioBase64, 'base64');
    } catch {
      return res.status(400).json({ error: 'invalid_base64' });
    }
    if (buffer.length === 0) {
      return res.status(400).json({ error: 'empty_audio' });
    }
    if (buffer.length > 16 * 1024 * 1024) {
      return res.status(400).json({
        error: 'audio_too_large',
        message: 'Áudio acima de 16MB não é suportado',
      });
    }

    const result = await sessionManager.sendAudioMessage(
      userId,
      number,
      buffer,
      typeof mimeType === 'string' ? mimeType : null
    );
    res.json(result);
  } catch (err) {
    if (err.code === 'SESSION_NOT_CONNECTED') {
      return res.status(409).json({ error: 'session_not_connected', message: err.message });
    }
    if (err.code === 'INVALID_AUDIO') {
      return res.status(400).json({ error: 'invalid_audio', message: err.message });
    }
    next(err);
  }
});

/**
 * POST /session/send-image
 * body: { userId, number, imageBase64, mimeType?, caption? }
 * Envia imagem (jpeg/png/webp) com legenda opcional.
 */
router.post('/send-image', validateUserIdBody, refuseNotify, async (req, res, next) => {
  try {
    const { userId, number, imageBase64, mimeType, caption } = req.body || {};
    if (!number || !imageBase64) {
      return res.status(400).json({
        error: 'missing_fields',
        required: ['number', 'imageBase64'],
      });
    }
    if (typeof imageBase64 !== 'string' || imageBase64.length > 28_000_000) {
      return res.status(400).json({
        error: 'invalid_image',
        message: 'imageBase64 deve ser string até ~20MB',
      });
    }
    if (caption != null && (typeof caption !== 'string' || caption.length > 1024)) {
      return res.status(400).json({
        error: 'invalid_caption',
        message: 'caption deve ser string até 1024 chars',
      });
    }

    let buffer;
    try {
      buffer = Buffer.from(imageBase64, 'base64');
    } catch {
      return res.status(400).json({ error: 'invalid_base64' });
    }
    if (buffer.length === 0) {
      return res.status(400).json({ error: 'empty_image' });
    }
    if (buffer.length > 16 * 1024 * 1024) {
      return res.status(400).json({
        error: 'image_too_large',
        message: 'Imagem acima de 16MB não é suportada',
      });
    }

    const result = await sessionManager.sendImageMessage(
      userId,
      number,
      buffer,
      typeof mimeType === 'string' ? mimeType : null,
      typeof caption === 'string' ? caption : '',
    );
    res.json(result);
  } catch (err) {
    if (err.code === 'SESSION_NOT_CONNECTED') {
      return res.status(409).json({ error: 'session_not_connected', message: err.message });
    }
    next(err);
  }
});

/**
 * POST /session/presence
 * body: { userId, jid, presence }
 *   presence: 'available' | 'unavailable' | 'composing' | 'recording' | 'paused'
 * Envia presença pro contato (digitando, online, offline...) e subscribe
 * pra começar a receber a presença do outro lado.
 */
router.post('/presence', validateUserIdBody, refuseNotify, async (req, res, next) => {
  try {
    const { userId, jid, presence } = req.body || {};
    if (!jid || !presence) {
      return res.status(400).json({ error: 'missing_fields', required: ['jid', 'presence'] });
    }
    if (typeof jid !== 'string' || jid.length > 150) {
      return res.status(400).json({ error: 'invalid_jid' });
    }
    const result = await sessionManager.sendPresenceUpdate(userId, jid, presence);
    res.json(result);
  } catch (err) {
    if (err.code === 'SESSION_NOT_CONNECTED') {
      return res.status(409).json({ error: 'session_not_connected', message: err.message });
    }
    if (err.code === 'INVALID_PRESENCE') {
      return res.status(400).json({ error: 'invalid_presence', message: err.message });
    }
    next(err);
  }
});

/**
 * POST /session/mark-read
 * body: { userId, messageKeys: [{ remoteJid, id, fromMe?, participant? }] }
 * Marca mensagens como lidas (envia read receipt — duplo check azul).
 */
router.post('/mark-read', validateUserIdBody, refuseNotify, async (req, res, next) => {
  try {
    const { userId, messageKeys } = req.body || {};
    if (!Array.isArray(messageKeys)) {
      return res.status(400).json({ error: 'missing_fields', required: ['messageKeys[]'] });
    }
    if (messageKeys.length > 200) {
      return res.status(400).json({ error: 'too_many_keys', message: 'máx 200 keys por chamada' });
    }
    const result = await sessionManager.markMessagesAsRead(userId, messageKeys);
    res.json(result);
  } catch (err) {
    if (err.code === 'SESSION_NOT_CONNECTED') {
      return res.status(409).json({ error: 'session_not_connected', message: err.message });
    }
    next(err);
  }
});

/**
 * GET /session/contact-presence/:userId/:jid
 * Retorna a última presença conhecida do contato (cache em RAM, TTL 30s).
 * Resposta: { jid, status, lastUpdate } ou { jid, status: null }
 */
router.get('/contact-presence/:userId/:jid', validateUserIdParam, (req, res) => {
  const { userId, jid } = req.params;
  if (!jid || jid.length > 150) {
    return res.status(400).json({ error: 'invalid_jid' });
  }
  const presence = sessionManager.getContactPresence(userId, jid);
  res.json({ jid, ...(presence ?? { status: null }) });
});

/**
 * POST /session/stop
 * body: { userId }
 */
router.post('/stop', validateUserIdBody, async (req, res, next) => {
  try {
    const { userId } = req.body;
    await (sessionManager.has(userId) ? sessionManager.stopSession(userId) : notify.stop(userId));
    res.json({ ok: true, userId });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
