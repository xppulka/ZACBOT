#!/usr/bin/env node
/**
 * Mede a memória por sessão com o Baileys real ligado a um servidor de
 * WhatsApp de mentira (outro processo, TLS em 127.0.0.1). Nenhum número real.
 *
 *   REDIS_URL=redis://127.0.0.1:6379/15 npm run bench:memoria -- 130
 *   MODO=webhook ... para comparar com o modo antigo
 *
 * Usa um Redis de verdade, para as credenciais não contarem neste processo.
 * Apague o banco usado depois.
 */
const { fork, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

if (process.argv[2] === 'servidor') {
  const https = require('https');
  const { FakeWhatsApp } = require('../test/helpers/fakeWhatsApp');
  const dir = process.argv[3];
  const server = https.createServer({
    key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')),
  });
  const wa = new FakeWhatsApp();
  wa.start({ server }).then(() => server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port })));
  let phone = 5511900000000;
  process.on('message', ({ secret, account }) => {
    if (account) wa.addAccount(account);
    if (secret) wa.scan(wa.live.findLast((c) => c.pairing), String(++phone), secret);
  });
} else {
  main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
}

async function main() {
  const total = Number(process.argv[2]) || 130;
  const webhook = process.env.MODO === 'webhook';
  if (!process.env.REDIS_URL) throw new Error('Defina REDIS_URL (um Redis só de teste)');
  Object.assign(process.env, {
    API_KEY: 'x', WEBHOOK_SECRET: 'x', LOG_LEVEL: 'silent', RECONNECT_INITIAL_MS: '50', MAX_SESSIONS_PER_INSTANCE: '5000',
    NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_NO_WARNINGS: '1',
    NOTIFY_SEND_INTERVAL_MIN_MS: '0', NOTIFY_SEND_INTERVAL_MAX_MS: '0',
  });
  process.removeAllListeners('warning');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
  const child = fork(__filename, ['servidor', dir], { execArgv: [] });
  const { port } = await new Promise((r) => { child.once('message', r); });
  process.on('exit', () => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

  const baileys = require('../src/utils/baileys');
  baileys.getWaVersion = async () => [2, 3000, 1];
  const make = baileys.makeWASocket;
  let config;
  baileys.makeWASocket = (c) => { config = c; return make({ ...c, waWebSocketUrl: `wss://127.0.0.1:${port}/` }); };
  const { createApp } = require('../src/app');
  const notify = require('../src/services/notify/manager');
  const manager = require('../src/services/sessionManager');
  createApp().listen(0, '127.0.0.1');
  if (!webhook) await notify.startMaintenance();

  const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
  const status = async (id) => (webhook ? manager.getStatus(id) : notify.getStatus(id));
  const until = async (id, want) => { while ((await status(id)).status !== want) await sleep(5); };
  const measure = async (label) => {
    await sleep(1500);
    for (let i = 0; i < 4; i++) { global.gc(); await sleep(100); }
    const m = process.memoryUsage();
    const row = { rss: m.rss / 1048576, heap: m.heapUsed / 1048576, externo: m.external / 1048576 };
    console.log(label.padEnd(34), Object.entries(row).map(([k, v]) => `${k} ${v.toFixed(1)} MB`).join('   '));
    return row;
  };

  const base = await measure('sem sessões');
  const marks = new Set([Math.round(total / 4), Math.round(total / 2), total]);
  let last;
  for (let i = 1; i <= total; i++) {
    const id = `medida-${i}`;
    await (webhook ? manager.startSession(id) : notify.start(id));
    await until(id, 'waiting_qr');
    child.send({ secret: config.auth.creds.advSecretKey });
    await until(id, 'connected');
    if (marks.has(i)) last = await measure(`${i} sessões conectadas`);
  }
  const per = (a, k) => `${(((a[k] - base[k]) / total) * 1024).toFixed(0)} KB`;
  console.log(`por sessão, conectada e parada: rss ${per(last, 'rss')}, heap ${per(last, 'heap')}, externo ${per(last, 'externo')}`);

  if (!webhook) {
    child.send({ account: '5511987654321' });
    const cpu = process.cpuUsage();
    const t0 = Date.now();
    for (let n = 0; n < 5; n++) {
      await Promise.all(Array.from({ length: total }, (_, i) =>
        notify.send({ userId: `medida-${i + 1}`, number: '11987654321', message: `Aviso ${n}` })));
    }
    const used = process.cpuUsage(cpu);
    console.log(`${total * 5} avisos em ${Date.now() - t0} ms, CPU ${((used.user + used.system) / 1000 / (total * 5)).toFixed(1)} ms por aviso`);
    const after = await measure('depois de 5 avisos por sessão');
    console.log(`por sessão, depois de enviar: rss ${per(after, 'rss')}, heap ${per(after, 'heap')}`);
    const idle = process.cpuUsage();
    await sleep(35_000);
    const c = process.cpuUsage(idle);
    console.log(`parado com ${total} sessões: ${((c.user + c.system) / 350_000).toFixed(2)}% de 1 vCPU`);
  }
}
