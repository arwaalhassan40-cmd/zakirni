#!/usr/bin/env node
/**
 * أدوات الإدارة (بدل لوحة الإدارة مؤقتاً). تتصل بدور zakkirni_admin مباشرة،
 * فلا يوجد مسار إداري على الإنترنت.
 *
 *   node scripts/admin.js gen --plan individual_m --months 1 --count 50 --batch 2026-12-A --agent "اسم الوكيل" [--price 25000] [--expires 2027-06-30]
 *   node scripts/admin.js activate --phone 0933123456 --plan individual_m --months 1 [--note "حوالة"] [--price 25000]
 *   node scripts/admin.js revoke --batch 2026-12-A      (أو --code XXXX-XXXX-XXXX)
 *   node scripts/admin.js stats [--batch 2026-12-A]
 *   node scripts/admin.js user --phone 0933123456
 *
 * المتغيرات: ADMIN_DATABASE_URL و CODE_SECRET (نفس قيمة الخادم) و DB_SSL/DB_CA كالخادم.
 */
import { parseArgs } from 'node:util';
import { generateCode, hashCode, normalizeCode } from '../src/codes.js';
import { normalizePhone } from '../src/phone.js';

const need = (v, name) => {
  if (v === undefined || v === '') throw new Error(`الخيار --${name} مطلوب`);
  return v;
};

async function planId(c, code) {
  const { rows } = await c.query('SELECT id FROM app.plans WHERE code = $1', [code]);
  if (!rows[0]) throw new Error(`باقة غير معروفة: ${code}`);
  return rows[0].id;
}

async function findUser(c, phoneInput) {
  const phone = normalizePhone(need(phoneInput, 'phone'));
  if (!phone) throw new Error('رقم هاتف غير صالح');
  const { rows } = await c.query('SELECT id, display_name FROM app.users WHERE phone = $1', [phone]);
  if (!rows[0]) throw new Error('لا يوجد مستخدم بهذا الرقم (يجب أن يكون سجّل دخوله مرة)');
  return { ...rows[0], phone };
}

const fmtDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '-');

export async function run(argv, { pool, codeSecret, out = console.log }) {
  const [cmd, ...rest] = argv;
  const { values: a } = parseArgs({
    args: rest,
    options: {
      plan: { type: 'string' }, months: { type: 'string' }, count: { type: 'string' },
      batch: { type: 'string' }, agent: { type: 'string' }, price: { type: 'string' },
      expires: { type: 'string' }, phone: { type: 'string' }, note: { type: 'string' },
      code: { type: 'string' },
    },
  });
  const c = await pool.connect();
  try {
    if (cmd === 'gen') {
      const count = Number(need(a.count, 'count'));
      const months = Number(need(a.months, 'months'));
      if (!Number.isInteger(count) || count < 1 || count > 1000) throw new Error('--count بين 1 و1000');
      if (!Number.isInteger(months) || months < 1 || months > 24) throw new Error('--months بين 1 و24');
      const price = Number(a.price ?? 0);
      if (!Number.isInteger(price) || price < 0) throw new Error('--price غير صالح');
      const pid = await planId(c, need(a.plan, 'plan'));
      const batch = need(a.batch, 'batch');
      const codes = Array.from({ length: count }, generateCode);
      await c.query('BEGIN');
      for (const code of codes) {
        await c.query(
          `INSERT INTO app.activation_codes (code_hash, plan_id, months, batch, agent, price_minor, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [hashCode(code, codeSecret), pid, months, batch, a.agent ?? null, price, a.expires ?? null],
        );
      }
      await c.query(
        `INSERT INTO app.audit_logs (actor_kind, action, entity, meta) VALUES ('admin', 'codes.generate', 'activation_codes', $1)`,
        [JSON.stringify({ batch, count, plan: a.plan, months })],
      );
      await c.query('COMMIT');
      // الأكواد تظهر هنا مرة واحدة فقط: لا نخزنها بل بصمتها.
      out('code,plan,months,batch,agent');
      for (const code of codes) out(`${code},${a.plan},${months},${batch},${a.agent ?? ''}`);
    } else if (cmd === 'activate') {
      const user = await findUser(c, a.phone);
      const months = Number(need(a.months, 'months'));
      if (!Number.isInteger(months) || months < 1 || months > 24) throw new Error('--months بين 1 و24');
      const pid = await planId(c, need(a.plan, 'plan'));
      await c.query('BEGIN');
      const { rows } = await c.query('SELECT app.grant_subscription($1, $2, $3) AS ends_at', [user.id, pid, months]);
      const price = Number(a.price ?? 0);
      if (price > 0) {
        await c.query(
          `INSERT INTO app.subscription_payments (user_id, subscription_id, amount_minor, currency, method)
           SELECT $1, s.id, $2, 'SYP', 'manual' FROM app.subscriptions s
            WHERE s.user_id = $1 AND s.status IN ('trial','active','past_due') LIMIT 1`,
          [user.id, price],
        );
      }
      await c.query(
        `INSERT INTO app.audit_logs (actor_kind, action, entity, entity_id, meta)
         VALUES ('admin', 'subscription.manual', 'users', $1, $2)`,
        [user.id, JSON.stringify({ plan: a.plan, months, note: a.note ?? null })],
      );
      await c.query('COMMIT');
      out(`تم: ${user.phone} حتى ${fmtDate(rows[0].ends_at)}`);
    } else if (cmd === 'revoke') {
      let res;
      if (a.code) {
        const code = normalizeCode(a.code);
        if (!code) throw new Error('كود غير صالح');
        res = await c.query(
          'UPDATE app.activation_codes SET revoked_at = now() WHERE code_hash = $1 AND redeemed_at IS NULL AND revoked_at IS NULL',
          [hashCode(code, codeSecret)],
        );
      } else {
        res = await c.query(
          'UPDATE app.activation_codes SET revoked_at = now() WHERE batch = $1 AND redeemed_at IS NULL AND revoked_at IS NULL',
          [need(a.batch, 'batch')],
        );
      }
      out(`أُلغي ${res.rowCount} كود (ما استُبدل منها لا يتأثر)`);
    } else if (cmd === 'stats') {
      const { rows } = await c.query(
        `SELECT batch, coalesce(agent, '-') AS agent, count(*)::int AS total,
                count(redeemed_at)::int AS redeemed, count(revoked_at)::int AS revoked,
                coalesce(sum(price_minor) FILTER (WHERE redeemed_at IS NOT NULL), 0)::bigint AS revenue
           FROM app.activation_codes WHERE ($1::text IS NULL OR batch = $1)
          GROUP BY batch, agent ORDER BY batch`,
        [a.batch ?? null],
      );
      out('batch | agent | total | redeemed | revoked | revenue');
      for (const r of rows) out(`${r.batch} | ${r.agent} | ${r.total} | ${r.redeemed} | ${r.revoked} | ${r.revenue}`);
    } else if (cmd === 'user') {
      const user = await findUser(c, a.phone);
      const { rows } = await c.query(
        `SELECT p.code, s.status, s.ends_at FROM app.subscriptions s JOIN app.plans p ON p.id = s.plan_id
          WHERE s.user_id = $1 ORDER BY s.starts_at DESC LIMIT 5`,
        [user.id],
      );
      out(`${user.phone} (${user.display_name ?? 'بلا اسم'})`);
      if (!rows.length) out('بلا اشتراكات: المجانية');
      for (const r of rows) out(`${r.code} | ${r.status} | حتى ${fmtDate(r.ends_at)}`);
    } else {
      throw new Error('أمر غير معروف. الأوامر: gen, activate, revoke, stats, user');
    }
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { makePool } = await import('../src/db.js');
  const url = process.env.ADMIN_DATABASE_URL;
  const secret = process.env.CODE_SECRET;
  if (!url || !secret || secret.length < 32) {
    console.error('ADMIN_DATABASE_URL و CODE_SECRET (32+ حرفاً) مطلوبان');
    process.exit(1);
  }
  const pool = makePool(url, {
    ssl: (process.env.DB_SSL ?? 'on') === 'on',
    caPath: process.env.DB_CA_PATH,
    ca: process.env.DB_CA?.replaceAll('\\n', '\n'),
    max: 1,
  });
  try {
    await run(process.argv.slice(2), { pool, codeSecret: secret });
  } catch (e) {
    console.error('خطأ:', e.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
