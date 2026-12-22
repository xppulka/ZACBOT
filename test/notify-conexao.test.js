const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers/setup');
const { sleep, waitUntil } = require('./helpers/instance');

const ID = '3f0c1a52-9d1b-4a57-8f1e-0c5d1f1f0a01';
const HOST = 's.whatsapp.net';

test('pareia pelo QR, informa o número e guarda as credenciais', async (t) => {
  const { up, pair, redis } = await setup(t);
  const app = await up();
  assert.equal((await app.status(ID)).status, 'not_started');
  const s = await pair(app, ID, '5511900000001');
  assert.equal(s.phone, '5511900000001');
  assert.equal(s.lastError, null);
  assert.equal(s.qr, null);
  assert.equal(await redis.exists(`wa:session:${ID}:creds`), 1);
  assert.equal(await redis.sismember('wa:sessions:active', ID), 0, 'fora do índice do modo webhook');
});

test('modo notify: só confirma mensagens recebidas, sem abrir, registrar nem repassar', async (t) => {
  const { wa, up, pair } = await setup(t);
  const app = await up();
  const fetched = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, ...a) => { fetched.push(String(url)); return realFetch(url, ...a); };
  t.after(() => { globalThis.fetch = realFetch; });

  await pair(app, ID);
  const [conn] = wa.live;
  const cfg = app.configs.at(-1);
  assert.equal(cfg.markOnlineOnConnect, false);
  assert.equal(cfg.syncFullHistory, false);
  assert.equal(cfg.shouldSyncHistoryMessage(), false);

  const from = `5511977776666@${HOST}`;
  conn.received.length = 0;
  conn.send({
    tag: 'message',
    attrs: { id: 'IN1', from, type: 'text', t: '1', notify: 'Cliente Secreto' },
    content: [{ tag: 'enc', attrs: { v: '2', type: 'pkmsg' }, content: Buffer.from('conteudo') }],
  });
  conn.send({ tag: 'call', attrs: { id: 'C1', from, t: '1' }, content: [{ tag: 'offer', attrs: { 'call-id': 'x', from } }] });
  conn.send({ tag: 'notification', attrs: { id: 'N1', from, type: 'picture', t: '1' }, content: [{ tag: 'set', attrs: {} }] });
  conn.send({
    tag: 'status',
    attrs: { id: 'S1', from: 'status@broadcast', participant: from, type: 'text', t: '1' },
    content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: Buffer.from('conteudo') }],
  });
  conn.send({ tag: 'chatstate', attrs: { from } }); // vazio: derruba o Baileys padrão
  conn.send({ tag: 'ib', attrs: {}, content: [{ tag: 'dirty', attrs: { type: 'groups' } }] });

  const acks = await waitUntil(() => {
    const a = conn.received.filter((n) => n.tag === 'ack').map((n) => n.attrs.id);
    return a.length === 4 && a;
  });
  assert.deepEqual(acks.sort(), ['C1', 'IN1', 'N1', 'S1']);
  await sleep(150);
  assert.equal(conn.received.some((n) => n.tag === 'receipt'), false, 'não pede reenvio nem marca leitura');
  assert.equal(conn.received.some((n) => n.content?.[0]?.tag === 'participating'), false, 'não lista grupos');
  assert.equal(fetched.some((u) => u.includes('nunca')), false, 'webhook não é chamado');
  const logs = JSON.stringify(app.logs);
  assert.doesNotMatch(logs, /977776666|Secreto|conteudo|5511900000001/);
});

test('nunca se anuncia online', async (t) => {
  const { wa, up, pair } = await setup(t);
  const app = await up();
  const presence = [];
  wa.on('node', (n) => n.tag === 'presence' && presence.push(n.attrs));
  wa.addAccount('5511987654321');
  await pair(app, ID);
  await app.post('/session/send', { userId: ID, number: '11987654321', message: 'Oi' });
  assert.equal(presence.some((p) => p.type === 'available'), false);

  // Mensagem que o lojista mandou pelo celular: aproveita só o nome do envelope
  const [conn] = wa.live;
  conn.send({
    tag: 'message',
    attrs: { id: 'M1', from: `5511900000001@${HOST}`, recipient: `5511987654321@${HOST}`, notify: 'Loja X', t: '1', type: 'text' },
    content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from('x') }],
  });
  await waitUntil(() => presence.some((p) => p.type === 'unavailable'));
  await sleep(50);
  assert.deepEqual(presence.at(-1), { name: 'Loja X', type: 'unavailable' });
});

test('QR sem leitura vira qr_expired e para; start gera outro', async (t) => {
  const { wa, up, redis } = await setup(t);
  wa.qrCount = 2;
  const app = await up({}, { qrTimeout: 500 });
  await app.post('/session/start', { userId: ID, mode: 'notify' });
  const waiting = await app.until(ID, 'waiting_qr');
  assert.match(waiting.qr, /^data:image\/png;base64,/);
  const s = await app.until(ID, 'qr_expired');
  assert.equal(s.qr, null);
  assert.equal(s.lastError, 'qr_expired');
  const total = wa.connections.length;
  await sleep(400);
  assert.equal(wa.connections.length, total, 'não reconecta sozinho');
  assert.equal(await redis.exists(`wa:session:${ID}:creds`), 0);
  assert.equal(app.notify.counts().total, 0, 'não ocupa memória');

  assert.equal((await app.post('/session/start', { userId: ID, mode: 'notify' })).status, 200);
  await app.until(ID, 'waiting_qr');
});

test('código de pareamento', async (t) => {
  const { wa, up } = await setup(t);
  const app = await up();
  const nodes = [];
  wa.on('node', (n) => n.content?.[0]?.tag === 'link_code_companion_reg' && nodes.push(n.content[0]));

  assert.equal((await app.post('/session/pairing-code', { userId: ID })).status, 400);
  assert.equal((await app.post('/session/pairing-code', { userId: ID, phone: '12' })).body.error, 'invalid_phone');

  const r = await app.post('/session/pairing-code', { userId: ID, phone: '(11) 90000-0001' });
  assert.equal(r.status, 200);
  assert.match(r.body.code, /^[A-Z0-9]{8}$/);
  assert.equal(nodes[0].attrs.jid, `5511900000001@${HOST}`);
  const s = await app.status(ID);
  assert.equal(s.status, 'waiting_qr');
  assert.equal(s.pairingCode, r.body.code);
  assert.equal(s.qr, null);

  const again = await app.post('/session/pairing-code', { userId: ID, phone: '11900000001' });
  assert.equal(again.body.code, r.body.code, 'toque repetido mantém o código');

  const conn = wa.live.findLast((c) => c.pairing);
  wa.scan(conn, '5511900000001', app.configs.at(-1).auth.creds.advSecretKey);
  await app.until(ID, 'connected');
  assert.equal((await app.post('/session/pairing-code', { userId: ID, phone: '11900000001' })).body.error, 'already_paired');
});

test('troca do QR pelo código no meio do caminho', async (t) => {
  const { up } = await setup(t);
  const app = await up();
  await app.post('/session/start', { userId: ID, mode: 'notify' });
  await app.until(ID, 'waiting_qr');
  const r = await app.post('/session/pairing-code', { userId: ID, phone: '11900000001' });
  assert.equal(r.status, 200);
  assert.equal((await app.status(ID)).qr, null);
});

test('status-batch: várias de uma vez, sem QR', async (t) => {
  const { up, pair } = await setup(t);
  const app = await up();
  await pair(app, ID);
  await app.post('/session/start', { userId: 'outra-conexao', mode: 'notify' });
  await app.until('outra-conexao', 'waiting_qr');
  const r = await app.post('/session/status-batch', { userIds: [ID, 'nao-existe', 'outra-conexao'] });
  assert.deepEqual(r.body, {
    sessions: [
      { userId: ID, status: 'connected', phone: '5511900000001', lastError: null },
      { userId: 'nao-existe', status: 'not_started', phone: null, lastError: null },
      { userId: 'outra-conexao', status: 'waiting_qr', phone: null, lastError: null },
    ],
  });
  assert.deepEqual((await app.post('/session/status-batch', { userIds: [] })).body, { sessions: [] });
  assert.equal((await app.post('/session/status-batch', { userIds: Array(201).fill(ID) })).status, 400);
  assert.equal((await app.post('/session/status-batch', { userIds: ['a/b'] })).status, 400);
});

test('aparelho removido no celular vira logged_out e limpa tudo', async (t) => {
  const { wa, up, pair, redis } = await setup(t);
  const app = await up();
  await pair(app, ID);
  wa.live[0].failure(401);
  const s = await app.until(ID, 'logged_out');
  assert.equal(s.lastError, 'logged_out');
  await waitUntil(async () => !(await redis.exists(`wa:session:${ID}:creds`)));
  assert.equal(await redis.sismember('wa:notify:paired', ID), 0);
  await waitUntil(async () => !(await redis.exists(`wa:notify:lock:${ID}`)));
});

test('reconexão esgotada continua tentando com intervalo longo', async (t) => {
  const { wa, up, pair } = await setup(t);
  const app = await up({ RECONNECT_MAX_ATTEMPTS: '2', NOTIFY_RECONNECT_LONG_MS: '150' });
  await pair(app, ID);
  wa.rejectLogin = 503;
  wa.live[0].close();
  const s = await app.until(ID, 'disconnected');
  assert.equal(s.lastError, 'service_unavailable');
  assert.equal(s.phone, '5511900000001');
  wa.rejectLogin = null;
  assert.equal((await app.until(ID, 'connected')).lastError, null);
});

test('stop desconecta do celular, limpa e não ressuscita durante a reconexão', async (t) => {
  const { wa, up, pair, redis } = await setup(t);
  const app = await up();
  await pair(app, ID);
  assert.equal((await app.post('/session/stop', { userId: ID })).status, 200);
  assert.equal(wa.removed.length, 1);
  assert.equal((await app.status(ID)).status, 'not_started');

  await pair(app, ID);
  wa.rejectLogin = 503;
  wa.live[0].close();
  await app.until(ID, 'reconnecting');
  await app.post('/session/stop', { userId: ID });
  wa.rejectLogin = null;
  const total = wa.connections.length;
  await sleep(400);
  assert.equal(wa.connections.length, total);
  assert.equal((await app.status(ID)).status, 'not_started');
  assert.equal(await redis.exists(`wa:session:${ID}:creds`, `wa:notify:lock:${ID}`, `wa:notify:state:${ID}`), 0);
});

test('teto de sessões por instância', async (t) => {
  const { up } = await setup(t);
  const app = await up({ MAX_SESSIONS_PER_INSTANCE: '2' });
  const start = (userId) => app.post('/session/start', { userId, mode: 'notify' });
  const codes = (await Promise.all(['aaa', 'bbb', 'ccc'].map(start))).map((r) => r.status);
  assert.deepEqual(codes.sort(), [200, 200, 429]);
});

test('duas instâncias: uma conexão só, e qualquer uma atende', async (t) => {
  const { wa, up, pair } = await setup(t);
  wa.addAccount('5511987654321');
  const env = { NOTIFY_LOCK_TTL_MS: '20000' }; // as duas dividem o mesmo processo
  const a = await up(env);
  await pair(a, ID);
  a.notify.startMaintenance();
  const b = await up(env);
  b.notify.startMaintenance();
  await sleep(500);
  assert.equal(wa.live.length, 1, 'a segunda não disputa a conexão');
  assert.equal(b.notify.counts().total, 0);
  assert.equal((await b.status(ID)).status, 'connected');

  const r = await b.post('/session/send', { userId: ID, number: '11987654321', message: 'Via B', idempotencyKey: 'b1' });
  assert.equal(r.status, 200);
  assert.equal(wa.messages.length, 1);

  // Troca de versão: a antiga sai, a nova assume
  await a.close();
  // Uma leitura só: entre duas, a instância nova pode já estar conectando
  const handover = (await b.status(ID)).status;
  assert.ok(['reconnecting', 'connecting', 'connected'].includes(handover), handover);
  await b.until(ID, 'connected');
  assert.equal(wa.live.length, 1);

  const c = await up();
  await c.post('/session/stop', { userId: ID });
  assert.equal(wa.removed.length, 1, 'stop pedido em outra instância sai do celular');
  assert.equal(b.notify.counts().total, 0);
});

test('queda sem aviso: outra instância assume quando a trava vence', async (t) => {
  const { wa, up, pair } = await setup(t);
  const a = await up();
  await pair(a, ID);
  const b = await up();
  b.notify.startMaintenance();
  await a.kill();
  assert.equal((await b.until(ID, 'connected')).phone, '5511900000001');
  await waitUntil(() => b.notify.counts().connected === 1);
  assert.equal(wa.live.length, 1);
});

test('quem perde a trava larga a conexão', async (t) => {
  const { wa, up, pair, redis } = await setup(t);
  const a = await up();
  await pair(a, ID);
  await redis.set(`wa:notify:lock:${ID}`, 'outra-instancia', 'PX', 5000);
  await a.notify._renewLocks();
  assert.equal(a.notify.counts().total, 0);
  await waitUntil(() => wa.live.length === 0);
});

test('boot restaura no modo notify e em etapas', async (t) => {
  const { wa, up, pair } = await setup(t);
  const a = await up();
  const ids = ['loja-1', 'loja-2', 'loja-3'];
  for (const [i, id] of ids.entries()) await pair(a, id, `551190000000${i + 1}`);
  await a.close();
  await waitUntil(() => wa.live.length === 0);

  const logins = [];
  wa.on('login', () => logins.push(Date.now()));
  const b = await up({ RESTORE_STAGGER_MS: '120' });
  const s = await b.status('loja-1');
  assert.equal(s.status, 'reconnecting');
  assert.equal(s.restoring, true);
  assert.equal(s.phone, '5511900000001');
  await b.notify.startMaintenance();
  for (const id of ids) assert.equal((await b.until(id, 'connected')).mode, 'notify');
  assert.ok(logins.at(-1) - logins[0] >= 200, 'conexões espaçadas');
  assert.equal(b.configs.every((c) => c.markOnlineOnConnect === false), true);
});
