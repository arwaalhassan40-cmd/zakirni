import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { makePool } from '../src/db.js';
import { normalizePhone } from '../src/phone.js';
import { makeFcm, parseServiceAccount } from '../src/push.js';
import { deliverDue } from '../src/pushWorker.js';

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
};
const ADMIN = process.env.TEST_ADMIN_URL ?? 'postgres://postgres:dev@127.0.0.1/zk_api_test';
const PUSH = process.env.TEST_PUSH_URL ?? 'postgres://push_login:dev@127.0.0.1/zk_api_test';

let app, apiPool, authPool, pushPool, admin, config;
const sms = {
  sent: [],
  async send(to, text) { this.sent.push({ to, text }); },
  lastCode(to) { return this.sent.filter((m) => m.to === to).at(-1).text.match(/\d{6}/)[0]; },
};

async function login(phone) {
  await app.inject({ method: 'POST', url: '/auth/otp/request', payload: { phone } });
  const res = await app.inject({
    method: 'POST', url: '/auth/otp/verify',
    payload: { phone, code: sms.lastCode(normalizePhone(phone)) },
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  return { ...body, phone, e164: normalizePhone(phone), h: { authorization: `Bearer ${body.access_token}` } };
}
const call = (method, url, user, payload) => app.inject({ method, url, headers: user?.h, payload });
const q = async (sql, args) => (await admin.query(sql, args)).rows;

const grantFamily = (u) =>
  admin.query("SELECT app.grant_subscription($1, (SELECT id FROM app.plans WHERE code = 'family_m'), 1)", [u.user_id]);

async function newReminder(u, title) {
  return (await q(
    `INSERT INTO app.reminders (user_id, title, start_local) VALUES ($1, $2, '2027-03-01 09:00') RETURNING id`,
    [u.user_id, title],
  ))[0].id;
}

before(async () => {
  assert.match(new URL(ADMIN).pathname, /_test$/);
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query('TRUNCATE app.users CASCADE; TRUNCATE app.otp_codes, app.audit_logs CASCADE');
  config = loadConfig(env);
  apiPool = makePool(config.apiDbUrl);
  authPool = makePool(config.authDbUrl);
  pushPool = makePool(PUSH);
  app = await buildApp({ config, apiPool, authPool, sms, llm: async () => '{}', storage: {} });
});

after(async () => {
  await app.close();
  await Promise.all([apiPool.end(), authPool.end(), pushPool.end(), admin.end()]);
});

let A, B, C, D;

describe('العائلة', () => {
  it('الباقة المجانية لا تنشئ عائلة', async () => {
    A = await login('0944000001');
    B = await login('0944000002');
    C = await login('0944000003');
    D = await login('0944000004');
    const r = await call('POST', '/family', A, { name: 'آل الأحمد' });
    assert.equal(r.statusCode, 402);
    assert.equal(r.json().error, 'family_plan_required');
    assert.equal((await call('GET', '/family', A)).json().family, null);
  });

  it('إنشاء عائلة بالباقة العائلية', async () => {
    await grantFamily(A);
    const r = await call('POST', '/family', A, { name: 'آل الأحمد' });
    assert.equal(r.statusCode, 201, r.body);
    assert.equal((await call('POST', '/family', A, { name: 'ثانية' })).json().error, 'already_in_family');
    const g = await call('GET', '/family', A);
    assert.equal(g.statusCode, 200, g.body);
    const f = g.json().family;
    assert.equal(f.name, 'آل الأحمد');
    assert.equal(f.role, 'manager');
    assert.equal(f.is_owner, true);
    assert.equal(f.limit, 6);
    assert.equal(f.members.length, 1);
    assert.equal(f.members[0].is_me, true);
  });

  it('دعوة: رقم محلي يتطابق مع حساب موجود، والمدعو يرى الدعوة ويقبلها', async () => {
    const r = await call('POST', '/family/invitations', A, { phone: '0944000002' });
    assert.equal(r.statusCode, 201, r.body);
    const mine = (await call('GET', '/family', B)).json();
    assert.equal(mine.family, null);
    assert.equal(mine.invitations_for_me.length, 1);
    assert.equal(mine.invitations_for_me[0].family_name, 'آل الأحمد');
    // إشعار للمدعو، بلا تفاصيل حساسة.
    const n = await q("SELECT title, body, data FROM app.notifications WHERE user_id = $1", [B.user_id]);
    assert.equal(n.length, 1);
    assert.equal(n[0].data.type, 'invitation');

    // غير المدعو لا يقبل دعوة غيره.
    const id = mine.invitations_for_me[0].id;
    assert.equal((await call('POST', `/family/invitations/${id}/accept`, C)).json().error, 'invitation_invalid');
    assert.equal((await call('POST', `/family/invitations/${id}/accept`, B)).statusCode, 200);
    assert.equal((await call('POST', `/family/invitations/${id}/accept`, B)).json().error, 'invitation_invalid');
    const f = (await call('GET', '/family', B)).json().family;
    assert.equal(f.role, 'member');
    assert.equal(f.members.length, 2);
    assert.equal(f.invitations.length, 0); // الدعوات المعلقة للمدير فقط
    // المدير يُبلَّغ بالانضمام.
    assert.equal((await q("SELECT 1 FROM app.notifications WHERE user_id = $1 AND data->>'type' = 'joined'", [A.user_id])).length, 1);
  });

  it('العضو العادي لا يدعو ولا يعدّل', async () => {
    assert.equal((await call('POST', '/family/invitations', B, { phone: '0944000003' })).json().error, 'not_manager');
    assert.equal((await call('PATCH', '/family', B, { name: 'x' })).statusCode, 403);
    assert.equal((await call('DELETE', '/family', B)).statusCode, 403);
  });

  it('دعوة رقم غير مسجل تبقى معلقة وتظهر للمدير، وتُلغى', async () => {
    assert.equal((await call('POST', '/family/invitations', A, { phone: 'abcdefgh' })).json().error, 'invalid_phone');
    assert.equal((await call('POST', '/family/invitations', A, { phone: '0944000002' })).json().error, 'already_member');
    const r = await call('POST', '/family/invitations', A, { phone: '+963944999999', role: 'child' });
    assert.equal(r.statusCode, 201);
    const f = (await call('GET', '/family', A)).json().family;
    assert.equal(f.invitations.length, 1);
    assert.equal(f.invitations[0].role, 'child');
    assert.equal((await call('DELETE', `/family/invitations/${f.invitations[0].id}`, A)).statusCode, 200);
    assert.equal((await call('GET', '/family', A)).json().family.invitations.length, 0);
  });

  it('حد أعضاء الباقة يحسب المعلق أيضاً', async () => {
    await admin.query("UPDATE app.plans SET limits = limits || '{\"family_members_max\":3}' WHERE code = 'family_m'");
    try {
      assert.equal((await call('POST', '/family/invitations', A, { phone: '0944000003' })).statusCode, 201);
      const r = await call('POST', '/family/invitations', A, { phone: '0944000004' });
      assert.equal(r.statusCode, 409);
      assert.equal(r.json().error, 'family_full');
      // إعادة دعوة نفس الرقم تستبدل القديمة ولا تضاعفها.
      assert.equal((await call('POST', '/family/invitations', A, { phone: '0944000003' })).statusCode, 201);
      assert.equal((await call('GET', '/family', A)).json().family.invitations.length, 1);
    } finally {
      await admin.query("UPDATE app.plans SET limits = limits || '{\"family_members_max\":6}' WHERE code = 'family_m'");
    }
  });

  it('عضو في عائلة لا يقبل دعوة أخرى (عائلة واحدة)', async () => {
    const inv = (await call('GET', '/family', C)).json().invitations_for_me;
    assert.equal(inv.length, 1);
    await grantFamily(C);
    assert.equal((await call('POST', '/family', C, { name: 'عائلة C' })).statusCode, 201);
    await call('POST', '/family/invitations', C, { phone: '0944000002' });
    const bInv = (await call('GET', '/family', B)).json().invitations_for_me;
    assert.equal(bInv.length, 1);
    assert.equal((await call('POST', `/family/invitations/${bInv[0].id}/accept`, B)).json().error, 'already_in_family');
    assert.equal((await call('POST', `/family/invitations/${bInv[0].id}/decline`, B)).statusCode, 200);
    assert.equal((await call('GET', '/family', B)).json().invitations_for_me.length, 0);
    // C يترك عائلته الخاصة ليقبل دعوة A.
    assert.equal((await call('DELETE', '/family', C)).statusCode, 200);
    assert.equal((await call('POST', `/family/invitations/${inv[0].id}/accept`, C)).statusCode, 200);
    assert.equal((await call('GET', '/family', A)).json().family.members.length, 3);
  });
});

describe('المشاركة', () => {
  let rid, evId, evRid, taskId, medId, otherRid;

  it('تجهيز عناصر لـ A', async () => {
    rid = await newReminder(A, 'زيارة الجدة');
    otherRid = await newReminder(A, 'خاص');
    evRid = await newReminder(A, 'ts-apptrem');
    evId = (await q("INSERT INTO app.events (user_id, title, kind, reminder_id) VALUES ($1,'موعد طبيب','medical',$2) RETURNING id", [A.user_id, evRid]))[0].id;
    taskId = (await q("INSERT INTO app.tasks (user_id, title) VALUES ($1,'شراء خبز') RETURNING id", [A.user_id]))[0].id;
    await q("INSERT INTO app.task_steps (user_id, task_id, title, position) VALUES ($1,$2,'خبز عربي',0)", [A.user_id, taskId]);
    medId = (await q("INSERT INTO app.medications (user_id, name, dose_text, start_date) VALUES ($1,'أنسولين','حقنة','2027-01-01') RETURNING id", [A.user_id]))[0].id;
    await q("INSERT INTO app.medication_schedules (user_id, medication_id, time_of_day) VALUES ($1,$2,'08:00')", [A.user_id, medId]);
  });

  it('لا مشاركة تلقائية', async () => {
    const s = (await call('GET', '/family/shared', B)).json();
    assert.equal(s.reminders.length + s.events.length + s.tasks.length + s.medications.length, 0);
  });

  it('مشاركة تذكير مع كل العائلة: يراه B وC ولا يراه D', async () => {
    const r = await call('POST', '/shares', A, { kind: 'reminder', id: rid });
    assert.equal(r.statusCode, 201, r.body);
    for (const u of [B, C]) {
      const s = (await call('GET', '/family/shared', u)).json();
      assert.deepEqual(s.reminders.map((x) => x.title), ['زيارة الجدة']);
      assert.equal(s.reminders[0].owner_name.length > 0, true);
    }
    const d = (await call('GET', '/family/shared', D)).json();
    assert.equal(d.reminders.length, 0);
    // إشعار عام بلا عنوان العنصر.
    const n = await q("SELECT title, body FROM app.notifications WHERE user_id = $1 AND data->>'type' = 'share'", [B.user_id]);
    assert.equal(n.length, 1);
    assert.ok(!n[0].title.includes('زيارة') && !n[0].body.includes('زيارة'));
  });

  it('المشارَك لا يتسرب إلى سحب المزامنة', async () => {
    const pull = (await call('GET', '/sync/reminders', B)).json();
    assert.deepEqual(pull.rows, []);
    for (const t of ['events', 'tasks', 'medications', 'medication_schedules']) {
      assert.deepEqual((await call('GET', `/sync/${t}`, B)).json().rows, [], t);
    }
    assert.equal((await call('GET', '/sync/reminders', A)).json().rows.length >= 2, true);
  });

  it('المتلقي لا يستطيع التعديل ولا إعادة المشاركة', async () => {
    const upd = await call('POST', '/sync/reminders', B, { rows: [{ id: rid, title: 'اختراق', start_local: '2027-03-01T09:00:00', category: 'other', timezone: 'Asia/Damascus', repeat: 'once', interval_n: 1, weekdays: [], priority: 'normal', pre_alert_minutes: 0, description: '', deleted_at: null }] });
    assert.notEqual(upd.statusCode, 200);
    assert.equal((await q('SELECT title FROM app.reminders WHERE id = $1', [rid]))[0].title, 'زيارة الجدة');
    const r = await call('POST', '/shares', B, { kind: 'reminder', id: rid });
    assert.ok([404, 422].includes(r.statusCode), r.body);
    assert.equal((await q('SELECT count(*)::int AS n FROM app.shares WHERE owner_id = $1', [B.user_id]))[0].n, 0);
  });

  it('موعد: يُشارك مع تذكيره، فيظهر الوقت ولا يتكرر تذكيره منفصلاً', async () => {
    assert.equal((await call('POST', '/shares', A, { kind: 'event', id: evId, shared_with: B.user_id })).statusCode, 201);
    const s = (await call('GET', '/family/shared', B)).json();
    assert.equal(s.events.length, 1);
    assert.equal(s.events[0].title, 'موعد طبيب');
    assert.match(s.events[0].start_local, /^2027-03-01/);
    assert.deepEqual(s.reminders.map((x) => x.title), ['زيارة الجدة']);
    // C لم يُشارَك معه.
    assert.equal((await call('GET', '/family/shared', C)).json().events.length, 0);
    // إشعار واحد فقط لـ B عن الموعد (لا ثانٍ للتذكير المرافق).
    const n = await q("SELECT count(*)::int AS n FROM app.notifications WHERE user_id = $1 AND data->>'type' = 'share'", [B.user_id]);
    assert.equal(n[0].n, 2); // التذكير العام + الموعد
    // قائمة مشاركاتي لا تُظهر التذكير المرافق.
    const mine = (await call('GET', '/shares', A)).json().shares;
    assert.equal(mine.filter((x) => x.kind === 'event').length, 1);
    assert.equal(mine.filter((x) => x.kind === 'reminder').length, 1);
  });

  it('مهمة بخطواتها', async () => {
    assert.equal((await call('POST', '/shares', A, { kind: 'task', id: taskId })).statusCode, 201);
    const t = (await call('GET', '/family/shared', C)).json().tasks;
    assert.equal(t.length, 1);
    assert.deepEqual(t[0].steps, [{ title: 'خبز عربي', done: false }]);
  });

  it('الدواء: موافقة صريحة ومتلقٍّ محدد فقط', async () => {
    assert.equal((await call('POST', '/shares', A, { kind: 'medication', id: medId })).json().error, 'recipient_required');
    assert.equal((await call('POST', '/shares', A, { kind: 'medication', id: medId, shared_with: B.user_id })).json().error, 'consent_required');
    assert.equal((await call('POST', '/shares', A, { kind: 'medication', id: medId, shared_with: D.user_id, consent: true })).json().error, 'share_target_invalid');
    assert.equal((await call('POST', '/shares', A, { kind: 'medication', id: medId, shared_with: B.user_id, consent: true })).statusCode, 201);
    const m = (await call('GET', '/family/shared', B)).json().medications;
    assert.equal(m.length, 1);
    assert.equal(m[0].name, 'أنسولين');
    assert.deepEqual(m[0].times, ['08:00']);
    assert.equal((await call('GET', '/family/shared', C)).json().medications.length, 0);
    // الإشعار لا يذكر اسم الدواء.
    const n = await q("SELECT title, body FROM app.notifications WHERE user_id = $1", [B.user_id]);
    assert.ok(n.every((x) => !x.title.includes('أنسولين') && !x.body.includes('أنسولين')));
  });

  it('الحذف الناعم عند المالك يخفي العنصر عن المتلقين', async () => {
    await q('UPDATE app.reminders SET deleted_at = now() WHERE id = $1', [rid]);
    assert.equal((await call('GET', '/family/shared', B)).json().reminders.length, 0);
    await q('UPDATE app.reminders SET deleted_at = NULL WHERE id = $1', [rid]);
  });

  it('إلغاء مشاركة الموعد يزيل تذكيره المرافق أيضاً', async () => {
    const mine = (await call('GET', '/shares', A)).json().shares;
    const ev = mine.find((x) => x.kind === 'event');
    assert.equal((await call('DELETE', `/shares/${ev.id}`, A)).statusCode, 200);
    assert.equal((await call('GET', '/family/shared', B)).json().events.length, 0);
    assert.equal((await q('SELECT count(*)::int AS n FROM app.shares WHERE reminder_id = $1', [evRid]))[0].n, 0);
    assert.equal((await call('GET', '/family/shared', B)).json().reminders.length, 1);
    assert.equal((await call('DELETE', `/shares/${ev.id}`, A)).statusCode, 404);
    assert.equal((await call('DELETE', `/shares/${ev.id}`, B)).statusCode, 404);
  });

  it('إخراج عضو يحذف مشاركاته، ولا تعود إن عاد', async () => {
    assert.equal((await call('DELETE', `/family/members/${B.user_id}`, B)).statusCode, 200); // مغادرة بمعرّفه
    assert.equal((await call('GET', '/family', B)).json().family, null);
    assert.equal((await call('GET', '/family/shared', B)).json().reminders.length, 0);
    assert.equal((await q('SELECT count(*)::int AS n FROM app.shares WHERE shared_with = $1', [B.user_id]))[0].n, 0);
    // عودة عبر دعوة جديدة: المشاركات القديمة لا تعود، والعام يبقى (مشاركة مع الكل).
    await call('POST', '/family/invitations', A, { phone: '0944000002' });
    const inv = (await call('GET', '/family', B)).json().invitations_for_me[0];
    assert.equal((await call('POST', `/family/invitations/${inv.id}/accept`, B)).statusCode, 200);
    const s = (await call('GET', '/family/shared', B)).json();
    assert.equal(s.medications.length, 0);
    assert.equal(s.reminders.length, 1);
  });

  it('المالك لا يغادر، والمدير يُخرج غيره، ولا يُخرج المالك', async () => {
    assert.equal((await call('DELETE', '/family/members/me', A)).json().error, 'owner_cannot_leave');
    assert.equal((await call('DELETE', `/family/members/${A.user_id}`, B)).statusCode, 409);
    assert.equal((await call('DELETE', `/family/members/${C.user_id}`, B)).statusCode, 404); // العادي لا يُخرج غيره
    assert.equal((await call('GET', '/family', A)).json().family.members.length, 3);
    assert.equal((await call('DELETE', `/family/members/${C.user_id}`, A)).statusCode, 200);
    assert.equal((await call('GET', '/family', C)).json().family, null);
    assert.equal((await call('DELETE', `/family/members/${C.user_id}`, A)).statusCode, 404);
  });
});

describe('تذكير العائلة والإشعارات', () => {
  const T1 = 't1-' + 'x'.repeat(40);
  const T2 = 't2-' + 'y'.repeat(40);

  it('تذكير لطيف بين الأعضاء فقط، وبحد 5 في الساعة', async () => {
    // A و B عضوان (B عاد). C خرج.
    assert.equal((await call('POST', '/family/nudge', A, { to: C.user_id })).json().error, 'not_member');
    assert.equal((await call('POST', '/family/nudge', A, { to: A.user_id })).json().error, 'not_member');
    for (let i = 0; i < 5; i++) {
      assert.equal((await call('POST', '/family/nudge', A, { to: B.user_id, text: 'خذ دواءك' })).statusCode, 200);
    }
    const r = await call('POST', '/family/nudge', A, { to: B.user_id, text: 'مرة سادسة' });
    assert.equal(r.statusCode, 429);
    assert.equal(r.json().error, 'nudge_limit');
    const n = await q("SELECT title, body FROM app.notifications WHERE user_id = $1 AND data->>'type' = 'nudge' LIMIT 1", [B.user_id]);
    assert.match(n[0].title, /^تذكير من /);
    assert.equal(n[0].body, 'خذ دواءك');
  });

  it('تسجيل جهاز، ونقل الرمز لآخر حساب، وإلغاء التسجيل', async () => {
    assert.equal((await call('PUT', '/devices', B, { push_token: 'short' })).statusCode, 400);
    assert.equal((await call('PUT', '/devices', B, { push_token: T1, app_version: '0.9.0' })).statusCode, 200);
    assert.equal((await call('PUT', '/devices', B, { push_token: T1 })).statusCode, 200); // تكرار آمن
    assert.equal((await q('SELECT count(*)::int AS n FROM app.devices WHERE push_token = $1', [T1]))[0].n, 1);
    // نفس الجهاز يسجل بحساب آخر: الرمز ينتقل.
    assert.equal((await call('PUT', '/devices', D, { push_token: T1 })).statusCode, 200);
    assert.equal((await q('SELECT user_id FROM app.devices WHERE push_token = $1', [T1]))[0].user_id, D.user_id);
    assert.equal((await call('POST', '/devices/unregister', B, { push_token: T1 })).statusCode, 200);
    assert.equal((await q('SELECT count(*)::int AS n FROM app.devices WHERE push_token = $1', [T1]))[0].n, 1); // لا يحذف جهاز غيره
    assert.equal((await call('POST', '/devices/unregister', D, { push_token: T1 })).statusCode, 200);
    assert.equal((await q('SELECT count(*)::int AS n FROM app.devices WHERE push_token = $1', [T1]))[0].n, 0);
  });

  it('قائمة الإشعارات وتعليمها مقروءة، ولا يرى أحد إشعار غيره', async () => {
    const list = (await call('GET', '/notifications', B)).json();
    assert.ok(list.items.length >= 5);
    assert.equal(list.unread, list.items.length > 50 ? list.unread : list.items.filter((i) => !i.read_at).length);
    const one = list.items[0].id;
    assert.equal((await call('POST', '/notifications/read', D, { ids: [one] })).json().updated, 0);
    assert.equal((await call('POST', '/notifications/read', B, { ids: [one] })).json().updated, 1);
    assert.equal((await call('POST', '/notifications/read', B, {})).statusCode, 200);
    assert.equal((await call('GET', '/notifications', B)).json().unread, 0);
  });

  it('خدمة الإرسال: تُرسل للأجهزة، وتنظف الرمز الميت، وتغلق ما لا جهاز له', async () => {
    await q("DELETE FROM app.notifications");
    await q("DELETE FROM app.devices");
    await q("INSERT INTO app.devices (user_id, platform, push_token) VALUES ($1,'android',$2), ($1,'android',$3)", [B.user_id, T1, T2]);
    await q("INSERT INTO app.notifications (user_id, kind, title, body, data) VALUES ($1,'family','عنوان','نص','{\"type\":\"nudge\"}')", [B.user_id]);
    await q("INSERT INTO app.notifications (user_id, kind, title, body) VALUES ($1,'system','بلا جهاز','')", [A.user_id]);
    await q("INSERT INTO app.notifications (user_id, kind, title, body, scheduled_for) VALUES ($1,'system','لاحقاً','', now() + interval '1 day')", [B.user_id]);

    const calls = [];
    const sender = {
      async send(token, msg) {
        calls.push({ token, msg });
        return token === T2 ? 'invalid' : 'ok';
      },
    };
    const st = await deliverDue({ pool: pushPool, sender });
    assert.deepEqual({ claimed: st.claimed, sent: st.sent, noDevice: st.noDevice, dead: st.deadTokens }, { claimed: 2, sent: 1, noDevice: 1, dead: 1 });
    const first = calls.find((c) => c.token === T1);
    assert.equal(first.msg.title, 'عنوان');
    assert.equal(first.msg.data.type, 'nudge');
    assert.equal(first.msg.data.kind, 'family');
    assert.ok(first.msg.data.notification_id);
    assert.equal((await q('SELECT push_token FROM app.devices WHERE push_token = $1', [T2])).length, 0);
    assert.equal((await q("SELECT count(*)::int AS n FROM app.notifications WHERE sent_at IS NOT NULL"))[0].n, 2);
    // المجدول للغد لا يُرسل الآن، وإعادة التشغيل لا تكرر.
    assert.equal((await deliverDue({ pool: pushPool, sender })).claimed, 0);
  });

  it('فشل مؤقت: يُعاد المحاولة حتى 3 مرات ثم يتوقف', async () => {
    await q("DELETE FROM app.notifications");
    await q("INSERT INTO app.notifications (user_id, kind, title, body) VALUES ($1,'system','x','')", [B.user_id]);
    const flaky = { async send() { throw new Error('503'); } };
    for (let i = 1; i <= 4; i++) {
      // نُقدّم claimed_at ليصبح قابلاً لإعادة الحجز.
      await q("UPDATE app.notifications SET claimed_at = now() - interval '5 minutes'");
      const st = await deliverDue({ pool: pushPool, sender: flaky });
      assert.equal(st.claimed, i <= 3 ? 1 : 0, `round ${i}`);
    }
    const row = (await q('SELECT attempts, sent_at FROM app.notifications'))[0];
    assert.equal(row.attempts, 3);
    assert.equal(row.sent_at, null);
    // ثم نجاح في المحاولة الثانية يغلقه.
    await q("UPDATE app.notifications SET attempts = 1, claimed_at = NULL");
    assert.equal((await deliverDue({ pool: pushPool, sender: { async send() { return 'ok'; } } })).sent, 1);
  });

  it('دور الإرسال لا يرى محتوى المستخدمين', async () => {
    await assert.rejects(pushPool.query('SELECT title FROM app.reminders'), /permission denied/);
    await assert.rejects(pushPool.query('SELECT phone FROM app.users'), /permission denied/);
    await assert.rejects(pushPool.query('SELECT user_id FROM app.family_members'), /permission denied/);
  });

  it('تنبيه قرب انتهاء الاشتراك مرة واحدة فقط', async () => {
    await q("DELETE FROM app.notifications");
    await grantFamily(B); // شهر كامل: لا تنبيه
    assert.equal((await pushPool.query('SELECT app.queue_expiry_notices() AS n')).rows[0].n, 0);
    await q("UPDATE app.subscriptions SET ends_at = now() + interval '2 days' WHERE user_id = $1", [B.user_id]);
    assert.equal((await pushPool.query('SELECT app.queue_expiry_notices() AS n')).rows[0].n, 1);
    assert.equal((await pushPool.query('SELECT app.queue_expiry_notices() AS n')).rows[0].n, 0);
    const n = await q("SELECT kind, title FROM app.notifications WHERE user_id = $1", [B.user_id]);
    assert.deepEqual(n.map((x) => x.kind), ['subscription']);
  });

  it('حذف الحساب يزيل أجهزته وإشعاراته ومشاركاته', async () => {
    await q("DELETE FROM app.devices");
    await q("INSERT INTO app.devices (user_id, platform, push_token) VALUES ($1,'android',$2)", [B.user_id, T1]);
    const r = await call('DELETE', '/me', B);
    assert.ok([200, 204].includes(r.statusCode), r.body);
    for (const t of ['devices', 'notifications', 'shares']) {
      const col = t === 'shares' ? 'owner_id' : 'user_id';
      assert.equal((await q(`SELECT count(*)::int AS n FROM app.${t} WHERE ${col} = $1`, [B.user_id]))[0].n, 0, t);
    }
    assert.equal((await q('SELECT count(*)::int AS n FROM app.family_members WHERE user_id = $1', [B.user_id]))[0].n, 0);
  });
});

describe('FCM', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const sa = { client_email: 'svc@proj.iam.gserviceaccount.com', private_key: privateKey, project_id: 'proj-1' };

  function fakeFetch(sendResponse) {
    const log = [];
    const fn = async (url, init) => {
      log.push({ url: String(url), init });
      if (String(url).includes('oauth2')) return new Response(JSON.stringify({ access_token: 'AT', expires_in: 3600 }), { status: 200 });
      return sendResponse(init);
    };
    fn.log = log;
    return fn;
  }

  it('قراءة حساب الخدمة من JSON أو base64 ويرفض الناقص', () => {
    assert.equal(parseServiceAccount(''), null);
    assert.equal(parseServiceAccount(JSON.stringify(sa)).project_id, 'proj-1');
    assert.equal(parseServiceAccount(Buffer.from(JSON.stringify(sa)).toString('base64')).project_id, 'proj-1');
    assert.throws(() => parseServiceAccount('{"client_email":"a"}'), /missing/);
  });

  it('إرسال ناجح: رمز الوصول يُخزَّن، والرسالة بالشكل الصحيح', async () => {
    const f = fakeFetch(() => new Response('{}', { status: 200 }));
    const fcm = makeFcm(sa, { fetchFn: f });
    assert.equal(await fcm.send('tok', { title: 'ع', body: 'ن', data: { a: 1 } }), 'ok');
    assert.equal(await fcm.send('tok2', { title: 'ع', body: 'ن' }), 'ok');
    assert.equal(f.log.filter((c) => c.url.includes('oauth2')).length, 1); // طلب واحد للرمز
    const send = f.log.find((c) => c.url.includes('fcm.googleapis.com'));
    assert.equal(send.url, 'https://fcm.googleapis.com/v1/projects/proj-1/messages:send');
    assert.equal(send.init.headers.authorization, 'Bearer AT');
    const msg = JSON.parse(send.init.body).message;
    assert.equal(msg.token, 'tok');
    assert.deepEqual(msg.data, { a: '1' });
    assert.equal(msg.notification.title, 'ع');
    const form = f.log[0].init.body.toString();
    assert.match(form, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer/);
    assert.match(form, /assertion=[\w-]+\.[\w-]+\.[\w-]+/);
  });

  it('رمز ميت ← invalid، وغيره ← خطأ مؤقت', async () => {
    const dead = makeFcm(sa, { fetchFn: fakeFetch(() => new Response(JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }), { status: 404 })) });
    assert.equal(await dead.send('t', { title: 'a', body: 'b' }), 'invalid');
    const busy = makeFcm(sa, { fetchFn: fakeFetch(() => new Response(JSON.stringify({ error: { status: 'UNAVAILABLE' } }), { status: 503 })) });
    await assert.rejects(busy.send('t', { title: 'a', body: 'b' }), /fcm send failed: 503/);
    const denied = makeFcm(sa, { fetchFn: fakeFetch(() => new Response(JSON.stringify({ error: { status: 'PERMISSION_DENIED' } }), { status: 403 })) });
    await assert.rejects(denied.send('t', { title: 'a', body: 'b' }), /403/);
    const badAuth = makeFcm(sa, { fetchFn: async () => new Response('{}', { status: 400 }) });
    await assert.rejects(badAuth.send('t', { title: 'a', body: 'b' }), /fcm auth failed/);
  });
});
