import { withUser } from '../db.js';
import { httpError } from '../errors.js';
import { LOGS } from '../tables.js';

export default async function logRoutes(app, { apiPool }) {
  const auth = { preHandler: app.authenticate };

  // تسجيل تأكيد/تأجيل/تخطي جرعة أو تذكير، أو دفع فاتورة. التكرار آمن (idempotent).
  app.put('/logs/:kind', { ...auth, schema: { body: { type: 'object' } } }, async (req) => {
    const cfg = LOGS[req.params.kind];
    if (!cfg) throw httpError(404, 'unknown_kind');
    const body = req.body;
    for (const k of Object.keys(body)) {
      if (!cfg.cols.includes(k)) throw httpError(400, `unknown_column:${k}`);
    }
    for (const k of cfg.key) {
      if (body[k] === undefined) throw httpError(400, `missing:${k}`);
    }
    // الحقل الاختياري الغائب يعني "بدون قيمة"، فيمسح قيمته القديمة (مثل انتهاء التأجيل).
    const cols = cfg.cols.filter((k) => body[k] !== undefined || cfg.resetNull?.includes(k));
    const names = ['user_id', ...cols];
    const sets = cols.filter((k) => !cfg.key.includes(k)).map((k) => `${k} = EXCLUDED.${k}`);
    if (cfg.extraSet) sets.push(cfg.extraSet);
    if (sets.length === 0) sets.push('user_id = EXCLUDED.user_id');

    const { rows } = await withUser(apiPool, req.userId, (c) =>
      c.query(
        `INSERT INTO app.${cfg.table} (${names.join(', ')})
         VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})
         ON CONFLICT (${cfg.key.join(', ')}) DO UPDATE SET ${sets.join(', ')}
         RETURNING id, updated_at`,
        [req.userId, ...cols.map((k) => body[k] ?? null)],
      ),
    );
    return rows[0];
  });

  // التراجع: حذف السجل (ويعيد المخزون تلقائياً للأدوية).
  app.delete('/logs/:kind', auth, async (req, reply) => {
    const cfg = LOGS[req.params.kind];
    if (!cfg) throw httpError(404, 'unknown_kind');
    for (const k of cfg.key) {
      if (typeof req.query[k] !== 'string') throw httpError(400, `missing:${k}`);
    }
    const where = cfg.key.map((k, i) => `${k} = $${i + 1}`).join(' AND ');
    const { rowCount } = await withUser(apiPool, req.userId, (c) =>
      c.query(`DELETE FROM app.${cfg.table} WHERE ${where}`, cfg.key.map((k) => req.query[k])),
    );
    return reply.code(rowCount ? 204 : 404).send();
  });
}
