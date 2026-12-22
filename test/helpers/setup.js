const { FakeWhatsApp } = require('./fakeWhatsApp');
const { redisFactory } = require('./redis');
const { startInstance, waitUntil } = require('./instance');

/** Servidor de WhatsApp + Redis + quantas instâncias o teste pedir. */
async function setup(t) {
  const wa = await new FakeWhatsApp().start();
  const makeRedis = await redisFactory(t);
  const redis = makeRedis();
  const instances = [];
  const up = async (env, socketOptions) => {
    const i = await startInstance({ redis: makeRedis(), wa, env, socketOptions });
    instances.push(i);
    return i;
  };
  t.after(async () => {
    for (const i of instances) await i.close();
    await wa.stop();
  });

  /** Pareia lendo o QR com o celular `phone` e espera conectar. */
  async function pair(app, userId, phone = '5511900000001') {
    const before = app.configs.length;
    const res = await app.post('/session/start', { userId, mode: 'notify' });
    if (res.status !== 200) throw new Error(JSON.stringify(res));
    await app.until(userId, 'waiting_qr');
    const conn = await waitUntil(() => wa.live.findLast((c) => c.pairing), 5000, 'QR');
    wa.scan(conn, phone, app.configs.slice(before).at(-1).auth.creds.advSecretKey);
    return app.until(userId, 'connected');
  }
  return { wa, redis, up, pair };
}

module.exports = { setup };
