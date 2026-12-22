const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers/setup');
const { sleep, waitUntil } = require('./helpers/instance');

const ID = '3f0c1a52-9d1b-4a57-8f1e-0c5d1f1f0a01';
const HOST = 's.whatsapp.net';
const CLIENTE = '5511987654321';

async function ready(t, env) {
  const ctx = await setup(t);
  ctx.wa.addAccount(CLIENTE);
  const app = await ctx.up(env);
  await ctx.pair(app, ID);
  const send = (over = {}, on = app) =>
    on.post('/session/send', { userId: ID, number: '11987654321', message: 'Sua OS está pronta', ...over });
  return { ...ctx, app, send };
}

test('envia, e a repetição devolve o mesmo resultado sem reenviar', async (t) => {
  const { wa, app, send, redis } = await ready(t);
  const a = await send({ idempotencyKey: 'os-1:pronta' });
  assert.equal(a.status, 200);
  assert.deepEqual(a.body, {
    ok: true, status: 'sent', to: `${CLIENTE}@${HOST}`, id: a.body.id, idempotencyKey: 'os-1:pronta', replayed: false,
  });
  assert.equal(wa.messages[0].text, 'Sua OS está pronta');
  const b = await send({ idempotencyKey: 'os-1:pronta' });
  assert.deepEqual(b.body, { ...a.body, replayed: true });
  assert.equal(wa.messages.length, 1);

  const c = await send({ idempotencyKey: 'os-1:pronta', message: 'Outro texto' });
  assert.equal(c.status, 409);
  assert.equal(c.body.error, 'idempotency_key_conflict');
  // Quem repete com outro texto fica sabendo que o primeiro saiu
  assert.deepEqual([c.body.state, c.body.id], ['sent', a.body.id]);

  // Nem telefone nem texto no log, e o registro concluído não guarda o texto
  assert.doesNotMatch(JSON.stringify(app.logs), /987654321|Sua OS/);
  assert.doesNotMatch(await redis.get(`wa:notify:job:${ID}:os-1:pronta`), /Sua OS/);
});

test('pedidos iguais ao mesmo tempo saem uma vez só', async (t) => {
  const { wa, send } = await ready(t);
  const all = await Promise.all(Array.from({ length: 5 }, () => send({ idempotencyKey: 'dup' })));
  assert.deepEqual(all.map((r) => r.status), [200, 200, 200, 200, 200]);
  assert.equal(new Set(all.map((r) => r.body.id)).size, 1);
  assert.equal(wa.messages.length, 1);
});

test('queda no meio do envio: a nova instância repete com o mesmo ID', async (t) => {
  const { wa, app, send, up } = await ready(t);
  wa.muteAcks = true; // o servidor recebeu, mas a confirmação não chegou
  const pending = send({ idempotencyKey: 'queda' }).catch(() => null);
  await waitUntil(() => wa.messages.length === 1);
  await app.kill();
  await pending;
  wa.muteAcks = false;

  const b = await up();
  b.notify.startMaintenance();
  await b.until(ID, 'connected');
  const r = await send({ idempotencyKey: 'queda' }, b);
  assert.equal(r.status, 200);
  assert.equal(new Set(wa.messages.map((m) => m.id)).size, 1, 'mesmo ID de mensagem');
  assert.equal(r.body.id, wa.messages[0].id);
});

test('conexão cai antes da confirmação: repete sozinho ao voltar', async (t) => {
  const { wa, send } = await ready(t);
  wa.muteAcks = true;
  wa.once('message', ({ conn }) => { wa.muteAcks = false; conn.close(); });
  const r = await send({ idempotencyKey: 'caiu' });
  assert.equal(r.status, 200);
  assert.deepEqual(wa.messages.map((m) => m.id), [r.body.id, r.body.id]);
});

test('sem confirmação nenhuma: desiste com send_failed', async (t) => {
  const { wa, send } = await ready(t, { NOTIFY_MAX_ATTEMPTS: '2', NOTIFY_ACK_TIMEOUT_MS: '50' });
  wa.muteAcks = true;
  const r = await send({ idempotencyKey: 'mudo' });
  assert.equal(r.status, 502);
  assert.equal(r.body.error, 'send_failed');
  assert.equal(wa.messages.length, 2);
});

test('9º dígito: envia para a grafia registrada', async (t) => {
  const { wa, send } = await ready(t);
  wa.accounts.clear();
  wa.addAccount('551187654321'); // conta antiga, só sem o 9
  for (const n of ['11987654321', '5511987654321', '1187654321', '551187654321']) {
    assert.equal((await send({ number: n })).body.to, `551187654321@${HOST}`, n);
  }
  wa.accounts.clear();
  wa.addAccount(CLIENTE); // só com o 9
  assert.equal((await send({ number: '1187654321' })).body.to, `${CLIENTE}@${HOST}`);
});

test('número sem WhatsApp: 422 e a repetição não consulta de novo', async (t) => {
  const { wa, send } = await ready(t);
  const r = await send({ number: '11911112222', idempotencyKey: 'sem-wa' });
  assert.equal(r.status, 422);
  assert.equal(r.body.error, 'number_not_on_whatsapp');
  assert.equal((await send({ number: '11911112222', idempotencyKey: 'sem-wa' })).status, 422);
  assert.equal(wa.lookups, 1);
  assert.equal(wa.messages.length, 0);
});

test('recusa do WhatsApp vira 502 com o código', async (t) => {
  const { wa, send } = await ready(t);
  wa.ackError = '463';
  const r = await send({ idempotencyKey: 'rec' });
  assert.equal(r.status, 502);
  assert.equal(r.body.error, 'message_rejected');
  assert.equal(r.body.providerCode, '463');
});

test('ritmo: um por vez, com intervalo; quem não cabe no tempo recebe 202', async (t) => {
  const { wa, send } = await ready(t, {
    NOTIFY_SEND_INTERVAL_MIN_MS: '300', NOTIFY_SEND_INTERVAL_MAX_MS: '400', NOTIFY_HTTP_WAIT_MS: '450',
  });
  const all = await Promise.all([1, 2, 3, 4].map((n) => send({ idempotencyKey: `r${n}`, message: `m${n}` })));
  const queued = all.filter((r) => r.status === 202);
  assert.ok(queued.length >= 2);
  assert.deepEqual(Object.keys(queued[0].body).sort(), ['idempotencyKey', 'ok', 'replayed', 'status']);
  assert.equal(queued[0].body.status, 'queued');
  await waitUntil(() => wa.messages.length === 4);
  const gaps = wa.messages.slice(1).map((m, i) => m.at - wa.messages[i].at);
  assert.ok(gaps.every((g) => g >= 290), `intervalos ${gaps}`);
  await sleep(50);
  assert.equal((await send({ idempotencyKey: 'r4', message: 'm4' })).status, 200);
  assert.equal(wa.messages.length, 4);
});

test('desligamento: responde na hora e a próxima instância envia o que ficou', async (t) => {
  const { wa, app, send, up } = await ready(t, { NOTIFY_SEND_INTERVAL_MIN_MS: '5000', NOTIFY_SEND_INTERVAL_MAX_MS: '5000' });
  const posts = [1, 2, 3].map((n) => send({ idempotencyKey: `d${n}`, message: `m${n}` }));
  await waitUntil(() => wa.messages.length === 1);
  await sleep(50);
  const t0 = Date.now();
  await app.notify.shutdown();
  assert.deepEqual((await Promise.all(posts)).map((r) => r.status), [200, 202, 202]);
  assert.ok(Date.now() - t0 < 2000);
  const late = await send({ idempotencyKey: 'd9' });
  assert.equal(late.status, 503);
  assert.equal(late.body.error, 'shutting_down');

  const b = await up();
  b.notify.startMaintenance();
  await waitUntil(() => wa.messages.length === 3);
  assert.deepEqual(wa.messages.map((m) => m.text), ['m1', 'm2', 'm3']);
});

test('sessão caída: 409; repetição de aviso já enviado ainda responde', async (t) => {
  const { wa, send, app } = await ready(t, { NOTIFY_RECONNECT_GRACE_MS: '100' });
  await send({ idempotencyKey: 'antes' });
  wa.rejectLogin = 503;
  wa.live[0].close();
  await app.until(ID, 'reconnecting');
  await sleep(150);
  const r = await send({ idempotencyKey: 'depois' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'session_not_connected');
  assert.equal((await send({ idempotencyKey: 'antes' })).status, 200);
  const nada = await app.post('/session/send', { userId: 'nunca-existiu', number: '11987654321', message: 'x' });
  assert.equal(nada.status, 409);
});

test('na fila quando a sessão cai: 409 e a chave fica livre', async (t) => {
  const { wa, send, app } = await ready(t, { NOTIFY_RECONNECT_GRACE_MS: '200' });
  app.notify.startMaintenance();
  wa.rejectLogin = 503;
  wa.live[0].close();
  await app.until(ID, 'reconnecting');
  assert.equal((await send({ idempotencyKey: 'livre' })).status, 409);
  wa.rejectLogin = null;
  await app.until(ID, 'connected');
  const r = await send({ idempotencyKey: 'livre' });
  assert.equal(r.status, 200);
  assert.equal(r.body.replayed, false);
  assert.equal(wa.messages.length, 1);
});

test('aviso velho expira em vez de sair atrasado; fila cheia recusa', async (t) => {
  const { wa, send, redis } = await ready(t, { NOTIFY_QUEUE_MAX: '1', NOTIFY_SEND_INTERVAL_MIN_MS: '700', NOTIFY_SEND_INTERVAL_MAX_MS: '700' });
  await send();
  const waiting = send({ idempotencyKey: 'velho' });
  const key = `wa:notify:job:${ID}:velho`;
  const job = JSON.parse(await waitUntil(() => redis.get(key)));
  assert.equal((await send()).body.error, 'queue_full');
  await redis.set(key, JSON.stringify({ ...job, createdAt: Date.now() - 3_600_000 }), 'PX', 60_000);
  const r = await waiting;
  assert.equal(r.status, 410);
  assert.equal(r.body.error, 'expired');
  assert.equal(wa.messages.length, 1);
});

test('reenvio pedido pelo aparelho do cliente, mesmo depois de reiniciar', async (t) => {
  const { wa, app, send, up } = await ready(t);
  const { body } = await send({ idempotencyKey: 'reenvio' });
  await app.close();
  const b = await up();
  b.notify.startMaintenance();
  await b.until(ID, 'connected');

  const conn = await waitUntil(() => wa.live.find((c) => c.ready));
  const retry = (id) => conn.send({
    tag: 'receipt',
    attrs: { id, from: `${CLIENTE}@${HOST}`, type: 'retry', t: '1' },
    content: [{ tag: 'retry', attrs: { count: '1', id, t: '1', v: '1' } }],
  });
  retry('DESCONHECIDO');
  retry(body.id);
  await waitUntil(() => wa.messages.length === 2);
  assert.equal(wa.messages[1].id, body.id);
  assert.equal(wa.messages[1].text, 'Sua OS está pronta');
  await sleep(100);
  assert.equal(wa.messages.length, 2, 'só reenvia o que este servidor mandou');
});

test('mensagem de teste para o próprio número', async (t) => {
  const { wa, send } = await ready(t);
  wa.addAccount('5511900000001');
  const r = await send({ number: '5511900000001', message: 'Teste' });
  assert.equal(r.status, 200);
  assert.equal(wa.messages[0].text, 'Teste');
});

test('entradas inválidas', async (t) => {
  const { send } = await ready(t);
  assert.equal((await send({ number: '12' })).body.error, 'invalid_number');
  assert.equal((await send({ number: '120363@g.us' })).body.error, 'invalid_number');
  assert.equal((await send({ message: 'x'.repeat(4097) })).body.error, 'invalid_message');
  assert.equal((await send({ message: '' })).body.error, 'missing_fields');
  assert.equal((await send({ idempotencyKey: 'com espaço' })).body.error, 'invalid_idempotencyKey');
});
