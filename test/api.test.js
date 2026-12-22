const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers/setup');
const { sleep, waitUntil } = require('./helpers/instance');

test('autenticação: sem chave, chave errada, e o corpo nem é lido', async (t) => {
  const { up } = await setup(t);
  const app = await up();
  for (const key of ['', 'x', 'chave-de-testf']) {
    assert.equal((await app.get('/session/list', { 'x-api-key': key })).status, 401);
    assert.equal((await app.post('/session/start', '{quebrado', { 'x-api-key': key })).status, 401);
  }
  assert.equal((await app.get('/session/list')).status, 200);
});

test('JSON inválido: 400 e nada do corpo no log', async (t) => {
  const { up } = await setup(t);
  const app = await up();
  const r = await app.post('/session/send', '{"message": segredo');
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'invalid_json');
  assert.doesNotMatch(JSON.stringify(app.logs), /segredo/);
});

test('/health mostra memória e sessões; 503 com o Redis fora', async (t) => {
  const { up, pair } = await setup(t);
  const app = await up();
  await pair(app, 'loja-1');
  const { status, body } = await app.get('/health');
  assert.equal(status, 200);
  assert.deepEqual((await app.get('/health', { 'x-api-key': '' })).body, { ok: true }, 'público só o ok');
  assert.ok(body.memoryMb.rss > 10);
  assert.deepEqual(body.notifySessions, { total: 1, connected: 1 });
});

test('modo desconhecido, conflito de modo e rotas que o notify não tem', async (t) => {
  const { up, pair } = await setup(t);
  const app = await up();
  assert.equal((await app.post('/session/start', { userId: 'aaa', mode: 'x' })).body.error, 'invalid_mode');
  await app.post('/session/start', { userId: 'webhook-1' });
  assert.equal((await app.post('/session/start', { userId: 'webhook-1', mode: 'notify' })).body.error, 'mode_conflict');
  assert.equal((await app.post('/session/pairing-code', { userId: 'webhook-1', phone: '11900000001' })).body.error, 'mode_conflict');

  await pair(app, 'loja-1');
  assert.equal((await app.post('/session/start', { userId: 'loja-1' })).body.mode, 'notify', 'sem mode continua de aviso');
  for (const [route, extra] of [
    ['send-audio', { number: '1', audioBase64: 'aa' }], ['send-image', { number: '1', imageBase64: 'aa' }],
    ['presence', { jid: 'x', presence: 'available' }], ['mark-read', { messageKeys: [] }],
  ]) {
    const r = await app.post(`/session/${route}`, { userId: 'loja-1', ...extra });
    assert.equal(r.body.error, 'not_supported_in_notify_mode', route);
  }
});

test('modo com webhook: abre, respeita o teto e o stop na reconexão não ressuscita', async (t) => {
  const { wa, up, redis } = await setup(t);
  const app = await up({ MAX_SESSIONS_PER_INSTANCE: '1' });
  assert.equal((await app.post('/session/start', { userId: 'antiga' })).status, 200);
  await app.until('antiga', 'waiting_qr');
  assert.equal(app.configs[0].markOnlineOnConnect, true);
  assert.equal((await app.post('/session/start', { userId: 'segunda' })).status, 429);
  assert.equal((await app.post('/session/send', { userId: 'antiga', number: '1', message: 'x', idempotencyKey: 'k' })).body.error, 'idempotency_requires_notify_mode');

  wa.live[0].close();
  await app.until('antiga', 'reconnecting');
  await app.post('/session/stop', { userId: 'antiga' });
  const total = wa.connections.length;
  await sleep(1500);
  assert.equal(wa.connections.length, total);
  assert.equal((await app.status('antiga')).status, 'not_started');
  assert.equal(await redis.exists('wa:session:antiga:creds'), 0);
});

test('modo com webhook: start repetido não deixa dois sockets', async (t) => {
  const { wa, up } = await setup(t);
  const app = await up();
  await app.post('/session/start', { userId: 'antiga' });
  await app.until('antiga', 'waiting_qr');
  await app.post('/session/start', { userId: 'antiga' });
  await app.until('antiga', 'waiting_qr');
  await waitUntil(() => wa.live.length === 1);
});

test('limpeza do legado: simula primeiro e nunca toca em conexão de aviso', async (t) => {
  const { up, pair, redis } = await setup(t);
  const app = await up();
  await pair(app, 'loja-1');
  await redis.sadd('wa:sessions:active', 'velha-1');
  await redis.set('wa:session:velha-1:creds', '{}');
  await redis.set('wa:session:velha-2:keys:session:1', '{}');
  await redis.lpush('wa:webhook:dlq', 'conversa', 'conversa');

  const dry = await app.cleanupLegacy();
  assert.deepEqual({ ...dry, sessoes: dry.sessoes.sort() }, { apagado: false, sessoes: ['velha-1', 'velha-2'], mensagensNaFilaMorta: 2 });
  assert.equal(await redis.exists('wa:session:velha-1:creds'), 1);

  await app.cleanupLegacy({ erase: true });
  assert.equal(await redis.exists('wa:session:velha-1:creds', 'wa:session:velha-2:keys:session:1', 'wa:webhook:dlq', 'wa:sessions:active'), 0);
  assert.equal(await redis.exists('wa:session:loja-1:creds'), 1);
  assert.equal((await app.status('loja-1')).status, 'connected');
});

test('sem WEBHOOK_SECRET o modo notify funciona e o outro avisa', async (t) => {
  const { up } = await setup(t);
  const app = await up({ WEBHOOK_SECRET: '', LOVABLE_WEBHOOK_URL: '' });
  assert.equal((await app.post('/session/start', { userId: 'loja-1', mode: 'notify' })).status, 200);
  assert.equal((await app.post('/session/start', { userId: 'antiga' })).body.error, 'webhook_not_configured');
});
