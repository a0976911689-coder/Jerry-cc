import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';

process.env.DATA_DIR = mkdtempSync(path.join(os.tmpdir(), 'gzh-'));
process.env.ADMIN_PASSWORD = 'test-pass';
const { handle } = await import('../lib/api.js');

const NOW = new Date('2026-10-03T02:00:00Z');
const call = async (method, p, body, token) => {
  const r = await handle(new Request(`http://x/api${p}`, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }), NOW);
  return { status: r.status, body: await r.json() };
};
const base = { name: '王小明', phone: '0912345678', method: 'pickup', date: '2026-10-06', qty: 2, packagingId: 'standard', purposeId: 'other', cardText: '平安順心\n福氣滿滿' };

test('place a pickup order', async () => {
  const r = await call('POST', '/orders', base);
  assert.equal(r.status, 201);
  assert.equal(r.body.order.totals.total, 1200);
  assert.equal(r.body.order.lineOk, false); // LINE not configured, order still saved
});

test('delivery: only four districts, adds fee', async () => {
  const bad = await call('POST', '/orders', { ...base, method: 'delivery', district: '三民區', address: '某路1號' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /不在配送範圍/);
  const ok = await call('POST', '/orders', { ...base, method: 'delivery', district: '岡山區', address: '甘肅路1號' });
  assert.equal(ok.body.order.totals.total, 1250);
});

test('rejects same-day, too-short lead, bad input', async () => {
  assert.equal((await call('POST', '/orders', { ...base, date: '2026-10-03' })).status, 400);
  assert.equal((await call('POST', '/orders', { ...base, qty: 10 })).status, 400); // large needs 7 days
  assert.equal((await call('POST', '/orders', { ...base, phone: 'abc' })).status, 400);
  assert.equal((await call('POST', '/orders', { ...base, qty: 1.5 })).status, 400);
  assert.equal((await call('POST', '/orders', { ...base, cardText: 'x'.repeat(200) })).status, 400);
});

test('admin routes need login', async () => {
  assert.equal((await call('GET', '/admin/orders')).status, 401);
  assert.equal((await call('POST', '/admin/login', { password: 'nope' })).status, 401);
  const { body } = await call('POST', '/admin/login', { password: 'test-pass' });
  const list = await call('GET', '/admin/orders?date=2026-10-06', null, body.token);
  assert.equal(list.status, 200);
  assert.ok(list.body.orders.length >= 2);
  const id = list.body.orders[0].id;
  const up = await call('PATCH', `/admin/orders/${id}`, { status: 'confirmed', paid: true }, body.token);
  assert.equal(up.body.order.status, 'confirmed');
  const ov = await call('GET', '/admin/overview?date=2026-10-06', null, body.token);
  assert.equal(ov.body.prep.qty, 4);
});

test('daily cap enforced (counts custom orders, cancelled ones free the slot)', async () => {
  const { body: { token } } = await call('POST', '/admin/login', { password: 'test-pass' });
  const big = await call('POST', '/admin/orders', { kind: 'custom', name: '廟方', phone: '0912345678', method: 'pickup', date: '2026-10-07', amount: 499000, description: '特大禮盒' }, token);
  assert.equal(big.status, 201);
  const over = await call('POST', '/orders', { ...base, date: '2026-10-07', qty: 2 });
  assert.equal(over.status, 400);
  assert.match(over.body.error, /額滿/);
  await call('PATCH', `/admin/orders/${big.body.order.id}`, { status: 'cancelled' }, token);
  assert.equal((await call('POST', '/orders', { ...base, date: '2026-10-07', qty: 2 })).status, 201);
});

test('public month calendar needs no login and matches the owner poster', async () => {
  const r = await call('GET', '/calendar?month=2026-10');
  assert.equal(r.status, 200);
  assert.equal(r.body.days.length, 31);
  assert.equal(r.body.days[25].open, true); // 10/26 special opening
  assert.equal(r.body.days[4].open, false); // 10/5 Monday closed
  assert.equal(r.body.days[9].tag, '敬果日'); // 10/10
  assert.equal((await call('GET', '/calendar?month=bad')).status, 400);
});

test('sheet/email notification posts a row and survives failures', async () => {
  const { pushToSheet, sheetRow } = await import('../lib/notify.js');
  const order = { id: 'X-1', createdAt: '2026-10-03T00:00:00Z', date: '2026-10-07', dateInfo: { lunarMonth: '九月', lunarDay: '十七', tag: '' },
    method: 'delivery', customer: { name: '王', phone: '0912345678', district: '岡山區', address: '甘肅路1號' }, kind: 'standard', qty: 2,
    packagingName: '標準包裝', cardText: '平安', note: '', totals: { total: 1250, shipping: 50 } };
  assert.equal(sheetRow(order).length, 16);
  assert.equal((await pushToSheet(order)).ok, false); // not configured
  process.env.GOOGLE_SCRIPT_URL = 'https://script.example/exec'; process.env.GOOGLE_SCRIPT_SECRET = 's';
  let sent;
  const ok = await pushToSheet(order, async (u, init) => { sent = JSON.parse(init.body); return new Response(JSON.stringify({ ok: true })); });
  assert.equal(ok.ok, true); assert.equal(sent.secret, 's'); assert.equal(sent.total, 1250);
  assert.equal((await pushToSheet(order, async () => new Response('x', { status: 500 }))).ok, false);
  assert.equal((await pushToSheet(order, async () => { throw new Error('net'); })).ok, false);
  delete process.env.GOOGLE_SCRIPT_URL; delete process.env.GOOGLE_SCRIPT_SECRET;
});

test('admin login locks after 3 wrong passwords for 15 minutes', async () => {
  const login = (pw, t) => handle(new Request('http://x/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '9.9.9.9' }, body: JSON.stringify({ password: pw }) }), t);
  const t0 = new Date('2026-10-03T02:00:00Z');
  assert.equal((await login('bad1', t0)).status, 401);
  assert.equal((await login('bad2', t0)).status, 401);
  const third = await login('bad3', t0);
  assert.equal(third.status, 401);
  assert.match((await third.json()).error, /鎖定/);
  const locked = await login('test-pass', t0); // even the right password is refused while locked
  assert.equal(locked.status, 429);
  assert.equal((await login('test-pass', new Date(t0.getTime() + 16 * 60000))).status, 200); // lock expired
  // a different IP is unaffected
  const other = await handle(new Request('http://x/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '8.8.8.8' }, body: JSON.stringify({ password: 'test-pass' }) }), t0);
  assert.equal(other.status, 200);
});

test('purpose rules: stricter of purpose and quantity lead time; 宮廟進香 is LINE-only', async () => {
  const p = (extra) => call('POST', '/orders', { ...base, ...extra });
  assert.equal((await p({ purposeId: 'monthly', date: '2026-10-06' })).status, 400); // needs 7 days, only 3
  assert.equal((await p({ purposeId: 'monthly', date: '2026-10-10' })).status, 201);  // 7 days
  assert.equal((await p({ purposeId: 'festival', date: '2026-10-14' })).status, 400); // needs 14 days, only 11
  assert.equal((await p({ purposeId: 'festival', date: '2026-10-17' })).status, 201); // 14 days
  const pil = await p({ purposeId: 'pilgrimage', date: '2026-10-17' });
  assert.equal(pil.status, 400); assert.match(pil.body.error, /LINE/);
  assert.equal((await p({ purposeId: 'nope' })).status, 400);
  assert.equal((await p({ purposeId: undefined })).status, 400);
});

test('redis (Upstash REST) store: get/set/list with prefix scan', async () => {
  const { redisStore } = await import('../lib/store.js');
  const mem = new Map();
  const fakeFetch = async (url, init) => {
    assert.match(init.headers.Authorization, /^Bearer tok$/);
    const [c, ...a] = JSON.parse(init.body);
    let result;
    if (c === 'GET') result = mem.has(a[0]) ? mem.get(a[0]) : null;
    else if (c === 'SET') { mem.set(a[0], a[1]); result = 'OK'; }
    else if (c === 'SCAN') { const p = a[2].slice(0, -1); result = ['0', [...mem.keys()].filter((k) => k.startsWith(p))]; }
    return new Response(JSON.stringify({ result }));
  };
  const s = redisStore('https://r.example', 'tok', fakeFetch);
  assert.equal(await s.get('x'), null);
  await s.set('orders/1', { a: 1 }); await s.set('orders/2', { a: 2 }); await s.set('settings', { z: 1 });
  assert.deepEqual(await s.get('orders/1'), { a: 1 });
  assert.deepEqual((await s.list('orders/')).sort(), ['orders/1', 'orders/2']);
  const bad = redisStore('https://r.example', 'tok', async () => new Response(JSON.stringify({ error: 'nope' }), { status: 401 }));
  await assert.rejects(() => bad.get('x'), /Redis/);
});

test('custom order shipping must be a whole number 0–100000 (no negative, decimal or text)', async () => {
  const { body: { token } } = await call('POST', '/admin/login', { password: 'test-pass' });
  const c = (shipping) => call('POST', '/admin/orders', { kind: 'custom', name: '廟方', phone: '0912345678', method: 'delivery', district: '岡山區', address: '甘肅路1號', date: '2026-10-08', amount: 1000, description: '測試', shipping }, token);
  for (const bad of [-100, 1.5, 'abc', 100001]) {
    const r = await c(bad);
    assert.equal(r.status, 400, `shipping ${bad} should be refused`);
    assert.match(r.body.error, /運費/);
  }
  assert.equal((await c(undefined)).body.order.totals.total, 1050); // default fee from settings
  assert.equal((await c(0)).body.order.totals.total, 1000);
  assert.equal((await c('80')).body.order.totals.total, 1080);
});

test('spreadsheet rows never start customer text with a formula sign', async () => {
  const { sheetRow, safeCell } = await import('../lib/notify.js');
  const row = sheetRow({ id: 'X-2', createdAt: '2026-10-03T00:00:00Z', date: '2026-10-07', dateInfo: { lunarMonth: '九月', lunarDay: '十七', tag: '' },
    method: 'pickup', customer: { name: '=HYPERLINK("http://evil","點我")', phone: '0912345678' }, kind: 'standard', qty: 1,
    packagingName: '標準包裝', cardText: '+平安', note: '-少放香蕉', totals: { total: 600, shipping: 0 } });
  assert.equal(row[2], `'=HYPERLINK("http://evil","點我")`);
  assert.equal(row[12], "'+平安");
  assert.equal(row[13], "'-少放香蕉");
  assert.equal(row[14], 600); // numbers untouched
  assert.equal(safeCell('@x'), "'@x"); assert.equal(safeCell('平安'), '平安');
});

test('admin export: login required, CSV and JSON include every order, nothing is changed', async () => {
  assert.equal((await call('GET', '/admin/export?format=csv')).status, 401);
  const { body: { token } } = await call('POST', '/admin/login', { password: 'test-pass' });
  const before = (await call('GET', '/admin/orders', null, token)).body.orders;
  const get = (f) => handle(new Request(`http://x/api/admin/export?format=${f}`, { headers: { authorization: `Bearer ${token}` } }), NOW);
  const csv = await get('csv');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.headers.get('content-disposition'), /orders-2026-10-03\.csv/);
  const bytes = new Uint8Array(await csv.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]); // UTF-8 BOM so Excel shows Chinese correctly
  const text = new TextDecoder().decode(bytes);
  assert.ok(text.startsWith('"下單時間"'));
  assert.equal(text.trim().split('\r\n').length, before.length + 1);
  const json = await (await get('json')).json();
  assert.equal(json.count, before.length);
  assert.ok(json.settings.standardPrice);
  assert.equal((await get('xml')).status, 400);
  const after = (await call('GET', '/admin/orders', null, token)).body.orders;
  assert.deepEqual(after, before);
});
