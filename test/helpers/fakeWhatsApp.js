/**
 * Servidor de WhatsApp de mentira, só em 127.0.0.1.
 *
 * Fala o protocolo de verdade (aperto de mão Noise, nós binários, pareamento
 * por QR e criptografia Signal), então os testes usam o Baileys real, sem
 * nenhum número real e sem sair da máquina.
 */
const { EventEmitter, once } = require('events');
const { WebSocketServer } = require('ws');
const B = require('@whiskeysockets/baileys');

const { Curve, proto, encodeBinaryNode, decodeBinaryNode } = B;
const HOST = 's.whatsapp.net';
const silent = require('pino')({ level: 'silent' });

// Cada conta tem também um identificador privado (LID): é por ele que o
// WhatsApp entrega chaves e aparelhos.
const lidOf = (digits) => `9${digits}`;
const digitsOf = (jid) => {
  const { user, server } = B.jidDecode(jid);
  return server === 'lid' ? user.slice(1) : user;
};

/** Cadeia de certificados que o cliente confere: raiz > intermediário > chave do servidor. */
function makeCertificate(serverKey) {
  const [root, middle] = [Curve.generateKeyPair(), Curve.generateKeyPair()];
  const cert = (serial, issuerSerial, key, signer) => {
    const details = proto.CertChain.NoiseCertificate.Details.encode({ serial, issuerSerial, key }).finish();
    return { details, signature: Curve.sign(signer.private, details) };
  };
  return {
    root: { publicKey: root.public, serial: 0 },
    chain: proto.CertChain.encode({
      intermediate: cert(1, 0, middle.public, root),
      leaf: cert(2, 1, serverKey.public, middle),
    }).finish(),
  };
}
const iv = (n) => {
  const b = Buffer.alloc(12);
  b.writeUInt32BE(n, 8);
  return b;
};

/** Lado servidor do Noise_XX usado pelo WhatsApp Web. */
class ServerNoise {
  constructor() {
    this.hash = Buffer.from(B.NOISE_MODE);
    this.salt = this.hash;
    this.key = this.hash;
    this.counter = 0;
    this.auth(B.NOISE_WA_HEADER);
  }
  auth(data) { this.hash = B.sha256(Buffer.concat([this.hash, data])); }
  async mix(secret) {
    const k = await B.hkdf(Buffer.from(secret), 64, { salt: this.salt, info: '' });
    this.salt = k.subarray(0, 32);
    this.key = k.subarray(32);
    this.counter = 0;
  }
  encrypt(plain) {
    const out = B.aesEncryptGCM(plain, this.key, iv(this.counter++), this.hash);
    this.auth(out);
    return out;
  }
  decrypt(data) {
    const out = B.aesDecryptGCM(data, this.key, iv(this.counter++), this.hash);
    this.auth(data);
    return out;
  }
  async finish() {
    const k = await B.hkdf(Buffer.alloc(0), 64, { salt: this.salt, info: '' });
    const [read, write] = [k.subarray(0, 32), k.subarray(32)];
    let r = 0;
    let w = 0;
    const none = Buffer.alloc(0);
    this.open = (d) => B.aesDecryptGCM(d, read, iv(r++), none);
    this.seal = (d) => B.aesEncryptGCM(d, write, iv(w++), none);
  }
}

class Connection extends EventEmitter {
  constructor(server, ws) {
    super();
    this.server = server;
    this.ws = ws;
    this.received = []; // nós que o cliente mandou
    this.buffer = Buffer.alloc(0);
    this.intro = true;
    this.frames = [];
    this.pump = Promise.resolve();
    ws.on('message', (d) => this.onData(d));
    ws.on('close', () => { this.closed = true; this.emit('gone'); });
    ws.on('error', () => {});
  }

  onData(data) {
    this.buffer = Buffer.concat([this.buffer, data]);
    if (this.intro) {
      this.buffer = this.buffer.subarray(B.NOISE_WA_HEADER.length);
      this.intro = false;
    }
    while (this.buffer.length >= 3) {
      const size = this.buffer.readUIntBE(0, 3);
      if (this.buffer.length < size + 3) break;
      const frame = this.buffer.subarray(3, size + 3);
      this.buffer = this.buffer.subarray(size + 3);
      this.pump = this.pump.then(() => this.onFrame(frame)).catch((e) => this.server.errors.push(e));
    }
  }

  raw(data) {
    if (this.closed) return;
    const head = Buffer.alloc(3);
    head.writeUIntBE(data.length, 0, 3);
    this.ws.send(Buffer.concat([head, data]));
  }

  send(node) { this.raw(this.noise.seal(encodeBinaryNode(node))); }

  async onFrame(frame) {
    if (!this.noise) return this.hello(frame);
    if (!this.noise.open) return this.clientFinish(frame);
    const node = await decodeBinaryNode(this.noise.open(frame));
    this.received.push(node);
    return this.server.handle(this, node);
  }

  async hello(frame) {
    const { clientHello } = proto.HandshakeMessage.decode(frame);
    const n = (this.noise = new ServerNoise());
    n.auth(clientHello.ephemeral);
    const eph = Curve.generateKeyPair();
    const fixed = this.server.staticKey;
    this.eph = eph;
    n.auth(eph.public);
    await n.mix(Curve.sharedKey(eph.private, clientHello.ephemeral));
    const encStatic = n.encrypt(fixed.public);
    await n.mix(Curve.sharedKey(fixed.private, clientHello.ephemeral));
    const payload = n.encrypt(this.server.certificate);
    this.raw(proto.HandshakeMessage.encode({
      serverHello: { ephemeral: eph.public, static: encStatic, payload },
    }).finish());
  }

  async clientFinish(frame) {
    const { clientFinish } = proto.HandshakeMessage.decode(frame);
    const n = this.noise;
    const clientStatic = n.decrypt(clientFinish.static);
    await n.mix(Curve.sharedKey(this.eph.private, clientStatic));
    this.payload = proto.ClientPayload.decode(n.decrypt(clientFinish.payload));
    await n.finish();
    // Na internet há sempre um ida e volta aqui; sem ele o Baileys recebe o
    // primeiro quadro antes de terminar de trocar as chaves
    setTimeout(() => !this.closed && this.server.onLogin(this), 15);
  }

  close() { this.ws.close(); }

  streamError(code) {
    this.send({ tag: 'stream:error', attrs: { code: String(code) } });
    this.close();
  }

  failure(reason) { this.send({ tag: 'failure', attrs: { reason: String(reason) } }); }
}

/** Aparelho do cliente final, com chaves Signal próprias. */
function makeRecipient() {
  const creds = B.initAuthCreds();
  const store = {};
  const keys = {
    get: async (type, ids) =>
      Object.fromEntries(ids.filter((i) => store[type]?.[i]).map((i) => [i, store[type][i]])),
    set: async (data) => {
      for (const t of Object.keys(data)) {
        if (t === 'pre-key') continue; // a mesma chave serve a todos os pedidos
        store[t] = { ...store[t], ...data[t] };
      }
    },
  };
  const preKey = Curve.generateKeyPair();
  store['pre-key'] = { 1: preKey };
  const auth = { creds, keys: B.addTransactionCapability(keys, silent, { maxCommitRetries: 1, delayBetweenTriesMs: 1 }) };
  const repo = B.DEFAULT_CONNECTION_CONFIG.makeSignalRepository(auth, silent, async () => []);
  return { creds, preKey, repo };
}

class FakeWhatsApp extends EventEmitter {
  constructor() {
    super();
    this.staticKey = Curve.generateKeyPair();
    const { root, chain } = makeCertificate(this.staticKey);
    this.certificateRoot = root;
    this.certificate = chain;
    this.connections = [];
    this.messages = []; // { id, to, from, text, node, conn }
    this.accounts = new Map(); // dígitos digitados -> dígitos registrados
    this.recipients = new Map();
    this.removed = []; // aparelhos removidos por logout
    this.errors = [];
    this.qrCount = 6;
    this.lookups = 0;
    this.refusedKeys = 0;
    this.ackError = null;
    this.muteAcks = false;
    this.nextDevice = 1;
  }

  async start({ port = 0, server } = {}) {
    this.wss = new WebSocketServer(server ? { server } : { port, host: '127.0.0.1' });
    this.wss.on('connection', (ws) => {
      const c = new Connection(this, ws);
      this.connections.push(c);
    });
    if (!server) await once(this.wss, 'listening');
    return this;
  }

  get url() { return `ws://127.0.0.1:${this.wss.address().port}/`; }
  get live() { return this.connections.filter((c) => !c.closed); }

  async stop() {
    this.wss.clients.forEach((c) => c.terminate());
    await new Promise((r) => { this.wss.close(r); });
  }

  /** Registra um cliente; `alias` são outras grafias que levam à mesma conta. */
  addAccount(digits, ...alias) {
    [digits, ...alias].forEach((d) => this.accounts.set(d, digits));
  }

  recipient(jid) {
    const digits = digitsOf(jid);
    if (!this.recipients.has(digits)) this.recipients.set(digits, makeRecipient());
    return this.recipients.get(digits);
  }

  onLogin(conn) {
    if (conn.payload.username) {
      conn.device = conn.payload.device || 0;
      conn.user = String(conn.payload.username);
      conn.jid = `${conn.user}:${conn.device}@${HOST}`;
      if (this.rejectLogin) return conn.failure(this.rejectLogin);
      for (const c of this.live) {
        if (c !== conn && c.jid === conn.jid && c.ready) c.streamError(440); // tomou o lugar
      }
      conn.ready = true;
      conn.send({ tag: 'success', attrs: { lid: `${lidOf(conn.user)}@lid` } });
      conn.send({ tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '0' } }] });
      this.emit('login', conn);
      return undefined;
    }
    conn.pairing = true;
    conn.send({
      tag: 'iq',
      attrs: { from: HOST, type: 'set', id: 'pair1', xmlns: 'md' },
      content: [{
        tag: 'pair-device',
        attrs: {},
        content: Array.from({ length: this.qrCount }, (_, i) => ({
          tag: 'ref', attrs: {}, content: Buffer.from(`ref-${i}`),
        })),
      }],
    });
    this.emit('pairing', conn);
    return undefined;
  }

  /** O lojista leu o QR com o celular `phone`. */
  scan(conn, phone, advSecret) {
    const identity = conn.payload.devicePairingData.eIdent;
    const account = Curve.generateKeyPair();
    const details = proto.ADVDeviceIdentity.encode({ rawId: 1, timestamp: 1, keyIndex: 1 }).finish();
    const signature = Curve.sign(
      account.private, Buffer.concat([Buffer.from([6, 0]), details, identity])
    );
    const signed = proto.ADVSignedDeviceIdentity.encode({
      details, accountSignatureKey: account.public, accountSignature: signature,
    }).finish();
    const device = this.nextDevice++;
    conn.send({
      tag: 'iq',
      attrs: { from: HOST, type: 'set', id: 'pair2', xmlns: 'md' },
      content: [{
        tag: 'pair-success',
        attrs: {},
        content: [
          {
            tag: 'device-identity',
            attrs: {},
            content: proto.ADVSignedDeviceIdentityHMAC.encode({
              details: signed, hmac: B.hmacSign(signed, Buffer.from(advSecret, 'base64')),
            }).finish(),
          },
          { tag: 'device', attrs: { jid: `${phone}:${device}@${HOST}`, lid: `${lidOf(phone)}:${device}@lid` } },
          { tag: 'platform', attrs: { name: 'android' } },
        ],
      }],
    });
    setTimeout(() => conn.streamError(515), 30);
  }

  async handle(conn, node) {
    this.emit('node', node, conn);
    if (node.tag === 'message') return this.onMessage(conn, node);
    if (node.tag !== 'iq' || node.attrs.type === 'result') return undefined;
    const child = Array.isArray(node.content) ? node.content[0] : undefined;
    const reply = (content) =>
      conn.send({ tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: HOST }, content });
    if (child?.tag === 'remove-companion-device') {
      this.removed.push(child.attrs.jid);
      return reply();
    }
    if (child?.tag === 'count') return reply([{ tag: 'count', attrs: { value: '30' } }]);
    if (child?.tag === 'usync') return this.onUsync(node, child, reply);
    // Desde dez/2026 o WhatsApp recusa pedido de chaves pelo número de telefone
    if (child?.tag === 'key' && child.content.some((u) => B.jidDecode(u.attrs.jid).server !== 'lid')) {
      this.refusedKeys += 1;
      return conn.send({
        tag: 'iq',
        attrs: { id: node.attrs.id, type: 'error', from: HOST },
        content: [{ tag: 'error', attrs: { code: '400', text: 'bad-request' } }],
      });
    }
    if (child?.tag === 'key') return reply([{ tag: 'list', attrs: {}, content: child.content.map((u) => this.bundle(u.attrs.jid)) }]);
    return reply();
  }

  onUsync(node, usync, reply) {
    const query = usync.content.find((c) => c.tag === 'query').content.map((c) => c.tag);
    const users = usync.content.find((c) => c.tag === 'list').content;
    let list;
    if (query.includes('contact')) {
      this.lookups += 1;
      if (this.muteLookups) return undefined;
      list = users.map((u) => {
        const typed = u.content.find((c) => c.tag === 'contact').content.toString().replace(/\D/g, '');
        const real = this.accounts.get(typed);
        return {
          tag: 'user',
          attrs: { jid: `${real || typed}@${HOST}` },
          content: [{ tag: 'contact', attrs: { type: real ? 'in' : 'out' } }],
        };
      });
    } else {
      list = users.map((u) => ({
        tag: 'user',
        attrs: { jid: u.attrs.jid },
        content: [
          ...(query.includes('devices') ? [{
            tag: 'devices',
            attrs: {},
            content: [{ tag: 'device-list', attrs: {}, content: [{ tag: 'device', attrs: { id: '0' } }] }],
          }] : []),
          { tag: 'lid', attrs: { val: `${lidOf(digitsOf(u.attrs.jid))}@lid` } },
        ],
      }));
    }
    return reply([{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: list }] }]);
  }

  bundle(jid) {
    const { creds, preKey } = this.recipient(jid);
    return {
      tag: 'user',
      attrs: { jid },
      content: [
        { tag: 'registration', attrs: {}, content: B.encodeBigEndian(creds.registrationId) },
        { tag: 'type', attrs: {}, content: Buffer.from([5]) },
        { tag: 'identity', attrs: {}, content: creds.signedIdentityKey.public },
        {
          tag: 'skey',
          attrs: {},
          content: [
            { tag: 'id', attrs: {}, content: B.encodeBigEndian(creds.signedPreKey.keyId, 3) },
            { tag: 'value', attrs: {}, content: creds.signedPreKey.keyPair.public },
            { tag: 'signature', attrs: {}, content: creds.signedPreKey.signature },
          ],
        },
        {
          tag: 'key',
          attrs: {},
          content: [
            { tag: 'id', attrs: {}, content: B.encodeBigEndian(1, 3) },
            { tag: 'value', attrs: {}, content: preKey.public },
          ],
        },
      ],
    };
  }

  async onMessage(conn, node) {
    const { id, to } = node.attrs;
    if (node.attrs.category === 'peer') return;
    const user = digitsOf(to);
    const targets = node.content.find((c) => c.tag === 'participants').content;
    const target = targets.find((t) => digitsOf(t.attrs.jid) === user);
    const { type } = target.content[0].attrs;
    const plain = await this.recipient(target.attrs.jid).repo.decryptMessage({
      jid: conn.jid, type, ciphertext: target.content[0].content,
    });
    const message = proto.Message.decode(B.unpadRandomMax16(plain));
    const inner = message.deviceSentMessage?.message || message;
    this.messages.push({ id, to, conn, node, at: Date.now(), text: inner.extendedTextMessage?.text });
    this.emit('message', this.messages.at(-1));
    if (this.muteAcks) return;
    conn.send({
      tag: 'ack',
      attrs: { id, class: 'message', from: to, t: '1', ...(this.ackError && { error: this.ackError }) },
    });
  }
}

module.exports = { FakeWhatsApp };
