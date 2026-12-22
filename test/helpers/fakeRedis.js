/**
 * Redis em memória com o que o servidor usa. Os scripts Lua são reescritos em
 * JS aqui; para rodar contra um Redis de verdade, use TEST_REDIS_URL.
 */
const COMMANDS = [
  'get', 'set', 'del', 'exists', 'mget', 'sadd', 'srem', 'smembers', 'sismember',
  'rpush', 'lpush', 'lindex', 'lrange', 'lrem', 'llen', 'ltrim', 'scan', 'ping',
  'waLockRenew', 'waLockRelease', 'waEnqueue',
];

class Store {
  constructor() { this.data = new Map(); }
  entry(k) {
    const e = this.data.get(k);
    if (e && e.until && e.until <= Date.now()) {
      this.data.delete(k);
      return undefined;
    }
    return e;
  }
  val(k, empty) { return this.entry(k)?.v ?? empty; }
  col(k, make) {
    if (!this.entry(k)) this.data.set(k, { v: make() });
    return this.data.get(k).v;
  }
  trim(k) { if (this.val(k)?.length === 0 || this.val(k)?.size === 0) this.data.delete(k); }

  get(k) { return this.val(k, null); }
  set(k, v, ...opts) {
    const o = opts.map((x) => (typeof x === 'string' ? x.toUpperCase() : x));
    if (o.includes('NX') && this.entry(k)) return null;
    if (o.includes('XX') && !this.entry(k)) return null;
    const px = o.indexOf('PX');
    this.data.set(k, { v: String(v), until: px >= 0 ? Date.now() + Number(o[px + 1]) : 0 });
    return 'OK';
  }
  del(...ks) { return ks.flat().filter((k) => this.entry(k) && this.data.delete(k)).length; }
  exists(...ks) { return ks.filter((k) => this.entry(k)).length; }
  mget(...ks) { return ks.flat().map((k) => this.get(k)); }
  sadd(k, ...m) { m.forEach((x) => this.col(k, () => new Set()).add(x)); return m.length; }
  srem(k, ...m) { const n = m.filter((x) => this.val(k)?.delete(x)).length; this.trim(k); return n; }
  smembers(k) { return [...this.val(k, [])]; }
  sismember(k, m) { return this.val(k)?.has(m) ? 1 : 0; }
  rpush(k, ...v) { return this.col(k, () => []).push(...v); }
  lpush(k, ...v) { return this.col(k, () => []).unshift(...v); }
  lindex(k, i) { return this.val(k, []).at(i) ?? null; }
  lrange(k, a, b) { return this.val(k, []).slice(a, b === -1 ? undefined : b + 1); }
  lrem(k, _n, v) {
    const l = this.val(k, []);
    const before = l.length;
    for (let i = l.length - 1; i >= 0; i--) if (l[i] === v) l.splice(i, 1);
    this.trim(k);
    return before - l.length;
  }
  llen(k) { return this.val(k, []).length; }
  ltrim(k, a, b) { const e = this.entry(k); if (e) e.v = e.v.slice(a, b + 1); return 'OK'; }
  scan(_c, _m, pattern) {
    const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    return ['0', [...this.data.keys()].filter((k) => re.test(k))];
  }
  ping() { return 'PONG'; }

  waLockRenew(lock, queue, stop, owner, ttl) {
    if (this.get(lock) !== owner) return -1;
    this.entry(lock).until = Date.now() + Number(ttl);
    return this.entry(stop) ? -2 : this.llen(queue);
  }
  waLockRelease(lock, owner) { return this.get(lock) === owner ? this.del(lock) : 0; }
  waEnqueue(job, queue, json, ttl, key, max) {
    if (this.entry(job)) return this.get(job);
    if (this.llen(queue) >= Number(max)) return 'FULL';
    this.set(job, json, 'PX', ttl);
    this.rpush(queue, key);
    return 'OK';
  }
}

/** Cliente: a mesma Store pode ser usada por várias "instâncias". */
function fakeRedis(store = new Store()) {
  const client = { store, down: false };
  const call = (c, args) => {
    if (client.down) throw new Error('Redis fora do ar');
    return store[c](...args);
  };
  const batch = () => {
    const ops = [];
    const b = { exec: async () => ops.map(([c, a]) => { try { return [null, call(c, a)]; } catch (e) { return [e]; } }) };
    for (const c of COMMANDS) b[c] = (...a) => { ops.push([c, a]); return b; };
    return b;
  };
  for (const c of COMMANDS) client[c] = async (...a) => call(c, a);
  client.pipeline = batch;
  client.multi = batch;
  client.quit = async () => 'OK';
  return client;
}

module.exports = { fakeRedis, Store };
