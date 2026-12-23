import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { makePool } from '../src/db.js';
import { normalizePhone } from '../src/phone.js';
import { hashPairing, newPairingCode, normalizePairing } from '../src/routes/school.js';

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
  const res = await app.inject({ method: 'POST', url: '/auth/otp/verify', payload: { phone, code: sms.lastCode(normalizePhone(phone)) } });
  const body = res.json();
  return { ...body, h: { authorization: `Bearer ${body.access_token}` } };
}
const call = (method, url, u, payload) => app.inject({ method, url, headers: u?.h, payload });
const q = async (sql, args) => (await admin.query(sql, args)).rows;
const asUser = (u, body) => ({ ...u, h: { authorization: `Bearer ${body.access_token}` } });

before(async () => {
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

let G, O, kid, pid, math, hw, bagId, code;

describe('ملف الطالب', () => {
  it('كود الربط: توليد وتطبيع وبصمة', () => {
    const c = newPairingCode();
    assert.match(c, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal(normalizePairing(c.toLowerCase().replace('-', ' ')), c);
    assert.equal(normalizePairing('0000-0000'), null);
    assert.equal(normalizePairing('ABC'), null);
    assert.notEqual(hashPairing(c, 'a'.repeat(40)), hashPairing(c, 'b'.repeat(40)));
  });

  it('الموافقة إلزامية، والحد حسب الباقة', async () => {
    G = await login('0955000001');
    O = await login('0955000002');
    const body = { student_name: 'لينا', grade: 'الخامس', consent: true };
    assert.equal((await call('POST', '/school/profiles', G, { ...body, consent: false })).json().error, 'consent_required');
    assert.equal((await call('POST', '/school/profiles', G, { student_name: 'لينا' })).statusCode, 400);
    const r = await call('POST', '/school/profiles', G, { ...body, school_name: 'مدرسة الأمل', school_days: [7, 1, 2, 3, 4], leave_time: '07:00', return_time: '14:30', guardian_name: 'أبو لينا' });
    assert.equal(r.statusCode, 201, r.body);
    pid = r.json().id;
    const row = (await q('SELECT guardian_consent_at FROM app.school_profiles WHERE id = $1', [pid]))[0];
    assert.ok(row.guardian_consent_at);
    // المجانية: ملف واحد.
    const second = await call('POST', '/school/profiles', G, { ...body, student_name: 'عمر' });
    assert.equal(second.statusCode, 402);
    assert.equal(second.json().error, 'school_limit');
    await admin.query("SELECT app.grant_subscription($1, (SELECT id FROM app.plans WHERE code = 'school_m'), 1)", [G.user_id]);
    assert.equal((await call('POST', '/school/profiles', G, { ...body, student_name: 'عمر' })).statusCode, 201);
    const list = (await call('GET', '/school/profiles', G)).json();
    assert.equal(list.profiles.length, 2);
    assert.equal(list.limit, 5);
    assert.equal(list.profiles.find((p) => p.id === pid).leave_time, '07:00');
  });

  it('تعديل الملف، ولا يراه غير وليه', async () => {
    assert.equal((await call('PATCH', `/school/profiles/${pid}`, G, { grade: 'السادس', school_days: [7, 1, 2, 3, 4, 5] })).statusCode, 200);
    assert.equal((await call('PATCH', `/school/profiles/${pid}`, O, { grade: 'x' })).statusCode, 404);
    assert.equal((await call('GET', `/school/profiles/${pid}/bundle`, O)).statusCode, 404);
    assert.equal((await call('GET', '/school/profiles', O)).json().profiles.length, 0);
    assert.equal((await call('PATCH', `/school/profiles/${pid}`, G, { school_days: [9] })).statusCode, 400);
    assert.equal((await call('PATCH', `/school/profiles/${pid}`, G, { rogue: 1 })).statusCode, 400);
  });
});

describe('المواد والجدول والواجبات', () => {
  it('مادة وحصة وقيودهما', async () => {
    const s = await call('POST', `/school/profiles/${pid}/subjects`, G, { name: 'الرياضيات', teacher: 'أ. سامر', color: '#1F5EFF' });
    assert.equal(s.statusCode, 201, s.body);
    math = s.json().id;
    assert.equal((await call('POST', `/school/profiles/${pid}/subjects`, G, { name: 'x', color: 'red' })).statusCode, 400);
    assert.equal((await call('POST', `/school/profiles/${pid}/subjects`, O, { name: 'اختراق' })).statusCode, 404);
    const slot = { subject_id: math, weekday: 7, starts: '08:00', ends: '08:45' };
    assert.equal((await call('POST', `/school/profiles/${pid}/timetable`, G, slot)).statusCode, 201);
    assert.equal((await call('POST', `/school/profiles/${pid}/timetable`, G, slot)).statusCode, 409); // نفس اليوم والبداية
    assert.equal((await call('POST', `/school/profiles/${pid}/timetable`, G, { ...slot, starts: '09:00', ends: '08:00' })).statusCode, 422);
    // مادة من ملف آخر.
    const other = (await call('GET', '/school/profiles', G)).json().profiles.find((p) => p.id !== pid).id;
    const foreign = (await call('POST', `/school/profiles/${other}/subjects`, G, { name: 'علوم' })).json().id;
    assert.equal((await call('POST', `/school/profiles/${pid}/timetable`, G, { ...slot, subject_id: foreign, starts: '10:00', ends: '10:45' })).statusCode, 422);
  });

  it('واجب وامتحان وحقيبة وروتين', async () => {
    const h = await call('POST', `/school/profiles/${pid}/homework`, G, { subject_id: math, description: 'حل تمارين الصفحة 40', due_date: '2027-03-01', priority: 'important' });
    assert.equal(h.statusCode, 201, h.body);
    hw = h.json().id;
    assert.equal((await call('POST', `/school/profiles/${pid}/homework`, G, { subject_id: math, description: 'x', due_date: '1/3/2027' })).statusCode, 400);
    assert.equal((await call('POST', `/school/profiles/${pid}/exams`, G, { subject_id: math, exam_date: '2027-03-10', exam_time: '09:00', material: 'الوحدة 3' })).statusCode, 201);
    const b = await call('POST', `/school/profiles/${pid}/bag`, G, { weekday: 7, item: 'كتاب الرياضيات' });
    bagId = b.json().id;
    assert.equal((await call('POST', `/school/profiles/${pid}/routines`, G, { kind: 'sleep', starts: '21:30' })).statusCode, 201);
    assert.equal((await call('POST', `/school/profiles/${pid}/routines`, G, { kind: 'nap', starts: '21:30' })).statusCode, 400);
    const bundle = (await call('GET', `/school/profiles/${pid}/bundle`, G)).json();
    assert.equal(bundle.profile.grade, 'السادس');
    assert.equal(bundle.profile.is_guardian, true);
    assert.deepEqual(
      [bundle.subjects.length, bundle.timetable.length, bundle.homework.length, bundle.exams.length, bundle.bag.length, bundle.routines.length],
      [1, 1, 1, 1, 1, 1],
    );
    assert.equal(bundle.timetable[0].starts, '08:00');
    assert.equal(bundle.exams[0].exam_time, '09:00');
    assert.equal(bundle.homework[0].completed_at, null);
  });

  it('تعديل وحذف، وحذف المادة يحذف حصصها وواجباتها', async () => {
    assert.equal((await call('PATCH', `/school/homework/${hw}`, G, { description: 'حل الصفحة 41' })).statusCode, 200);
    assert.equal((await call('PATCH', `/school/homework/${hw}`, O, { description: 'x' })).statusCode, 404);
    assert.equal((await call('DELETE', `/school/bag/${bagId}`, O)).statusCode, 404);
    const extra = (await call('POST', `/school/profiles/${pid}/subjects`, G, { name: 'فنون' })).json().id;
    await call('POST', `/school/profiles/${pid}/homework`, G, { subject_id: extra, description: 'رسم', due_date: '2027-03-02' });
    assert.equal((await call('DELETE', `/school/subjects/${extra}`, G)).statusCode, 200);
    const b = (await call('GET', `/school/profiles/${pid}/bundle`, G)).json();
    assert.equal(b.homework.length, 1);
    assert.equal(b.subjects.length, 1);
  });
});

describe('جهاز الطفل', () => {
  it('الربط بكود لمرة واحدة وينتهي', async () => {
    assert.equal((await call('POST', `/school/profiles/${pid}/pair`, O)).statusCode, 403);
    const r = await call('POST', `/school/profiles/${pid}/pair`, G);
    assert.equal(r.statusCode, 200, r.body);
    code = r.json().code;
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    // لا يخزن الكود نفسه.
    assert.equal((await q('SELECT count(*)::int AS n FROM app.child_pairings WHERE code_hash = $1', [code]))[0].n, 0);

    assert.equal((await call('POST', '/auth/child/pair', null, { code: 'ZZZZ-ZZZZ' })).statusCode, 404);
    assert.equal((await call('POST', '/auth/child/pair', null, { code: 'abcdefg' })).statusCode, 422);
    const ok = await call('POST', '/auth/child/pair', null, { code: code.toLowerCase() });
    assert.equal(ok.statusCode, 200, ok.body);
    kid = asUser({}, ok.json());
    kid.refresh = ok.json().refresh_token;
    kid.user_id = ok.json().user_id;
    assert.equal(ok.json().is_child, true);
    assert.equal((await call('POST', '/auth/child/pair', null, { code })).statusCode, 404); // مستعمل
    const u = (await q('SELECT is_child, guardian_id, phone, display_name FROM app.users WHERE id = $1', [kid.user_id]))[0];
    assert.deepEqual({ c: u.is_child, g: u.guardian_id, p: u.phone, n: u.display_name }, { c: true, g: G.user_id, p: null, n: 'لينا' });
    // انتهاء الصلاحية.
    const again = (await call('POST', `/school/profiles/${pid}/pair`, G)).json().code;
    await q("UPDATE app.child_pairings SET expires_at = now() - interval '1 minute'");
    assert.equal((await call('POST', '/auth/child/pair', null, { code: again })).statusCode, 404);
  });

  it('الطفل يرى ملفه فقط ويقرأه كاملاً', async () => {
    const list = (await call('GET', '/school/profiles', kid)).json();
    assert.equal(list.profiles.length, 1);
    assert.equal(list.profiles[0].is_guardian, false);
    assert.equal(list.profiles[0].linked, true);
    const b = (await call('GET', `/school/profiles/${pid}/bundle`, kid)).json();
    assert.equal(b.profile.is_guardian, false);
    assert.equal(b.homework.length, 1);
    assert.equal((await call('GET', '/me', kid)).json().user.is_child, true);
  });

  it('الطفل محجوب عن بقية الواجهة وعن التعديل', async () => {
    for (const [m, u] of [['GET', '/sync/reminders'], ['POST', '/sync/reminders'], ['GET', '/family'], ['GET', '/subscription'], ['DELETE', '/me'], ['PATCH', '/me'], ['POST', '/assistant/parse'], ['POST', '/shares']]) {
      const r = await call(m, u, kid, m === 'GET' ? undefined : {});
      // الفحص الشكلي قد يسبق فحص الطفل (400)، وما يصل للمعالج يُرفض 403؛ لا يُقبل أبداً.
      assert.ok([400, 403].includes(r.statusCode), `${m} ${u} → ${r.statusCode}`);
      if (r.statusCode === 403) assert.equal(r.json().error, 'child_account');
    }
    assert.equal((await call('POST', `/school/profiles/${pid}/subjects`, kid, { name: 'x' })).statusCode, 403);
    assert.equal((await call('PATCH', `/school/homework/${hw}`, kid, { description: 'x' })).statusCode, 403);
    assert.equal((await call('DELETE', `/school/profiles/${pid}`, kid)).statusCode, 403);
    assert.equal((await call('POST', `/school/profiles/${pid}/pair`, kid)).statusCode, 403);
    // حتى بالقاعدة: الطفل لا يعدل غير حالة الإنجاز.
    await assert.rejects(
      (async () => {
        const c = await apiPool.connect();
        try {
          await c.query('BEGIN');
          await c.query("SELECT set_config('app.user_id', $1, true)", [kid.user_id]);
          await c.query("UPDATE app.homework SET description = 'غش' WHERE id = $1", [hw]);
        } finally {
          await c.query('ROLLBACK');
          c.release();
        }
      })(),
      /students may only change/,
    );
    assert.equal((await q('SELECT description FROM app.homework WHERE id = $1', [hw]))[0].description, 'حل الصفحة 41');
  });

  it('الطفل ينجز الواجب ويجهز الحقيبة، وولي الأمر يُبلَّغ', async () => {
    assert.equal((await call('POST', `/school/homework/${hw}/done`, kid, { done: true })).statusCode, 200);
    assert.ok((await call('GET', `/school/profiles/${pid}/bundle`, G)).json().homework[0].completed_at);
    const n = await q("SELECT title, body, data FROM app.notifications WHERE user_id = $1 AND kind = 'school'", [G.user_id]);
    assert.equal(n.length, 1);
    assert.equal(n[0].data.type, 'homework_done');
    assert.ok(!n[0].body.includes('لينا')); // بلا اسم الطفل
    // تكرار الإنجاز لا يكرر الإشعار.
    await call('POST', `/school/homework/${hw}/done`, kid, { done: true });
    assert.equal((await q("SELECT count(*)::int AS n FROM app.notifications WHERE user_id = $1 AND kind = 'school'", [G.user_id]))[0].n, 1);
    // تراجع.
    await call('POST', `/school/homework/${hw}/done`, kid, { done: false });
    assert.equal((await call('GET', `/school/profiles/${pid}/bundle`, G)).json().homework[0].completed_at, null);

    const today = new Date().toISOString().slice(0, 10);
    assert.equal((await call('POST', `/school/bag/${bagId}/packed`, kid, { packed: true, on: today })).statusCode, 200);
    assert.equal((await call('GET', `/school/profiles/${pid}/bundle`, kid)).json().bag[0].packed_on, today);
    assert.equal((await call('POST', `/school/bag/${bagId}/packed`, kid, { packed: true, on: '2031-01-01' })).statusCode, 422);
    assert.equal((await call('POST', `/school/bag/${bagId}/packed`, kid, { packed: false, on: today })).statusCode, 200);
  });

  it('التجديد يبقي حساب الطفل مقيداً', async () => {
    const r = await call('POST', '/auth/refresh', null, { refresh_token: kid.refresh });
    assert.equal(r.statusCode, 200);
    const renewed = asUser({}, r.json());
    assert.equal((await call('GET', '/family', renewed)).statusCode, 403);
    assert.equal((await call('GET', '/school/profiles', renewed)).statusCode, 200);
    kid = { ...renewed, user_id: kid.user_id, refresh: r.json().refresh_token };
  });

  it('تنبيه المساء بواجبات الغد وامتحانه، مرة واحدة لكل ملف', async () => {
    // الغد بتوقيت دمشق = 2027-03-01 → نختار المساء 18:00 دمشق (15:00 UTC) يوم 2027-02-28.
    const evening = '2027-02-28T15:00:00Z';
    const morning = '2027-02-28T08:00:00Z'; // 11:00 دمشق: قبل الوقت
    await q('DELETE FROM app.notifications');
    assert.equal((await pushPool.query('SELECT app.queue_school_notices($1) AS n', [morning])).rows[0].n, 0);
    const n = (await pushPool.query('SELECT app.queue_school_notices($1) AS n', [evening])).rows[0].n;
    assert.equal(n, 2); // واجب الغد لولي الأمر وللطفل
    assert.equal((await pushPool.query('SELECT app.queue_school_notices($1) AS n', [evening])).rows[0].n, 0);
    const rows = await q("SELECT user_id, title FROM app.notifications WHERE kind = 'school' ORDER BY user_id");
    assert.deepEqual(rows.map((r) => r.user_id).sort(), [G.user_id, kid.user_id].sort());
    assert.ok(rows.every((r) => r.title === 'واجبات الغد'));
    // امتحان الغد.
    await q("UPDATE app.exams SET exam_date = '2027-03-01'");
    assert.equal((await pushPool.query('SELECT app.queue_school_notices($1) AS n', [evening])).rows[0].n, 2);
    // المنجز لا يُنبَّه عنه.
    await q('DELETE FROM app.notifications');
    await q("UPDATE app.homework SET completed_at = now()");
    await q("UPDATE app.exams SET exam_date = '2027-04-01'");
    assert.equal((await pushPool.query('SELECT app.queue_school_notices($1) AS n', [evening])).rows[0].n, 0);
  });

  it('فك الربط يحذف حساب الطفل وجلساته ويبقي الملف', async () => {
    assert.equal((await call('DELETE', `/school/profiles/${pid}/student`, O)).statusCode, 403);
    assert.equal((await call('DELETE', `/school/profiles/${pid}/student`, G)).statusCode, 200);
    assert.equal((await q('SELECT count(*)::int AS n FROM app.users WHERE id = $1', [kid.user_id]))[0].n, 0);
    assert.equal((await call('POST', '/auth/refresh', null, { refresh_token: kid.refresh })).statusCode, 401);
    assert.equal((await call('GET', '/school/profiles', G)).json().profiles.find((p) => p.id === pid).linked, false);
  });

  it('إعادة الربط بجهاز آخر تُبطل جلسة الأول', async () => {
    const c1 = (await call('POST', `/school/profiles/${pid}/pair`, G)).json().code;
    const first = (await call('POST', '/auth/child/pair', null, { code: c1 })).json();
    const c2 = (await call('POST', `/school/profiles/${pid}/pair`, G)).json().code;
    const second = (await call('POST', '/auth/child/pair', null, { code: c2 })).json();
    assert.equal(second.user_id, first.user_id); // نفس حساب الطفل
    assert.equal((await call('POST', '/auth/refresh', null, { refresh_token: first.refresh_token })).statusCode, 401);
    assert.equal((await call('POST', '/auth/refresh', null, { refresh_token: second.refresh_token })).statusCode, 200);
  });

  it('حذف الملف يحذف كل شيء وحساب الطفل', async () => {
    const before = (await q('SELECT student_user_id FROM app.school_profiles WHERE id = $1', [pid]))[0].student_user_id;
    assert.ok(before);
    assert.equal((await call('DELETE', `/school/profiles/${pid}`, G)).statusCode, 200);
    assert.equal((await q('SELECT count(*)::int AS n FROM app.users WHERE id = $1', [before]))[0].n, 0);
    for (const t of ['school_subjects', 'homework', 'exams', 'school_bag_items', 'school_routines', 'school_timetables']) {
      assert.equal((await q(`SELECT count(*)::int AS n FROM app.${t} WHERE profile_id = $1`, [pid]))[0].n, 0, t);
    }
  });

  it('حذف حساب ولي الأمر يزيل ملفات أبنائه وحساباتهم', async () => {
    const id = (await call('POST', '/school/profiles', G, { student_name: 'سارة', grade: 'الثاني', consent: true })).json().id;
    const code2 = (await call('POST', `/school/profiles/${id}/pair`, G)).json().code;
    const child = (await call('POST', '/auth/child/pair', null, { code: code2 })).json();
    assert.ok([200, 204].includes((await call('DELETE', '/me', G)).statusCode));
    assert.equal((await q('SELECT count(*)::int AS n FROM app.users WHERE id = $1', [child.user_id]))[0].n, 0);
    assert.equal((await q('SELECT count(*)::int AS n FROM app.school_profiles WHERE user_id = $1', [G.user_id]))[0].n, 0);
  });
});
