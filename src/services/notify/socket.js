/**
 * Socket Baileys do modo notify: só envia.
 *
 * Privacidade: os manipuladores que descriptografam e repassam mensagens são
 * trocados por um que apenas confirma o recebimento ao servidor. O conteúdo
 * nunca é aberto neste processo. Usar `shouldIgnoreJid` não serviria: ele também
 * descarta os recibos de reenvio, e o cliente ficaria com
 * "Aguardando mensagem" para sempre.
 */
const { proto, areJidsSameUser } = require('@whiskeysockets/baileys');
const pino = require('pino');
const baileys = require('../../utils/baileys');

const silent = pino({ level: 'silent' });

// Notificações que mantêm a conexão e o pareamento; o resto só é confirmado
// (`privacy_token` traz o passe que o WhatsApp exige nas conversas individuais)
const NOTIFICATIONS = new Set(['encrypt', 'devices', 'link_code_companion_reg', 'privacy_token']);

const BROWSER_QR = ['Ordemfy', 'Chrome', '1.0.0'];
// O pareamento por código recusa nomes que não sejam de sistemas conhecidos
const BROWSER_CODE = ['Mac OS', 'Chrome', '14.4.1'];

/** Cache mínimo com validade, sem temporizador (o do Baileys cria um por cache). */
function tinyCache(ttlMs, max) {
  const map = new Map();
  return {
    get(key) {
      const e = map.get(key);
      if (!e) return undefined;
      if (e.until < Date.now()) {
        map.delete(key);
        return undefined;
      }
      return e.value;
    },
    set(key, value) {
      map.delete(key);
      if (map.size >= max) map.delete(map.keys().next().value);
      map.set(key, { value, until: Date.now() + ttlMs });
      return true;
    },
    del: (key) => (map.delete(key) ? 1 : 0),
    flushAll: () => map.clear(),
  };
}

function createNotifySocket({ auth, version, byCode, getMessage, options }) {
  const sock = baileys.makeWASocket({
    version,
    auth,
    logger: silent,
    browser: byCode ? BROWSER_CODE : BROWSER_QR,
    // "online" aqui faria o celular do lojista parar de notificar
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    fireInitQueries: false,
    emitOwnEvents: false,
    generateHighQualityLinkPreview: false,
    defaultQueryTimeoutMs: 30_000,
    getMessage,
    msgRetryCounterCache: tinyCache(3_600_000, 200),
    userDevicesCache: tinyCache(300_000, 50),
    callOfferCache: tinyCache(1000, 1),
    placeholderResendCache: tinyCache(60_000, 20),
    ...options,
  });

  makeSendOnly(sock, auth.creds);
  return sock;
}

function makeSendOnly(sock, creds) {
  const { ws } = sock;
  const passthrough = (event) => {
    const original = ws.listeners(event);
    ws.removeAllListeners(event);
    return (node) => original.forEach((fn) => fn(node));
  };
  const ack = (node) => {
    const { attrs } = node;
    const reply = { id: attrs.id, to: attrs.from, class: node.tag };
    for (const k of ['participant', 'recipient', 'type']) if (attrs[k]) reply[k] = attrs[k];
    if (node.tag === 'message') reply.from = creds.me?.id;
    Promise.resolve(sock.sendNode({ tag: 'ack', attrs: reply })).catch(() => {});
  };

  const handleMessage = passthrough('CB:message');
  ws.on('CB:message', (node) => {
    // Mensagem de serviço do próprio celular (chaves, fim do pareamento): sem
    // responder a ela o aparelho fica em "sincronizando". Não é conversa.
    const fromMe =
      areJidsSameUser(node.attrs.from, creds.me?.id) ||
      areJidsSameUser(node.attrs.from, creds.me?.lid);
    if (node.attrs.category === 'peer' && fromMe) return handleMessage(node);
    ack(node);
    // O envelope de mensagem do próprio lojista traz o nome de exibição dele, que
    // o cliente vê no aviso. O conteúdo continua fechado.
    const name = fromMe && node.attrs.notify;
    if (name && name !== creds.me.name) sock.ev.emit('creds.update', { me: { ...creds.me, name } });
    return undefined;
  });

  // Ao saber o nome, o Baileys manda uma presença sem tipo, que vale como
  // "online" e calaria as notificações do celular: desfaz em seguida.
  sock.ev.on('creds.update', ({ me }) => {
    if (me?.name) Promise.resolve(sock.sendPresenceUpdate('unavailable')).catch(() => {});
  });

  // Status dos contatos: sem confirmação o WhatsApp derruba a conexão a cada 50 min
  ws.removeAllListeners('CB:status');
  ws.on('CB:status', ack);

  const handleNotification = passthrough('CB:notification');
  ws.on('CB:notification', (node) => {
    if (NOTIFICATIONS.has(node.attrs.type)) handleNotification(node);
    else ack(node);
  });

  ws.removeAllListeners('CB:call');
  ws.on('CB:call', ack);
  ws.removeAllListeners('CB:presence');
  ws.removeAllListeners('CB:chatstate');

  // O padrão baixaria a lista de todos os grupos da loja
  ws.removeAllListeners('CB:ib,,dirty');
  ws.on('CB:ib,,dirty', (node) => {
    const type = Array.isArray(node.content) && node.content[0]?.attrs?.type;
    if (type) Promise.resolve(sock.cleanDirtyBits(type)).catch(() => {});
  });
}

/**
 * Envia e espera a confirmação do servidor. `sendMessage` do Baileys resolve
 * quando os bytes saem do processo, o que não prova que o WhatsApp recebeu.
 */
async function sendTextConfirmed(sock, jid, text, messageId, ackTimeoutMs) {
  let finish;
  const acked = new Promise((resolve) => { finish = resolve; });
  const onReply = (node) => finish({ rejected: node.tag === 'ack' ? node.attrs.error : undefined });
  const onUpdate = (u) => u.connection === 'close' && finish({ error: 'connection_closed' });
  const tag = `TAG:${messageId}`;
  let timer;
  sock.ws.on(tag, onReply);
  sock.ev.on('connection.update', onUpdate);
  try {
    // linkPreview null: não busca o site do link a partir do servidor
    await sock.sendMessage(jid, { text, linkPreview: null }, { messageId });
    timer = setTimeout(() => finish({ error: 'ack_timeout' }), ackTimeoutMs);
    return await acked;
  } finally {
    clearTimeout(timer);
    sock.ws.off(tag, onReply);
    sock.ev.off('connection.update', onUpdate);
  }
}

const textMessage = (text) => proto.Message.fromObject({ extendedTextMessage: { text } });

module.exports = { createNotifySocket, sendTextConfirmed, textMessage };
