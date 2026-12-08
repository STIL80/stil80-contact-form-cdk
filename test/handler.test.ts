import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandler, ipKey, type Deps } from '../lambda/contact/handler';

function setup(over: Partial<Deps> = {}) {
  const sent: any[] = [];
  const hits = new Map<string, number>();
  const deps: Deps = {
    config: { fromAddress: 'no-reply@stil80.com', rateLimit: 3, rateWindowSec: 3600, ipSalt: 's' },
    mailer: { async send(m) { sent.push(m); } },
    limiter: {
      async hit(key, limit) {
        const n = hits.get(key) ?? 0;
        if (n >= limit) return false;
        hits.set(key, n + 1);
        return true;
      },
    },
    getRecipient: async () => 'owner@example.invalid',
    now: () => 1_800_000_000_000,
    log: () => {},
    ...over,
  };
  const h = createHandler(deps);
  const call = (body: unknown, ip = '203.0.113.9', raw?: string) =>
    h({
      body: raw ?? JSON.stringify(body),
      isBase64Encoded: false,
      requestContext: { http: { method: 'POST', sourceIp: ip } },
    } as any) as Promise<{ statusCode: number; body: string }>;
  return { call, sent, hits };
}
const good = { name: 'Ada', email: 'ada@example.com', message: 'Hello there', website: '' };

test('valid submission sends email with Reply-To and returns {ok:true}', async () => {
  const { call, sent } = setup();
  const r = await call(good);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(JSON.parse(r.body), { ok: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].replyTo, 'ada@example.com');
  assert.equal(sent[0].to, 'owner@example.invalid');
  assert.equal(sent[0].from, 'no-reply@stil80.com');
});

test('honeypot filled -> 200 {ok:true}, nothing sent, no rate-limit hit', async () => {
  const { call, sent, hits } = setup();
  const r = await call({ ...good, website: 'http://spam.example' });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(JSON.parse(r.body), { ok: true });
  assert.equal(sent.length, 0);
  assert.equal(hits.size, 0);
});

test('validation errors -> 400 {error}', async () => {
  const { call, sent } = setup();
  const cases: unknown[] = [
    { ...good, name: '' },
    { ...good, name: '   ' },
    { ...good, name: 'x'.repeat(101) },
    { ...good, email: 'not-an-email' },
    { ...good, email: 'a b@example.com' },
    { ...good, email: `${'a'.repeat(250)}@example.com` },
    { ...good, email: 'a@b.com\r\nBcc: evil@x.com' },
    { ...good, message: '' },
    { ...good, message: 'm'.repeat(5001) },
    { name: 'A', email: 'a@b.co' },
    { ...good, name: 5 },
    [],
    'string',
  ];
  for (const c of cases) {
    const r = await call(c);
    assert.equal(r.statusCode, 400, JSON.stringify(c).slice(0, 60));
    assert.equal(typeof JSON.parse(r.body).error, 'string');
  }
  assert.equal((await call(null, '1.1.1.1', 'not json')).statusCode, 400);
  assert.equal((await call(null, '1.1.1.1', '')).statusCode, 400);
  assert.equal(sent.length, 0);
});

test('boundary lengths accepted', async () => {
  const { call } = setup();
  const r = await call({ name: 'n'.repeat(100), email: `${'a'.repeat(64)}@${'b'.repeat(180)}.co`.slice(0, 254), message: 'm'.repeat(5000) });
  assert.equal(r.statusCode, 200);
});

test('rate limit: 4th message from same IP in the window -> 429; other IP unaffected', async () => {
  const { call, sent } = setup();
  for (let i = 0; i < 3; i++) assert.equal((await call(good)).statusCode, 200);
  const r = await call(good);
  assert.equal(r.statusCode, 429);
  assert.equal(typeof JSON.parse(r.body).error, 'string');
  assert.equal((await call(good, '198.51.100.7')).statusCode, 200);
  assert.equal(sent.length, 4);
});

test('rate-limit key is hashed (no raw IP) and rolls over per window', () => {
  const a = ipKey('203.0.113.9', 's', 1_800_000_000_000, 3600);
  assert.ok(!a.key.includes('203.0.113.9'));
  const b = ipKey('203.0.113.9', 's', 1_800_000_000_000 + 3600_000, 3600);
  assert.notEqual(a.key, b.key);
  assert.ok(a.expiresAt > 1_800_000_000);
});

test('SES failure -> 502 {error}, limiter error -> 500 {error}', async () => {
  const s1 = setup({ mailer: { async send() { throw Object.assign(new Error('x'), { name: 'MessageRejected' }); } } });
  const r1 = await s1.call(good);
  assert.equal(r1.statusCode, 502);
  assert.equal(typeof JSON.parse(r1.body).error, 'string');
  const s2 = setup({ limiter: { async hit() { throw new Error('ddb down'); } } });
  assert.equal((await s2.call(good)).statusCode, 500);
});

test('logs never contain submitter data', async () => {
  const logs: string[] = [];
  const { call } = setup({ log: (e, f) => logs.push(JSON.stringify({ e, f })) });
  await call(good);
  await call({ ...good, website: 'x' });
  assert.ok(!logs.join('').includes('ada@example.com'));
  assert.ok(!logs.join('').includes('203.0.113.9'));
});
