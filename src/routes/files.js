import { randomUUID } from 'node:crypto';
import { withUser } from '../db.js';
import { httpError } from '../errors.js';
import { currentPlan, fileUsage } from '../plans.js';

const MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** صور فقط، بحد حجم وحصة حسب الباقة. الرفع مباشر من الهاتف إلى R2 برابط مؤقت. */
export default async function fileRoutes(app, { apiPool, config, storage }) {
  const auth = { preHandler: app.authenticate };
  const need = () => {
    if (!storage) throw httpError(503, 'storage_unavailable');
    return storage;
  };

  async function checkQuota(c, size) {
    const [plan, used] = await Promise.all([currentPlan(c), fileUsage(c)]);
    if (used.count + 1 > plan.limits.files_max || used.bytes + size > plan.limits.files_bytes_max) {
      throw httpError(402, 'quota_exceeded');
    }
  }

  app.post(
    '/files/presign',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['mime_type', 'size_bytes'],
          properties: {
            mime_type: { type: 'string', maxLength: 50 },
            size_bytes: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (req) => {
      const s = need();
      const { mime_type: mime, size_bytes: size } = req.body;
      if (!MIMES.has(mime)) throw httpError(415, 'unsupported_type');
      if (size > config.fileMaxBytes) throw httpError(413, 'file_too_large');
      await withUser(apiPool, req.userId, (c) => checkQuota(c, size));
      const key = `tmp/${req.userId}/${randomUUID()}`;
      return {
        upload_key: key,
        upload_url: await s.presignPut(key, mime, size),
        headers: { 'content-type': mime },
      };
    },
  );

  // بعد الرفع: نتحقق من الملف الفعلي ثم نسجله وننقله لمكانه النهائي.
  app.post(
    '/files',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['upload_key'],
          properties: { upload_key: { type: 'string', maxLength: 120 } },
        },
      },
    },
    async (req, reply) => {
      const s = need();
      const key = req.body.upload_key;
      if (!new RegExp(`^tmp/${req.userId}/${UUID}$`).test(key)) throw httpError(400, 'invalid_key');
      const head = await s.head(key);
      if (!head) throw httpError(404, 'upload_missing');
      const mime = (head.mime ?? '').toLowerCase();
      if (!MIMES.has(mime)) {
        await s.remove(key);
        throw httpError(415, 'unsupported_type');
      }
      if (head.size < 1 || head.size > config.fileMaxBytes) {
        await s.remove(key);
        throw httpError(413, 'file_too_large');
      }
      const id = randomUUID();
      const finalKey = `f/${req.userId}/${id}`;
      try {
        const row = await withUser(apiPool, req.userId, async (c) => {
          await checkQuota(c, head.size);
          await s.copy(key, finalKey);
          const { rows } = await c.query(
            `INSERT INTO app.files (id, user_id, storage_key, mime_type, size_bytes)
             VALUES ($1, $2, $3, $4, $5) RETURNING id, mime_type, size_bytes`,
            [id, req.userId, finalKey, mime, head.size],
          );
          return rows[0];
        });
        await s.remove(key).catch(() => {});
        return reply.code(201).send(row);
      } catch (e) {
        await s.remove(finalKey).catch(() => {});
        await s.remove(key).catch(() => {});
        throw e;
      }
    },
  );

  app.get('/files/:id/url', auth, async (req) => {
    const s = need();
    const row = await withUser(apiPool, req.userId, async (c) => {
      const { rows } = await c.query('SELECT storage_key, mime_type FROM app.files WHERE id = $1', [req.params.id]);
      return rows[0];
    });
    if (!row) throw httpError(404, 'not_found');
    return { url: await s.presignGet(row.storage_key), mime_type: row.mime_type };
  });

  app.delete('/files/:id', auth, async (req, reply) => {
    const s = need();
    const row = await withUser(apiPool, req.userId, async (c) => {
      const { rows } = await c.query('DELETE FROM app.files WHERE id = $1 RETURNING storage_key', [req.params.id]);
      return rows[0];
    });
    if (!row) throw httpError(404, 'not_found');
    await s.remove(row.storage_key).catch(() => {});
    return reply.code(204).send();
  });
}
