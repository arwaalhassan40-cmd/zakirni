import { withUser } from '../db.js';

export default async function notificationRoutes(app, { apiPool }) {
  const auth = { preHandler: app.authenticate };

  // تسجيل رمز FCM لهذا الجهاز (يُستدعى بعد الدخول وعند تجدد الرمز).
  app.put(
    '/devices',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['push_token'],
          properties: {
            push_token: { type: 'string', minLength: 20, maxLength: 4096 },
            platform: { type: 'string', enum: ['android', 'ios'], default: 'android' },
            app_version: { type: 'string', maxLength: 30 },
          },
        },
      },
    },
    async (req) =>
      withUser(apiPool, req.userId, async (c) => {
        const { rows } = await c.query('SELECT app.register_device($1, $2, $3) AS id', [
          req.body.push_token,
          req.body.platform,
          req.body.app_version ?? null,
        ]);
        return { id: rows[0].id };
      }),
  );

  // عند تسجيل الخروج: لا يصل الإشعار لجهاز خرج منه المستخدم.
  app.post(
    '/devices/unregister',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['push_token'],
          properties: { push_token: { type: 'string', minLength: 20, maxLength: 4096 } },
        },
      },
    },
    async (req) =>
      withUser(apiPool, req.userId, async (c) => {
        await c.query('DELETE FROM app.devices WHERE push_token = $1', [req.body.push_token]);
        return { ok: true };
      }),
  );

  app.get('/notifications', auth, async (req) =>
    withUser(apiPool, req.userId, async (c) => {
      const { rows } = await c.query(
        `SELECT id, kind, title, body, data, scheduled_for, read_at FROM app.notifications
          WHERE scheduled_for <= now() ORDER BY scheduled_for DESC LIMIT 50`,
      );
      const unread = (await c.query('SELECT count(*)::int AS n FROM app.notifications WHERE read_at IS NULL AND scheduled_for <= now()')).rows[0].n;
      return { items: rows, unread };
    }),
  );

  app.post(
    '/notifications/read',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ids: {
              type: 'array',
              maxItems: 100,
              items: { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' },
            },
          },
        },
      },
    },
    async (req) =>
      withUser(apiPool, req.userId, async (c) => {
        const ids = req.body?.ids;
        const r = ids
          ? await c.query('UPDATE app.notifications SET read_at = now() WHERE id = ANY($1::uuid[]) AND read_at IS NULL', [ids])
          : await c.query('UPDATE app.notifications SET read_at = now() WHERE read_at IS NULL');
        return { updated: r.rowCount };
      }),
  );
}
