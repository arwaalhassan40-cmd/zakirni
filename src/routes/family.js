import { withUser } from '../db.js';
import { httpError } from '../errors.js';
import { normalizePhone } from '../phone.js';
import { currentPlan } from '../plans.js';

const UUID_RE = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const uuid = { type: 'string', pattern: UUID_RE };

// رسائل الاستثناءات من دوال القاعدة ← (حالة HTTP، رمز).
const DB_ERRORS = {
  not_manager: [403, 'not_manager'],
  family_full: [409, 'family_full'],
  already_member: [409, 'already_member'],
  already_in_family: [409, 'already_in_family'],
  invitation_invalid: [404, 'invitation_invalid'],
  not_member: [403, 'not_member'],
  nudge_limit: [429, 'nudge_limit'],
  share_target_invalid: [422, 'share_target_invalid'],
};

async function guarded(fn) {
  try {
    return await fn();
  } catch (e) {
    const mapped = e.code === 'P0001' ? DB_ERRORS[e.message] : null;
    if (mapped) throw httpError(...mapped);
    if (e.constraint === 'family_one_active') throw httpError(409, 'already_in_family');
    throw e;
  }
}

/** عائلتي الفعّالة (أو null). */
async function myFamily(c, userId) {
  const { rows } = await c.query(
    `SELECT g.id, g.name, g.owner_id, m.role
       FROM app.family_members m JOIN app.family_groups g ON g.id = m.family_id
      WHERE m.user_id = $1 AND m.status = 'active'`,
    [userId],
  );
  return rows[0] ?? null;
}

const need = async (c, userId) => {
  const f = await myFamily(c, userId);
  if (!f) throw httpError(404, 'no_family');
  return f;
};

const SHARE_COLUMN = { reminder: 'reminder_id', event: 'event_id', task: 'task_id', medication: 'medication_id' };

export default async function familyRoutes(app, { apiPool }) {
  const auth = { preHandler: app.authenticate };
  const tx = (req, fn) => withUser(apiPool, req.userId, fn);

  app.get('/family', auth, async (req) =>
    tx(req, async (c) => {
      const mine = await myFamily(c, req.userId);
      const invitesForMe = (await c.query('SELECT * FROM app.my_invitations()')).rows;
      if (!mine) return { family: null, invitations_for_me: invitesForMe };
      const members = (await c.query('SELECT * FROM app.family_roster($1)', [mine.id])).rows.map((m) => ({
        user_id: m.user_id,
        name: m.display_name,
        role: m.role,
        is_owner: m.is_owner,
        is_me: m.user_id === req.userId,
      }));
      const isManager = mine.role === 'manager';
      const pending = isManager
        ? (await c.query(
            `SELECT id, phone, role, expires_at FROM app.family_invitations
              WHERE family_id = $1 AND accepted_at IS NULL AND expires_at > now() ORDER BY created_at`,
            [mine.id],
          )).rows
        : [];
      const limit = (await c.query('SELECT app.family_limit($1) AS n', [mine.id])).rows[0].n;
      return {
        family: {
          id: mine.id,
          name: mine.name,
          role: mine.role,
          is_owner: mine.owner_id === req.userId,
          members,
          invitations: pending,
          limit,
        },
        invitations_for_me: invitesForMe,
      };
    }),
  );

  app.post(
    '/family',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: { name: { type: 'string', minLength: 1, maxLength: 60 } },
        },
      },
    },
    async (req, reply) =>
      guarded(() =>
        tx(req, async (c) => {
          if (await myFamily(c, req.userId)) throw httpError(409, 'already_in_family');
          const plan = await currentPlan(c);
          if (plan.kind !== 'family') throw httpError(402, 'family_plan_required');
          const { rows } = await c.query(
            'INSERT INTO app.family_groups (owner_id, name) VALUES ($1, $2) RETURNING id, name',
            [req.userId, req.body.name.trim()],
          );
          reply.code(201);
          return rows[0];
        }),
      ),
  );

  app.patch(
    '/family',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: { name: { type: 'string', minLength: 1, maxLength: 60 } },
        },
      },
    },
    async (req) =>
      tx(req, async (c) => {
        const f = await need(c, req.userId);
        const r = await c.query('UPDATE app.family_groups SET name = $2 WHERE id = $1', [f.id, req.body.name.trim()]);
        if (!r.rowCount) throw httpError(403, 'not_manager');
        return { ok: true };
      }),
  );

  app.delete('/family', auth, async (req) =>
    tx(req, async (c) => {
      const f = await need(c, req.userId);
      const r = await c.query('DELETE FROM app.family_groups WHERE id = $1', [f.id]);
      if (!r.rowCount) throw httpError(403, 'not_owner');
      return { ok: true };
    }),
  );

  app.post(
    '/family/invitations',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['phone'],
          properties: {
            phone: { type: 'string', minLength: 6, maxLength: 30 },
            role: { type: 'string', enum: ['member', 'child'], default: 'member' },
          },
        },
      },
    },
    async (req, reply) => {
      const phone = normalizePhone(req.body.phone);
      if (!phone) throw httpError(422, 'invalid_phone');
      return guarded(() =>
        tx(req, async (c) => {
          const f = await need(c, req.userId);
          const { rows } = await c.query('SELECT app.invite_member($1, $2, $3) AS id', [f.id, phone, req.body.role]);
          reply.code(201);
          return { id: rows[0].id };
        }),
      );
    },
  );

  app.delete('/family/invitations/:id', { ...auth, schema: { params: { type: 'object', properties: { id: uuid } } } }, async (req) =>
    tx(req, async (c) => {
      const r = await c.query('DELETE FROM app.family_invitations WHERE id = $1 AND accepted_at IS NULL', [req.params.id]);
      if (!r.rowCount) throw httpError(404, 'not_found');
      return { ok: true };
    }),
  );

  app.post('/family/invitations/:id/accept', { ...auth, schema: { params: { type: 'object', properties: { id: uuid } } } }, async (req) =>
    guarded(() =>
      tx(req, async (c) => {
        await c.query('SELECT app.accept_invitation($1)', [req.params.id]);
        return { ok: true };
      }),
    ),
  );

  app.post('/family/invitations/:id/decline', { ...auth, schema: { params: { type: 'object', properties: { id: uuid } } } }, async (req) =>
    tx(req, async (c) => {
      const { rows } = await c.query('SELECT app.decline_invitation($1) AS ok', [req.params.id]);
      if (!rows[0].ok) throw httpError(404, 'invitation_invalid');
      return { ok: true };
    }),
  );

  // :user = معرّف العضو أو "me" للمغادرة.
  app.delete('/family/members/:user', auth, async (req) =>
    tx(req, async (c) => {
      const f = await need(c, req.userId);
      const target = req.params.user === 'me' ? req.userId : req.params.user;
      if (!new RegExp(UUID_RE).test(target)) throw httpError(400, 'invalid_id');
      if (target === f.owner_id) throw httpError(409, 'owner_cannot_leave');
      const r = await c.query('DELETE FROM app.family_members WHERE family_id = $1 AND user_id = $2', [f.id, target]);
      if (!r.rowCount) throw httpError(404, 'not_found');
      return { ok: true };
    }),
  );

  app.post(
    '/family/nudge',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['to'],
          properties: { to: uuid, text: { type: 'string', maxLength: 120 } },
        },
      },
    },
    async (req) =>
      guarded(() =>
        tx(req, async (c) => {
          await c.query('SELECT app.family_nudge($1, $2)', [req.body.to, req.body.text ?? '']);
          return { ok: true };
        }),
      ),
  );

  // ---------- المشاركة ----------
  app.post(
    '/shares',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'id'],
          properties: {
            kind: { type: 'string', enum: Object.keys(SHARE_COLUMN) },
            id: uuid,
            shared_with: { anyOf: [uuid, { type: 'null' }] },
            consent: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      const { kind, id, consent } = req.body;
      const to = req.body.shared_with ?? null;
      if (kind === 'medication') {
        if (!to) throw httpError(422, 'recipient_required');
        if (consent !== true) throw httpError(422, 'consent_required');
      }
      return guarded(() =>
        tx(req, async (c) => {
          const f = await need(c, req.userId);
          const col = SHARE_COLUMN[kind];
          // موعد أو مهمة: نشارك تذكيرها المرافق أيضاً ليرى المتلقي الوقت.
          let companion = null;
          if (kind === 'event' || kind === 'task') {
            const t = kind === 'event' ? 'events' : 'tasks';
            const r = await c.query(`SELECT reminder_id FROM app.${t} WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`, [id, req.userId]);
            if (!r.rows[0]) throw httpError(404, 'not_found');
            companion = r.rows[0].reminder_id;
          }
          const give = async (column, item, withConsent) => {
            await c.query(
              `DELETE FROM app.shares WHERE owner_id = $1 AND family_id = $2 AND ${column} = $3 AND shared_with IS NOT DISTINCT FROM $4`,
              [req.userId, f.id, item, to],
            );
            const { rows } = await c.query(
              `INSERT INTO app.shares (family_id, owner_id, shared_with, ${column}, health_consent_at)
               VALUES ($1, $2, $3, $4, ${withConsent ? 'now()' : 'NULL'}) RETURNING id`,
              [f.id, req.userId, to, item],
            );
            return rows[0].id;
          };
          const shareId = await give(col, id, kind === 'medication');
          if (companion) await give('reminder_id', companion, false);
          reply.code(201);
          return { id: shareId };
        }),
      );
    },
  );

  app.get('/shares', auth, async (req) =>
    tx(req, async (c) => {
      const { rows } = await c.query(
        `SELECT id, shared_with, reminder_id, event_id, task_id, medication_id, created_at
           FROM app.shares s WHERE owner_id = $1
            AND NOT (reminder_id IS NOT NULL AND (
                  EXISTS (SELECT 1 FROM app.events e WHERE e.reminder_id = s.reminder_id)
               OR EXISTS (SELECT 1 FROM app.tasks t WHERE t.reminder_id = s.reminder_id)))
          ORDER BY created_at DESC`,
        [req.userId],
      );
      return {
        shares: rows.map((r) => ({
          id: r.id,
          shared_with: r.shared_with,
          kind: r.event_id ? 'event' : r.task_id ? 'task' : r.medication_id ? 'medication' : 'reminder',
          item_id: r.event_id ?? r.task_id ?? r.medication_id ?? r.reminder_id,
          created_at: r.created_at,
        })),
      };
    }),
  );

  app.delete('/shares/:id', { ...auth, schema: { params: { type: 'object', properties: { id: uuid } } } }, async (req) =>
    tx(req, async (c) => {
      const { rows } = await c.query(
        'DELETE FROM app.shares WHERE id = $1 AND owner_id = $2 RETURNING family_id, shared_with, event_id, task_id',
        [req.params.id, req.userId],
      );
      const s = rows[0];
      if (!s) throw httpError(404, 'not_found');
      // نزيل التذكير المرافق أيضاً.
      const t = s.event_id ? 'events' : s.task_id ? 'tasks' : null;
      if (t) {
        await c.query(
          `DELETE FROM app.shares sh USING app.${t} x
            WHERE x.id = $1 AND x.user_id = $2 AND sh.reminder_id = x.reminder_id
              AND sh.owner_id = $2 AND sh.family_id = $3 AND sh.shared_with IS NOT DISTINCT FROM $4`,
          [s.event_id ?? s.task_id, req.userId, s.family_id, s.shared_with],
        );
      }
      return { ok: true };
    }),
  );

  // ما شاركه الآخرون معي (قراءة فقط). سياسات الصفوف هي التي تحدد ما يظهر.
  app.get('/family/shared', auth, async (req) =>
    tx(req, async (c) => {
      const f = await myFamily(c, req.userId);
      if (!f) return { reminders: [], events: [], tasks: [], medications: [] };
      const names = new Map(
        (await c.query('SELECT user_id, display_name FROM app.family_roster($1)', [f.id])).rows.map((r) => [
          r.user_id,
          r.display_name,
        ]),
      );
      const q = async (sql) =>
        (await c.query(sql, [req.userId])).rows.map((r) => ({ ...r, owner_name: names.get(r.user_id) ?? '' }));
      const reminders = await q(
        `SELECT r.id, r.user_id, r.title, r.description, r.category, r.start_local, r.repeat, r.interval_n,
                r.weekdays, r.until_local
           FROM app.reminders r
          WHERE r.user_id <> $1 AND r.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM app.events e WHERE e.reminder_id = r.id)
            AND NOT EXISTS (SELECT 1 FROM app.tasks t WHERE t.reminder_id = r.id)
          ORDER BY r.start_local`,
      );
      const events = await q(
        `SELECT e.id, e.user_id, e.title, e.kind, e.location, e.notes, e.ends_local, r.start_local
           FROM app.events e LEFT JOIN app.reminders r ON r.id = e.reminder_id
          WHERE e.user_id <> $1 AND e.deleted_at IS NULL ORDER BY r.start_local NULLS LAST`,
      );
      const tasks = await q(
        `SELECT t.id, t.user_id, t.title, t.category, t.priority, t.due_local, t.completed_at,
                coalesce((SELECT json_agg(json_build_object('title', s.title, 'done', s.done) ORDER BY s.position)
                            FROM app.task_steps s WHERE s.task_id = t.id), '[]') AS steps
           FROM app.tasks t WHERE t.user_id <> $1 AND t.deleted_at IS NULL ORDER BY t.due_local NULLS LAST`,
      );
      const medications = await q(
        `SELECT m.id, m.user_id, m.name, m.dose_text, m.start_date, m.end_date, m.every_days, m.notes,
                coalesce((SELECT json_agg(to_char(s.time_of_day, 'HH24:MI') ORDER BY s.time_of_day)
                            FROM app.medication_schedules s
                           WHERE s.medication_id = m.id AND s.deleted_at IS NULL), '[]') AS times
           FROM app.medications m WHERE m.user_id <> $1 AND m.deleted_at IS NULL ORDER BY m.name`,
      );
      return { reminders, events, tasks, medications };
    }),
  );
}
