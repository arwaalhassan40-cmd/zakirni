import { withUser } from '../db.js';
import { httpError } from '../errors.js';

export default async function meRoutes(app, { apiPool, storage }) {
  const auth = { preHandler: app.authenticate };

  app.get('/me', auth, async (req) =>
    withUser(apiPool, req.userId, async (c) => {
      const user = await c.query(
        `SELECT id, display_name, phone, email, birth_year, is_child, language, country, timezone, created_at
           FROM app.users WHERE id = $1`,
        [req.userId],
      );
      if (!user.rows[0]) throw httpError(404, 'not_found');
      const settings = await c.query('SELECT * FROM app.user_settings WHERE user_id = $1', [req.userId]);
      return { user: user.rows[0], settings: settings.rows[0] ?? null };
    }),
  );

  app.patch(
    '/me',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            display_name: { type: 'string', minLength: 1, maxLength: 100 },
            birth_year: { type: ['integer', 'null'] },
            language: { type: 'string', maxLength: 10 },
            country: { type: 'string', minLength: 2, maxLength: 2 },
            timezone: { type: 'string', maxLength: 64 },
          },
        },
      },
    },
    async (req) =>
      withUser(apiPool, req.userId, async (c) => {
        const keys = Object.keys(req.body);
        const sets = keys.map((k, i) => `${k} = $${i + 2}`);
        const { rows } = await c.query(
          `UPDATE app.users SET ${sets.join(', ')} WHERE id = $1
           RETURNING id, display_name, birth_year, language, country, timezone`,
          [req.userId, ...keys.map((k) => req.body[k])],
        );
        return rows[0];
      }),
  );

  app.put(
    '/me/settings',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          minProperties: 1,
          properties: {
            dialect: { type: 'string', maxLength: 20 },
            snooze_minutes: { type: 'integer' },
            max_repeats: { type: 'integer' },
            sound: { type: ['string', 'null'], maxLength: 100 },
            muted_sections: { type: 'array', items: { type: 'string', maxLength: 30 }, maxItems: 20 },
            paused_until: { type: ['string', 'null'], maxLength: 40 },
            backup_enabled: { type: 'boolean' },
          },
        },
      },
    },
    async (req) =>
      withUser(apiPool, req.userId, async (c) => {
        const keys = Object.keys(req.body);
        const { rows } = await c.query(
          `INSERT INTO app.user_settings (user_id, ${keys.join(', ')})
           VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')})
           ON CONFLICT (user_id) DO UPDATE SET ${keys.map((k) => `${k} = EXCLUDED.${k}`).join(', ')}
           RETURNING *`,
          [req.userId, ...keys.map((k) => req.body[k])],
        );
        return rows[0];
      }),
  );

  // حذف فوري للحساب وكل بياناته (يبقى سجل التدقيق والمدفوعات المالية).
  app.delete('/me', auth, async (req, reply) => {
    // مفاتيح ملفاته قبل الحذف، فنمسح الملفات من التخزين أيضاً.
    const keys = await withUser(apiPool, req.userId, async (c) => {
      const { rows } = await c.query('SELECT storage_key FROM app.files');
      await c.query('SELECT app.delete_my_account()');
      return rows.map((r) => r.storage_key);
    });
    if (storage) await Promise.allSettled(keys.map((k) => storage.remove(k)));
    return reply.code(204).send();
  });
}
