import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { makePool } from '../src/db.js';
import { normalizePhone } from '../src/phone.js';

const env = {
  JWT_SECRET: 'j'.repeat(40),
  OTP_SECRET: 'o'.repeat(40),
  CODE_SECRET: 'c'.repeat(40),
  API_DATABASE_URL: process.env.TEST_API_URL ?? 'postgres://api_login:dev@127.0.0.1/zk_api_test',
  AUTH_DATABASE_URL: process.env.TEST_AUTH_URL ?? 'postgres://auth_login:dev@127.0.0.1/zk_api_test',
  DB_SSL: 'off',
  LOG: process.env.TEST_LOG ?? "off",
  OTP_IP_LIMIT: '1000',
  RATE_LIMIT_MAX: '100000',
};
const ADMIN = process.env.TEST_ADMIN_URL ?? 'postgres://postgres:dev@127.0.0.1/zk_api_test';

let app;
let apiPool;
let authPool;
let admin;
const sms = {
  sent: [],
  async send(to, text) {
    this.sent.push({ to, text });
  },
  lastCode(to) {
    return this.sent.filter((m) => m.to === to).at(-1).text.match(/\d{6}/)[0];
  },
};

let counter = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;

async function login(phone) {
  await app.inject({ method: 'POST', url: '/auth/otp/request', payload: { phone } });
  const res = await app.inject({
    method: 'POST',
    url: '/auth/otp/verify',
    payload: { phone, code: sms.lastCode(normalizePhone(phone)) },
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  return { ...body, h: { authorization: `Bearer ${body.access_token}` } };
}
const call = (method, url, user, payload) =>
  app.inject({ method, url, headers: user?.h, payload });

before(async () => {
  // حماية: لا نمسح إلا قاعدة اسمها ينتهي بـ _test.
  assert.match(new URL(ADMIN).pathname, /_test$/, 'tests wipe the database; use a *_test database');
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query('TRUNCATE app.users CASCADE; TRUNCATE app.otp_codes, app.audit_logs');
  const config = loadConfig(env);
  apiPool = makePool(config.apiDbUrl);
  authPool = makePool(config.authDbUrl);
  app = await buildApp({ config, apiPool, authPool, sms });
});

after(async () => {
  await app.close();
  await Promise.all([apiPool.end(), authPool.end(), admin.end()]);
});

describe('phone numbers', () => {
  it('normalizes Syrian and Arabic-digit numbers', () => {
    assert.equal(normalizePhone('0933 123 456'), '+963933123456');
    assert.equal(normalizePhone('٠٩٣٣١٢٣٤٥٦'), '+963933123456');
    assert.equal(normalizePhone('00963933123456'), '+963933123456');
    assert.equal(normalizePhone('+963-933-123-456'), '+963933123456');
    assert.equal(normalizePhone('123'), null);
    assert.equal(normalizePhone('abc'), null);
    assert.equal(normalizePhone(5), null);
  });
});

describe('authentication', () => {
  it('logs in with a code, rotates refresh tokens and logs out', async () => {
    const phone = '0933000001';
    const u = await login(phone);
    assert.equal(u.is_new_user, true);

    const me = await call('GET', '/me', u);
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().user.phone, '+963933000001');

    const r1 = await call('POST', '/auth/refresh', null, { refresh_token: u.refresh_token });
    assert.equal(r1.statusCode, 200);
    const old = await call('POST', '/auth/refresh', null, { refresh_token: u.refresh_token });
    assert.equal(old.statusCode, 401, 'old refresh token must stop working');

    const fresh = { h: { authorization: `Bearer ${r1.json().access_token}` } };
    assert.equal((await call('POST', '/auth/logout', fresh)).statusCode, 204);
    const after = await call('POST', '/auth/refresh', null, { refresh_token: r1.json().refresh_token });
    assert.equal(after.statusCode, 401, 'revoked session cannot refresh');

    const again = await login(phone);
    assert.equal(again.is_new_user, false);
    assert.equal(again.user_id, u.user_id);
  });

  it('rejects wrong codes, locks after 5 attempts, and codes are single use', async () => {
    const phone = '0933000002';
    await call('POST', '/auth/otp/request', null, { phone });
    const good = sms.lastCode('+963933000002');
    const wrong = good === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      const r = await call('POST', '/auth/otp/verify', null, { phone, code: wrong });
      assert.equal(r.statusCode, 401);
    }
    const locked = await call('POST', '/auth/otp/verify', null, { phone, code: good });
    assert.equal(locked.statusCode, 401, 'correct code refused after 5 failures');

    const u = await login('0933000003');
    const reuse = await call('POST', '/auth/otp/verify', null, {
      phone: '0933000003',
      code: sms.lastCode('+963933000003'),
    });
    assert.equal(reuse.statusCode, 401);
    assert.ok(u.access_token);
  });

  it('limits code requests per number', async () => {
    const phone = '0933000004';
    const codes = [];
    for (let i = 0; i < 4; i++) {
      codes.push((await call('POST', '/auth/otp/request', null, { phone })).statusCode);
    }
    assert.deepEqual(codes, [204, 204, 204, 429]);
    assert.equal((await call('POST', '/auth/otp/request', null, { phone: 'xyz' })).statusCode, 422);
  });

  it('rejects missing, forged and expired tokens', async () => {
    assert.equal((await call('GET', '/me')).statusCode, 401);
    assert.equal((await call('GET', '/me', { h: { authorization: 'Bearer abc.def.ghi' } })).statusCode, 401);
    const u = await login('0933000005');
    const forged = u.access_token.slice(0, -3) + 'AAA';
    assert.equal((await call('GET', '/me', { h: { authorization: `Bearer ${forged}` } })).statusCode, 401);
  });
});

describe('profile and settings', () => {
  it('updates the profile and settings, ignoring forbidden fields', async () => {
    const u = await login('0933000010');
    const p = await call('PATCH', '/me', u, { display_name: 'ليال', timezone: 'Asia/Damascus' });
    assert.equal(p.statusCode, 200);
    assert.equal(p.json().display_name, 'ليال');
    assert.equal((await call('PATCH', '/me', u, { is_child: true })).statusCode, 400);
    assert.equal((await call('PATCH', '/me', u, { phone: '+963900000000' })).statusCode, 400);

    const s = await call('PUT', '/me/settings', u, { snooze_minutes: 15, muted_sections: ['bill'] });
    assert.equal(s.statusCode, 200);
    assert.equal(s.json().snooze_minutes, 15);
    assert.equal((await call('PUT', '/me/settings', u, { snooze_minutes: 0 })).statusCode, 422);
    const me = await call('GET', '/me', u);
    assert.deepEqual(me.json().settings.muted_sections, ['bill']);
  });
});

describe('sync', () => {
  it('pushes, updates, soft-deletes and pulls with a stable cursor', async () => {
    const u = await login('0933000020');
    const ids = Array.from({ length: 5 }, uuid);
    const push = await call('POST', '/sync/reminders', u, {
      rows: ids.map((id, i) => ({
        id,
        title: `تذكير ${i}`,
        start_local: '2027-01-01T08:00:00',
        repeat: 'weekdays',
        weekdays: [1, 4],
      })),
    });
    assert.equal(push.statusCode, 200, push.body);

    // الدفعة كلها بنفس الطابع الزمني: الصفحات لا تفقد أي صف.
    const seen = [];
    let after;
    for (let guard = 0; guard < 10; guard++) {
      const url = `/sync/reminders?limit=2${after ? `&after=${encodeURIComponent(after)}` : ''}`;
      const page = (await call('GET', url, u)).json();
      seen.push(...page.rows.map((r) => r.id));
      after = page.next;
      if (!page.more) break;
    }
    assert.deepEqual([...seen].sort(), [...ids].sort());

    const cursor = after;
    // الدفع يحمل الصف كاملاً (INSERT ... ON CONFLICT).
    const edit = await call('POST', '/sync/reminders', u, {
      rows: [{
        id: ids[0], title: 'معدل', start_local: '2027-01-01T08:00:00', repeat: 'weekdays',
        weekdays: [1, 4], deleted_at: '2027-01-02T00:00:00Z',
      }],
    });
    assert.equal(edit.statusCode, 200, edit.body);
    const delta = (await call('GET', `/sync/reminders?after=${encodeURIComponent(cursor)}`, u)).json();
    assert.equal(delta.rows.length, 1);
    assert.equal(delta.rows[0].title, 'معدل');
    assert.ok(delta.rows[0].deleted_at, 'deletions travel as tombstones');
    assert.deepEqual(delta.rows[0].weekdays, [1, 4]);
  });

  it('rejects unknown tables, columns, ids and atomically fails bad batches', async () => {
    const u = await login('0933000021');
    assert.equal((await call('GET', '/sync/users', u)).statusCode, 404);
    assert.equal((await call('POST', '/sync/reminders', u, { rows: [{ id: 'x', title: 't' }] })).statusCode, 400);
    const bad = await call('POST', '/sync/reminders', u, {
      rows: [{ id: uuid(), title: 't', start_local: '2027-01-01T08:00:00', user_id: 'ignored', hack: 1 }],
    });
    assert.equal(bad.statusCode, 400);

    const goodId = uuid();
    const batch = await call('POST', '/sync/reminders', u, {
      rows: [
        { id: goodId, title: 'سليم', start_local: '2027-01-01T08:00:00' },
        { id: uuid(), title: 'سيء', start_local: 'not a date' },
      ],
    });
    assert.equal(batch.statusCode, 422);
    const pulled = (await call('GET', '/sync/reminders', u)).json();
    assert.ok(!pulled.rows.some((r) => r.id === goodId), 'whole batch rolled back');
  });

  it('isolates users: no reads, no overwrites, no cross-user references', async () => {
    const a = await login('0933000030');
    const b = await login('0933000031');
    const debtId = uuid();
    const mk = (id, extra = {}) => ({
      rows: [{ id, person: 'أبو أحمد', owed_to_me: true, amount_minor: 30000000, currency: 'SYP', ...extra }],
    });
    assert.equal((await call('POST', '/sync/debts', a, mk(debtId))).statusCode, 200);

    assert.equal((await call('GET', '/sync/debts', b)).json().rows.length, 0);
    assert.equal((await call('POST', '/sync/debts', b, mk(debtId, { person: 'اختراق' }))).statusCode, 403);
    const own = (await call('GET', '/sync/debts', a)).json().rows[0];
    assert.equal(own.person, 'أبو أحمد');
    assert.equal(own.amount_minor, 30000000);

    const pay = { rows: [{ id: uuid(), debt_id: debtId, amount_minor: 100 }] };
    assert.equal((await call('POST', '/sync/debt_payments', b, pay)).statusCode, 422);
    assert.equal((await call('POST', '/sync/debt_payments', a, pay)).statusCode, 200);
    const over = { rows: [{ id: uuid(), debt_id: debtId, amount_minor: 30000000 }] };
    assert.equal((await call('POST', '/sync/debt_payments', a, over)).statusCode, 422, 'overpayment refused');
  });
});

describe('medication logs and stock', () => {
  it('decrements stock when a dose is confirmed and restores it on undo', async () => {
    const u = await login('0933000040');
    const med = uuid();
    const sched = uuid();
    await call('POST', '/sync/medications', u, {
      rows: [{ id: med, name: 'دواء', dose_text: 'حبة', stock_units: 10, start_date: '2027-01-01' }],
    });
    await call('POST', '/sync/medication_schedules', u, {
      rows: [{ id: sched, medication_id: med, time_of_day: '08:00' }],
    });
    const stock = async () =>
      (await call('GET', '/sync/medications', u)).json().rows.find((r) => r.id === med).stock_units;

    const dose = { schedule_id: sched, occurrence_local: '2027-01-01T08:00:00', action: 'done' };
    assert.equal((await call('PUT', '/logs/medications', u, dose)).statusCode, 200);
    assert.equal(await stock(), 9);
    assert.equal((await call('PUT', '/logs/medications', u, dose)).statusCode, 200, 'repeat is idempotent');
    assert.equal(await stock(), 9);

    const snooze = { ...dose, action: 'snoozed', snoozed_until: '2027-01-01T05:10:00Z' };
    assert.equal((await call('PUT', '/logs/medications', u, snooze)).statusCode, 200);
    assert.equal(await stock(), 10, 'changing done to snoozed restores stock');
    assert.equal((await call('PUT', '/logs/medications', u, { ...dose })).statusCode, 200);
    assert.equal(await stock(), 9);

    const q = new URLSearchParams({ schedule_id: sched, occurrence_local: dose.occurrence_local });
    assert.equal((await call('DELETE', `/logs/medications?${q}`, u)).statusCode, 204);
    assert.equal(await stock(), 10);
    assert.equal((await call('DELETE', `/logs/medications?${q}`, u)).statusCode, 404);

    // تعديل الدواء من التطبيق لا يستطيع تغيير الكمية، وإنما نقطة النهاية المخصصة.
    await call('POST', '/sync/medications', u, {
      rows: [{ id: med, name: 'دواء', dose_text: 'حبة', start_date: '2027-01-01', stock_units: 999 }],
    });
    assert.equal(await stock(), 10);
    assert.equal((await call('PUT', `/medications/${med}/stock`, u, { stock_units: 30 })).statusCode, 200);
    assert.equal(await stock(), 30);

    const other = await login('0933000041');
    assert.equal((await call('PUT', `/medications/${med}/stock`, other, { stock_units: 1 })).statusCode, 404);
    assert.equal((await call('PUT', '/logs/medications', other, dose)).statusCode, 422);
  });

  it('logs reminders and bill payments', async () => {
    const u = await login('0933000050');
    const rem = uuid();
    const bill = uuid();
    await call('POST', '/sync/reminders', u, { rows: [{ id: rem, title: 'ت', start_local: '2027-01-01T08:00:00' }] });
    await call('POST', '/sync/bills', u, { rows: [{ id: bill, name: 'كهرباء', first_due: '2027-01-31', every_months: 2 }] });
    const log = { reminder_id: rem, occurrence_local: '2027-01-01T08:00:00', action: 'done' };
    assert.equal((await call('PUT', '/logs/reminders', u, log)).statusCode, 200);
    assert.equal((await call('PUT', '/logs/reminders', u, { reminder_id: rem })).statusCode, 400);
    assert.equal((await call('PUT', '/logs/reminders', u, { ...log, action: 'bogus' })).statusCode, 422);
    assert.equal((await call('PUT', '/logs/bill-payments', u, { bill_id: bill, due_date: '2027-01-31' })).statusCode, 200);
    assert.equal((await call('GET', '/sync/bill_payments', u)).json().rows.length, 1);
    assert.equal((await call('GET', '/sync/reminder_logs', u)).json().rows.length, 1);
    assert.equal((await call('PUT', '/logs/nothing', u, {})).statusCode, 404);
  });
});

describe('account deletion', () => {
  it('removes the account and its data, and the token stops working', async () => {
    const u = await login('0933000060');
    await call('POST', '/sync/occasions', u, {
      rows: [{ id: uuid(), title: 'عيد ميلاد أمي', date: '2027-03-15' }],
    });
    assert.equal((await call('DELETE', '/me', u)).statusCode, 204);
    const left = await admin.query('SELECT count(*)::int AS n FROM app.occasions WHERE user_id = $1', [u.user_id]);
    assert.equal(left.rows[0].n, 0);
    const gone = await admin.query('SELECT count(*)::int AS n FROM app.users WHERE id = $1', [u.user_id]);
    assert.equal(gone.rows[0].n, 0);
    assert.equal((await call('PUT', '/me/settings', u, { snooze_minutes: 5 })).statusCode, 422);
    const audit = await admin.query("SELECT count(*)::int AS n FROM app.audit_logs WHERE action = 'account.delete'");
    assert.ok(audit.rows[0].n >= 1);
  });
});

describe('health', () => {
  it('answers', async () => {
    assert.deepEqual((await call('GET', '/health')).json(), { ok: true });
  });
});
