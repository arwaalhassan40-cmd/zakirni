import { randomInt, createHmac } from 'node:crypto';
import { withUser } from '../db.js';
import { httpError } from '../errors.js';
import { currentPlan } from '../plans.js';
import { COLLECTIONS, COLLECTION_NAMES, PROFILE_PROPS } from '../school.js';

const UUID_RE = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const idParams = (...names) => ({
  type: 'object',
  properties: Object.fromEntries(names.map((n) => [n, { type: 'string', pattern: UUID_RE }])),
});
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // بلا 0/O/1/I/L

export const newPairingCode = () => {
  const c = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `${c.slice(0, 4)}-${c.slice(4)}`;
};
export const normalizePairing = (s) => {
  const t = String(s).toUpperCase().replace(/[^A-Z2-9]/g, '');
  return t.length === 8 && [...t].every((ch) => ALPHABET.includes(ch)) ? `${t.slice(0, 4)}-${t.slice(4)}` : null;
};
export const hashPairing = (code, secret) => createHmac('sha256', secret).update(`pair:${code}`).digest('hex');

const DB_ERRORS = { not_guardian: [403, 'not_guardian'] };

async function guarded(fn) {
  try {
    return await fn();
  } catch (e) {
    const mapped = e.code === 'P0001' ? DB_ERRORS[e.message] : null;
    if (mapped) throw httpError(...mapped);
    throw e;
  }
}

export default async function schoolRoutes(app, { config, apiPool }) {
  const auth = { preHandler: app.authenticate };
  const tx = (req, fn) => withUser(apiPool, req.userId, fn);
  const guardianOnly = (req) => {
    if (req.isChild) throw httpError(403, 'child_account');
  };

  const profileCols = Object.keys(PROFILE_PROPS);

  // ملفاتي كولي أمر، أو ملفي كطالب.
  app.get('/school/profiles', auth, async (req) =>
    tx(req, async (c) => {
      const { rows } = await c.query(
        `SELECT p.id, p.student_name, p.grade, p.school_name, p.school_days,
                to_char(p.leave_time, 'HH24:MI') AS leave_time, to_char(p.return_time, 'HH24:MI') AS return_time,
                p.guardian_name, p.notify_guardian, (p.student_user_id IS NOT NULL) AS linked,
                (p.user_id = $1) AS is_guardian
           FROM app.school_profiles p WHERE p.deleted_at IS NULL ORDER BY p.student_name`,
        [req.userId],
      );
      const plan = await currentPlan(c);
      return { profiles: rows, limit: Number(plan.limits?.school_profiles_max ?? 0) };
    }),
  );

  app.post(
    '/school/profiles',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['student_name', 'grade', 'consent'],
          properties: { ...PROFILE_PROPS, consent: { type: 'boolean' } },
        },
      },
    },
    async (req, reply) => {
      guardianOnly(req);
      if (req.body.consent !== true) throw httpError(422, 'consent_required');
      return tx(req, async (c) => {
        const plan = await currentPlan(c);
        const used = (await c.query('SELECT count(*)::int AS n FROM app.school_profiles WHERE user_id = $1 AND deleted_at IS NULL', [req.userId])).rows[0].n;
        if (used >= Number(plan.limits?.school_profiles_max ?? 0)) throw httpError(402, 'school_limit');
        const keys = Object.keys(req.body).filter((k) => profileCols.includes(k));
        const { rows } = await c.query(
          `INSERT INTO app.school_profiles (user_id, guardian_consent_at${keys.map((k) => `, ${k}`).join('')})
           VALUES ($1, now()${keys.map((_, i) => `, $${i + 2}`).join('')}) RETURNING id`,
          [req.userId, ...keys.map((k) => (k === 'school_days' ? req.body[k] : req.body[k]))],
        );
        reply.code(201);
        return { id: rows[0].id };
      });
    },
  );

  app.patch(
    '/school/profiles/:id',
    {
      ...auth,
      schema: {
        params: idParams('id'),
        body: { type: 'object', additionalProperties: false, minProperties: 1, properties: PROFILE_PROPS },
      },
    },
    async (req) => {
      guardianOnly(req);
      return tx(req, async (c) => {
        const keys = Object.keys(req.body);
        const r = await c.query(
          `UPDATE app.school_profiles SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')}
            WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
          [req.params.id, req.userId, ...keys.map((k) => req.body[k])],
        );
        if (!r.rowCount) throw httpError(404, 'not_found');
        return { ok: true };
      });
    },
  );

  // حذف نهائي للملف وكل ما تحته (واجبات وجداول...) وحساب الطفل المربوط.
  app.delete('/school/profiles/:id', { ...auth, schema: { params: idParams('id') } }, async (req) => {
    guardianOnly(req);
    return guarded(() =>
      tx(req, async (c) => {
        if (!(await c.query('SELECT 1 FROM app.school_profiles WHERE id = $1 AND user_id = $2', [req.params.id, req.userId])).rowCount) {
          throw httpError(404, 'not_found');
        }
        await c.query('SELECT app.unlink_student($1)', [req.params.id]);
        await c.query('DELETE FROM app.school_profiles WHERE id = $1', [req.params.id]);
        return { ok: true };
      }),
    );
  });

  // كل ما يخص ملفاً في طلب واحد (يخزنه التطبيق للعمل دون إنترنت).
  app.get('/school/profiles/:id/bundle', { ...auth, schema: { params: idParams('id') } }, async (req) =>
    tx(req, async (c) => {
      const p = await c.query(
        `SELECT id, student_name, grade, school_name, school_days,
                to_char(leave_time, 'HH24:MI') AS leave_time, to_char(return_time, 'HH24:MI') AS return_time,
                guardian_name, notify_guardian, (student_user_id IS NOT NULL) AS linked, (user_id = $2) AS is_guardian
           FROM app.school_profiles WHERE id = $1 AND deleted_at IS NULL`,
        [req.params.id, req.userId],
      );
      if (!p.rows[0]) throw httpError(404, 'not_found');
      const q = async (sql) => (await c.query(sql, [req.params.id])).rows;
      return {
        profile: p.rows[0],
        subjects: await q('SELECT id, name, teacher, color FROM app.school_subjects WHERE profile_id = $1 ORDER BY name'),
        timetable: await q(
          `SELECT id, subject_id, weekday, to_char(starts, 'HH24:MI') AS starts, to_char(ends, 'HH24:MI') AS ends
             FROM app.school_timetables WHERE profile_id = $1 ORDER BY weekday, starts`),
        homework: await q(
          `SELECT id, subject_id, description, due_date, priority, completed_at
             FROM app.homework WHERE profile_id = $1 AND deleted_at IS NULL ORDER BY due_date, id`),
        exams: await q(
          `SELECT id, subject_id, exam_date, to_char(exam_time, 'HH24:MI') AS exam_time, material, notes
             FROM app.exams WHERE profile_id = $1 AND deleted_at IS NULL ORDER BY exam_date`),
        bag: await q('SELECT id, weekday, item, packed_on FROM app.school_bag_items WHERE profile_id = $1 ORDER BY weekday, item'),
        routines: await q(
          `SELECT id, kind, weekday, to_char(starts, 'HH24:MI') AS starts, to_char(ends, 'HH24:MI') AS ends
             FROM app.school_routines WHERE profile_id = $1 ORDER BY starts`),
      };
    }),
  );

  // ---------- مجموعات الملف ----------
  for (const name of COLLECTION_NAMES) {
    const col = COLLECTIONS[name];
    const body = (required) => ({
      type: 'object',
      additionalProperties: false,
      ...(required ? { required: col.required } : { minProperties: 1 }),
      properties: col.props,
    });
    const keysOf = (b) => Object.keys(b);

    app.post(`/school/profiles/:id/${name}`, { ...auth, schema: { params: idParams('id'), body: body(true) } }, async (req, reply) => {
      guardianOnly(req);
      return tx(req, async (c) => {
        const ks = keysOf(req.body);
        const { rows } = await c.query(
          `INSERT INTO app.${col.table} (profile_id${ks.map((k) => `, ${k}`).join('')})
           SELECT p.id${ks.map((_, i) => `, $${i + 2}`).join('')}
             FROM app.school_profiles p WHERE p.id = $1 AND p.user_id = $${ks.length + 2} AND p.deleted_at IS NULL
           RETURNING id`,
          [req.params.id, ...ks.map((k) => req.body[k]), req.userId],
        );
        if (!rows[0]) throw httpError(404, 'not_found');
        reply.code(201);
        return { id: rows[0].id };
      });
    });

    app.patch(`/school/${name}/:id`, { ...auth, schema: { params: idParams('id'), body: body(false) } }, async (req) => {
      guardianOnly(req);
      return tx(req, async (c) => {
        const ks = keysOf(req.body);
        const r = await c.query(
          `UPDATE app.${col.table} t SET ${ks.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE t.id = $1
              AND EXISTS (SELECT 1 FROM app.school_profiles p WHERE p.id = t.profile_id AND p.user_id = $${ks.length + 2})
              ${col.soft ? 'AND t.deleted_at IS NULL' : ''}`,
          [req.params.id, ...ks.map((k) => req.body[k]), req.userId],
        );
        if (!r.rowCount) throw httpError(404, 'not_found');
        return { ok: true };
      });
    });

    app.delete(`/school/${name}/:id`, { ...auth, schema: { params: idParams('id') } }, async (req) => {
      guardianOnly(req);
      return tx(req, async (c) => {
        const r = await c.query(
          `DELETE FROM app.${col.table} t WHERE t.id = $1
              AND EXISTS (SELECT 1 FROM app.school_profiles p WHERE p.id = t.profile_id AND p.user_id = $2)`,
          [req.params.id, req.userId],
        );
        if (!r.rowCount) throw httpError(404, 'not_found');
        return { ok: true };
      });
    });
  }

  // ---------- ما يفعله الطالب (وولي الأمر أيضاً) ----------
  app.post(
    '/school/homework/:id/done',
    {
      ...auth,
      schema: {
        params: idParams('id'),
        body: { type: 'object', additionalProperties: false, required: ['done'], properties: { done: { type: 'boolean' } } },
      },
    },
    async (req) =>
      tx(req, async (c) => {
        const r = await c.query(
          `UPDATE app.homework SET completed_at = ${req.body.done ? 'coalesce(completed_at, now())' : 'NULL'}
            WHERE id = $1 AND deleted_at IS NULL`,
          [req.params.id],
        );
        if (!r.rowCount) throw httpError(404, 'not_found');
        return { ok: true };
      }),
  );

  app.post(
    '/school/bag/:id/packed',
    {
      ...auth,
      schema: {
        params: idParams('id'),
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['packed', 'on'],
          properties: { packed: { type: 'boolean' }, on: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' } },
        },
      },
    },
    async (req) =>
      tx(req, async (c) => {
        // تاريخ الجهاز المحلي، بشرط أن يقارب تاريخ الخادم (يوم واحد).
        const ok = (await c.query(`SELECT abs($1::date - current_date) <= 1 AS ok`, [req.body.on])).rows[0].ok;
        if (!ok) throw httpError(422, 'invalid_value');
        const r = await c.query(
          `UPDATE app.school_bag_items SET packed_on = ${req.body.packed ? '$2::date' : 'NULL'} WHERE id = $1`,
          req.body.packed ? [req.params.id, req.body.on] : [req.params.id],
        );
        if (!r.rowCount) throw httpError(404, 'not_found');
        return { ok: true };
      }),
  );

  // ---------- ربط جهاز الطفل ----------
  app.post('/school/profiles/:id/pair', { ...auth, schema: { params: idParams('id') } }, async (req) => {
    guardianOnly(req);
    return guarded(() =>
      tx(req, async (c) => {
        const code = newPairingCode();
        const { rows } = await c.query('SELECT app.create_pairing($1, $2) AS expires_at', [
          req.params.id,
          hashPairing(code, config.codeSecret),
        ]);
        return { code, expires_at: rows[0].expires_at };
      }),
    );
  });

  app.delete('/school/profiles/:id/student', { ...auth, schema: { params: idParams('id') } }, async (req) => {
    guardianOnly(req);
    return guarded(() =>
      tx(req, async (c) => {
        await c.query('SELECT app.unlink_student($1)', [req.params.id]);
        return { ok: true };
      }),
    );
  });
}
