import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { makePool } from '../src/db.js';
import { normalizePhone } from '../src/phone.js';
import { generateCode, hashCode, normalizeCode } from '../src/codes.js';
import { run as adminRun } from '../scripts/admin.js';

const env = {
  JWT_SECRET: 'j'.repeat(40),
  OTP_SECRET: 'o'.repeat(40),
  CODE_SECRET: 'c'.repeat(40),
  API_DATABASE_URL: process.env.TEST_API_URL ?? 'postgres://api_login:dev@127.0.0.1/zk_api_test',
  AUTH_DATABASE_URL: process.env.TEST_AUTH_URL ?? 'postgres://auth_login:dev@127.0.0.1/zk_api_test',
  LOG: 'off',
  DB_SSL: 'off',
  OTP_IP_LIMIT: '1000',
  RATE_LIMIT_MAX: '100000',
  ASSISTANT_HOURLY_LIMIT: '1000',
};
const ADMIN = process.env.TEST_ADMIN_URL ?? 'postgres://postgres:dev@127.0.0.1/zk_api_test';
const ADMIN_ROLE = process.env.TEST_ADMIN_ROLE_URL ?? 'postgres://admin_login:dev@127.0.0.1/zk_api_test';

let app, apiPool, authPool, adminRolePool, admin, config;
const sms = {
  sent: [],
  async send(to, text) { this.sent.push({ to, text }); },
  lastCode(to) { return this.sent.filter((m) => m.to === to).at(-1).text.match(/\d{6}/)[0]; },
};

/** مخزن وهمي يسجل العمليات. */
const objects = new Map();
const storage = {
  removed: [],
  async presignPut(key, mime, size) { return `https://r2.test/put/${key}?m=${mime}&s=${size}`; },
  async presignGet(key) { return `https://r2.test/get/${key}`; },
  async head(key) { return objects.get(key) ?? null; },
  async copy(from, to) {
    if (!objects.has(from)) throw new Error('missing');
    objects.set(to, objects.get(from));
  },
  async remove(key) { this.removed.push(key); objects.delete(key); },
};

let llmCalls = 0;
const llm = async () => {
  llmCalls++;
  return JSON.stringify({ intent: 'task', title: 'x' });
};

async function login(phone) {
  await app.inject({ method: 'POST', url: '/auth/otp/request', payload: { phone } });
  const res = await app.inject({
    method: 'POST', url: '/auth/otp/verify',
    payload: { phone, code: sms.lastCode(normalizePhone(phone)) },
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  return { ...body, phone, h: { authorization: `Bearer ${body.access_token}` } };
}
const call = (method, url, user, payload) => app.inject({ method, url, headers: user?.h, payload });

async function gen(args) {
  const lines = [];
  await adminRun(['gen', ...args], { pool: adminRolePool, codeSecret: env.CODE_SECRET, out: (l) => lines.push(l) });
  return lines.slice(1).map((l) => l.split(',')[0]);
}

before(async () => {
  assert.match(new URL(ADMIN).pathname, /_test$/);
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query('TRUNCATE app.users CASCADE; TRUNCATE app.otp_codes, app.audit_logs, app.activation_codes CASCADE');
  config = loadConfig(env);
  apiPool = makePool(config.apiDbUrl);
  authPool = makePool(config.authDbUrl);
  adminRolePool = makePool(ADMIN_ROLE);
  app = await buildApp({ config, apiPool, authPool, sms, llm, storage });
});

after(async () => {
  await app.close();
  await Promise.all([apiPool.end(), authPool.end(), adminRolePool.end(), admin.end()]);
});

describe('codes', () => {
  it('الكود: توليد وتطبيع وبصمة', () => {
    const c = generateCode();
    assert.match(c, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    assert.equal(normalizeCode(c.toLowerCase().replaceAll('-', ' ')), c);
    assert.equal(normalizeCode('0000-0000-0000'), null);
    assert.equal(normalizeCode(5), null);
    assert.notEqual(hashCode(c, 'a'.repeat(32)), hashCode(c, 'b'.repeat(32)));
  });
});

describe('subscriptions', () => {
  it('مستخدم جديد على المجانية', async () => {
    const u = await login('0933100001');
    const r = (await call('GET', '/subscription', u)).json();
    assert.equal(r.plan, 'free');
    assert.equal(r.limits.assistant_per_day, 10);
    assert.equal(r.usage.files, 0);
  });

  it('تفعيل كود: ينجح مرة واحدة فقط', async () => {
    const [code] = await gen(['--plan', 'individual_m', '--months', '1', '--count', '1', '--batch', 'T1', '--agent', 'وكيل', '--price', '25000']);
    const u = await login('0933100002');
    const other = await login('0933100003');

    const res = await call('POST', '/subscription/redeem', u, { code: code.toLowerCase().replaceAll('-', ' ') });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().plan, 'individual_m');
    const sub = (await call('GET', '/subscription', u)).json();
    assert.equal(sub.plan, 'individual_m');
    assert.equal(sub.limits.assistant_per_day, 200);
    const days = (new Date(sub.ends_at) - Date.now()) / 86_400_000;
    assert.ok(days > 27 && days < 32, `days=${days}`);

    assert.equal((await call('POST', '/subscription/redeem', other, { code })).json().error, 'code_used');
    assert.equal((await call('GET', '/subscription', other)).json().plan, 'free');

    const pay = await admin.query("SELECT amount_minor, method FROM app.subscription_payments WHERE user_id = $1", [u.user_id]);
    assert.deepEqual(pay.rows[0], { amount_minor: 25000, method: 'activation_code' });
  });

  it('كود خاطئ ومنتهي ومُلغى، وحد المحاولات', async () => {
    const u = await login('0933100004');
    assert.equal((await call('POST', '/subscription/redeem', u, { code: 'AAAA-AAAA-AAAA' })).json().error, 'invalid_code');
    assert.equal((await call('POST', '/subscription/redeem', u, { code: 'غلطغلطغ' })).json().error, 'invalid_code');

    const [expired] = await gen(['--plan', 'individual_m', '--months', '1', '--count', '1', '--batch', 'T2', '--expires', '2020-01-01']);
    assert.equal((await call('POST', '/subscription/redeem', u, { code: expired })).json().error, 'code_expired');

    const [revoked] = await gen(['--plan', 'individual_m', '--months', '1', '--count', '1', '--batch', 'T3']);
    const out = [];
    await adminRun(['revoke', '--batch', 'T3'], { pool: adminRolePool, codeSecret: env.CODE_SECRET, out: (l) => out.push(l) });
    assert.match(out[0], /1/);
    assert.equal((await call('POST', '/subscription/redeem', u, { code: revoked })).json().error, 'invalid_code');

    // بعد 8 محاولات فاشلة حتى الكود الصحيح يُرفض مؤقتاً
    const [good] = await gen(['--plan', 'individual_m', '--months', '1', '--count', '1', '--batch', 'T4']);
    for (let i = 0; i < 4; i++) await call('POST', '/subscription/redeem', u, { code: 'BBBB-BBBB-BBBB' });
    const blocked = await call('POST', '/subscription/redeem', u, { code: good });
    assert.equal(blocked.statusCode, 429);
    assert.equal((await call('GET', '/subscription', u)).json().plan, 'free');
  });

  it('كود ثانٍ لنفس الباقة يمدد المدة', async () => {
    const [a, b] = await gen(['--plan', 'individual_m', '--months', '1', '--count', '2', '--batch', 'T5']);
    const u = await login('0933100005');
    await call('POST', '/subscription/redeem', u, { code: a });
    const first = (await call('GET', '/subscription', u)).json().ends_at;
    await call('POST', '/subscription/redeem', u, { code: b });
    const second = (await call('GET', '/subscription', u)).json().ends_at;
    const days = (new Date(second) - new Date(first)) / 86_400_000;
    assert.ok(days > 27 && days < 32, `days=${days}`);
  });

  it('باقة مختلفة تستبدل الحالية', async () => {
    const [a] = await gen(['--plan', 'individual_m', '--months', '1', '--count', '1', '--batch', 'T6']);
    const [f] = await gen(['--plan', 'family_m', '--months', '1', '--count', '1', '--batch', 'T6']);
    const u = await login('0933100006');
    await call('POST', '/subscription/redeem', u, { code: a });
    await call('POST', '/subscription/redeem', u, { code: f });
    const r = (await call('GET', '/subscription', u)).json();
    assert.equal(r.plan, 'family_m');
    const rows = await admin.query("SELECT status FROM app.subscriptions WHERE user_id = $1 ORDER BY starts_at", [u.user_id]);
    assert.deepEqual(rows.rows.map((x) => x.status), ['cancelled', 'active']);
  });

  it('اشتراك منتهٍ يعود للمجانية ويقبل كوداً جديداً', async () => {
    const u = await login('0933100007');
    const [a] = await gen(['--plan', 'individual_m', '--months', '1', '--count', '1', '--batch', 'T7']);
    await call('POST', '/subscription/redeem', u, { code: a });
    await admin.query(
      "UPDATE app.subscriptions SET starts_at = now() - interval '40 days', ends_at = now() - interval '10 days' WHERE user_id = $1",
      [u.user_id],
    );
    assert.equal((await call('GET', '/subscription', u)).json().plan, 'free');
    const [b] = await gen(['--plan', 'individual_m', '--months', '1', '--count', '1', '--batch', 'T7']);
    assert.equal((await call('POST', '/subscription/redeem', u, { code: b })).statusCode, 200);
    assert.equal((await call('GET', '/subscription', u)).json().plan, 'individual_m');
  });

  it('تفعيل يدوي بالرقم وسجل التدقيق', async () => {
    const u = await login('0933100008');
    const out = [];
    await adminRun(
      ['activate', '--phone', '0933100008', '--plan', 'individual_m', '--months', '3', '--note', 'حوالة', '--price', '60000'],
      { pool: adminRolePool, codeSecret: env.CODE_SECRET, out: (l) => out.push(l) },
    );
    assert.match(out[0], /\+963933100008/);
    assert.equal((await call('GET', '/subscription', u)).json().plan, 'individual_m');
    const audit = await admin.query("SELECT meta FROM app.audit_logs WHERE action = 'subscription.manual' AND entity_id = $1", [u.user_id]);
    assert.equal(audit.rows[0].meta.note, 'حوالة');
    await assert.rejects(
      adminRun(['activate', '--phone', '0999999999', '--plan', 'individual_m', '--months', '1'],
        { pool: adminRolePool, codeSecret: env.CODE_SECRET, out: () => {} }),
      /لا يوجد مستخدم/,
    );
  });

  it('الإحصاءات', async () => {
    const out = [];
    await adminRun(['stats', '--batch', 'T1'], { pool: adminRolePool, codeSecret: env.CODE_SECRET, out: (l) => out.push(l) });
    assert.match(out[1], /T1 \| وكيل \| 1 \| 1 \| 0 \| 25000/);
  });

  it('الخادم لا يستطيع قراءة جدول الأكواد ولا منح اشتراك', async () => {
    await assert.rejects(apiPool.query('SELECT * FROM app.activation_codes'), /permission denied/);
    await assert.rejects(
      apiPool.query("SELECT app.grant_subscription(gen_random_uuid(), gen_random_uuid(), 1)"),
      /permission denied/,
    );
  });
});

describe('assistant daily limit', () => {
  it('المجانية 10 يومياً ثم 402، والمدفوعة أكثر', async () => {
    const u = await login('0933100020');
    const before = llmCalls;
    for (let i = 0; i < 10; i++) {
      const r = await call('POST', '/assistant/parse', u, { text: 'ذكرني شي', now: '2026-12-17T10:00' });
      assert.equal(r.statusCode, 200, r.body);
    }
    const over = await call('POST', '/assistant/parse', u, { text: 'ذكرني شي', now: '2026-12-17T10:00' });
    assert.equal(over.statusCode, 402);
    assert.equal(over.json().error, 'assistant_daily_limit');
    assert.equal(llmCalls - before, 10, 'النموذج لا يُستدعى بعد الحد');

    const [code] = await gen(['--plan', 'individual_m', '--months', '1', '--count', '1', '--batch', 'T8']);
    await call('POST', '/subscription/redeem', u, { code });
    assert.equal((await call('POST', '/assistant/parse', u, { text: 'ذكرني شي', now: '2026-12-17T10:00' })).statusCode, 200);
    assert.equal((await call('GET', '/subscription', u)).json().usage.assistant_today, 11);
  });

  it('النص لا يُخزَّن', async () => {
    const r = await admin.query("SELECT DISTINCT input_text FROM app.assistant_commands");
    assert.deepEqual(r.rows, [{ input_text: '' }]);
  });
});

describe('files', () => {
  const upload = (u, { mime = 'image/jpeg', size = 1000, key } = {}) => {
    objects.set(key, { size, mime });
  };

  async function fullUpload(u, opts = {}) {
    const p = await call('POST', '/files/presign', u, { mime_type: opts.mime ?? 'image/jpeg', size_bytes: opts.size ?? 1000 });
    assert.equal(p.statusCode, 200, p.body);
    const { upload_key } = p.json();
    upload(u, { ...opts, key: upload_key });
    return call('POST', '/files', u, { upload_key });
  }

  it('رفع كامل: رابط مؤقت ثم تأكيد ثم قراءة ثم حذف', async () => {
    const u = await login('0933100030');
    const p = (await call('POST', '/files/presign', u, { mime_type: 'image/png', size_bytes: 2048 })).json();
    assert.match(p.upload_key, new RegExp(`^tmp/${u.user_id}/`));
    assert.match(p.upload_url, /^https:\/\/r2\.test\/put\//);
    objects.set(p.upload_key, { size: 2048, mime: 'image/png' });

    const created = await call('POST', '/files', u, { upload_key: p.upload_key });
    assert.equal(created.statusCode, 201, created.body);
    const file = created.json();
    assert.equal(file.size_bytes, 2048);
    assert.equal(objects.has(p.upload_key), false, 'المؤقت يُحذف');
    assert.ok(objects.has(`f/${u.user_id}/${file.id}`));

    const url = (await call('GET', `/files/${file.id}/url`, u)).json();
    assert.match(url.url, /r2\.test\/get\/f\//);
    assert.equal((await call('GET', '/subscription', u)).json().usage.files, 1);

    assert.equal((await call('DELETE', `/files/${file.id}`, u)).statusCode, 204);
    assert.equal(objects.has(`f/${u.user_id}/${file.id}`), false);
    assert.equal((await call('GET', `/files/${file.id}/url`, u)).statusCode, 404);
  });

  it('أنواع وأحجام مرفوضة', async () => {
    const u = await login('0933100031');
    assert.equal((await call('POST', '/files/presign', u, { mime_type: 'application/pdf', size_bytes: 10 })).statusCode, 415);
    assert.equal((await call('POST', '/files/presign', u, { mime_type: 'image/png', size_bytes: 50_000_000 })).statusCode, 413);
    // يكذب بالحجم عند الطلب: الفحص الفعلي بعد الرفع
    const p = (await call('POST', '/files/presign', u, { mime_type: 'image/png', size_bytes: 100 })).json();
    objects.set(p.upload_key, { size: 9_000_000, mime: 'image/png' });
    assert.equal((await call('POST', '/files', u, { upload_key: p.upload_key })).statusCode, 413);
    assert.equal(objects.has(p.upload_key), false);
    // ويكذب بالنوع
    const q = (await call('POST', '/files/presign', u, { mime_type: 'image/png', size_bytes: 100 })).json();
    objects.set(q.upload_key, { size: 100, mime: 'text/html' });
    assert.equal((await call('POST', '/files', u, { upload_key: q.upload_key })).statusCode, 415);
  });

  it('لا يمكن تسجيل ملف مستخدم آخر أو مفتاح مزيف أو لم يُرفع', async () => {
    const a = await login('0933100032');
    const b = await login('0933100033');
    const p = (await call('POST', '/files/presign', a, { mime_type: 'image/png', size_bytes: 100 })).json();
    objects.set(p.upload_key, { size: 100, mime: 'image/png' });
    assert.equal((await call('POST', '/files', b, { upload_key: p.upload_key })).statusCode, 400);
    assert.equal((await call('POST', '/files', b, { upload_key: `f/${b.user_id}/x` })).statusCode, 400);
    assert.equal((await call('POST', '/files', a, { upload_key: `tmp/${a.user_id}/00000000-0000-4000-8000-000000000000` })).statusCode, 404);
    const ok = (await call('POST', '/files', a, { upload_key: p.upload_key })).json();
    assert.equal((await call('GET', `/files/${ok.id}/url`, b)).statusCode, 404, 'مستخدم آخر لا يرى الملف');
    assert.equal((await call('DELETE', `/files/${ok.id}`, b)).statusCode, 404);
  });

  it('حصة المجانية', async () => {
    const u = await login('0933100034');
    await admin.query(`UPDATE app.plans SET limits = jsonb_set(limits, '{files_max}', '2') WHERE code = 'free'`);
    try {
      assert.equal((await fullUpload(u)).statusCode, 201);
      assert.equal((await fullUpload(u)).statusCode, 201);
      const third = await call('POST', '/files/presign', u, { mime_type: 'image/jpeg', size_bytes: 10 });
      assert.equal(third.statusCode, 402);
      assert.equal(third.json().error, 'quota_exceeded');
    } finally {
      await admin.query(`UPDATE app.plans SET limits = jsonb_set(limits, '{files_max}', '10') WHERE code = 'free'`);
    }
  });

  it('حذف الحساب يمسح ملفاته من التخزين', async () => {
    const u = await login('0933100035');
    const f = (await fullUpload(u)).json();
    const key = `f/${u.user_id}/${f.id}`;
    storage.removed.length = 0;
    assert.equal((await call('DELETE', '/me', u)).statusCode, 204);
    assert.ok(storage.removed.includes(key));
    assert.equal(objects.has(key), false);
  });

  it('ملف مرتبط بدفعة يبقى الدفعة إذا حُذف الملف', async () => {
    const u = await login('0933100036');
    const f = (await fullUpload(u)).json();
    const debt = '00000000-0000-4000-8000-0000000000d1';
    const pay = '00000000-0000-4000-8000-0000000000d2';
    await call('POST', '/sync/debts', u, { rows: [{ id: debt, person: 'س', owed_to_me: true, amount_minor: 1000, currency: 'SYP', debt_date: '2027-01-01' }] });
    const r = await call('POST', '/sync/debt_payments', u, { rows: [{ id: pay, debt_id: debt, amount_minor: 100, paid_on: '2027-01-02', receipt_file_id: f.id }] });
    assert.equal(r.statusCode, 200, r.body);
    await call('DELETE', `/files/${f.id}`, u);
    const back = (await call('GET', '/sync/debt_payments', u)).json().rows[0];
    assert.equal(back.receipt_file_id, null);
  });

  it('بدون إعداد R2 تعطل الميزة بـ 503 فقط', async () => {
    const bare = await buildApp({ config, apiPool, authPool, sms, llm, storage: null });
    const u = await login('0933100037');
    const res = await bare.inject({ method: 'POST', url: '/files/presign', headers: u.h, payload: { mime_type: 'image/png', size_bytes: 10 } });
    assert.equal(res.statusCode, 503);
    await bare.close();
  });
});
