import { withUser } from '../db.js';
import { httpError } from '../errors.js';
import { PULLABLE, SYNC } from '../tables.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// تعود من السحب، فنتجاهلها عند إعادة دفع الصف بدل رفضه.
const SERVER_OWNED = new Set(['user_id', 'created_at', 'updated_at']);
const EPOCH = '1970-01-01 00:00:00+00';
const NIL = '00000000-0000-0000-0000-000000000000';

export default async function syncRoutes(app, { apiPool }) {
  const auth = { preHandler: app.authenticate };

  // سحب التغييرات: ?after=<updated_at>|<id> ، بترتيب ثابت وصفحات.
  app.get(
    '/sync/:table',
    {
      ...auth,
      schema: {
        querystring: {
          type: 'object',
          properties: {
            after: { type: 'string', maxLength: 80 },
            limit: { type: 'integer', minimum: 1, maximum: 1000, default: 500 },
          },
        },
      },
    },
    async (req) => {
      const { table } = req.params;
      if (!PULLABLE.has(table)) throw httpError(404, 'unknown_table');
      const [ts, id] = (req.query.after ?? '').split('|');
      if (id && !UUID.test(id)) throw httpError(400, 'bad_cursor');

      const rows = await withUser(apiPool, req.userId, async (c) => {
        const r = await c.query(
          `SELECT * FROM app.${table}
            WHERE user_id = $4 AND (updated_at, id) > ($1::timestamptz, $2::uuid)
            ORDER BY updated_at, id LIMIT $3`,
          [ts || EPOCH, id || NIL, req.query.limit, req.userId],
        );
        return r.rows;
      });
      const last = rows.at(-1);
      return {
        rows,
        next: last ? `${last.updated_at}|${last.id}` : (req.query.after ?? null),
        more: rows.length === req.query.limit,
      };
    },
  );

  // دفع صفوف (إنشاء أو تعديل أو حذف ناعم بوضع deleted_at). الحاكم هو الخادم دائماً.
  app.post(
    '/sync/:table',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          required: ['rows'],
          properties: {
            rows: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'object' } },
          },
        },
      },
    },
    async (req) => {
      const cfg = SYNC[req.params.table];
      if (!cfg) throw httpError(404, 'unknown_table');
      const table = req.params.table;

      const statements = req.body.rows.map((row) => {
        if (!UUID.test(row.id ?? '')) throw httpError(400, 'invalid_id');
        const cols = [];
        for (const key of Object.keys(row)) {
          if (key === 'id' || SERVER_OWNED.has(key)) continue;
          if (!cfg.cols.includes(key)) throw httpError(400, `unknown_column:${key}`);
          cols.push(key);
        }
        const updatable = cols.filter((k) => !cfg.insertOnly?.includes(k));
        const names = ['id', 'user_id', ...cols];
        const sets = (updatable.length ? updatable : ['user_id']).map((k) => `${k} = EXCLUDED.${k}`);
        return {
          text: `INSERT INTO app.${table} (${names.join(', ')})
                 VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})
                 ON CONFLICT (id) DO UPDATE SET ${sets.join(', ')}
                 RETURNING id, updated_at`,
          values: [row.id, req.userId, ...cols.map((k) => row[k])],
        };
      });

      // كل الدفعة أو لا شيء.
      const rows = await withUser(apiPool, req.userId, async (c) => {
        const out = [];
        for (const s of statements) out.push((await c.query(s)).rows[0]);
        return out;
      });
      return { rows };
    },
  );

  app.put(
    '/medications/:id/stock',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          required: ['stock_units'],
          properties: { stock_units: { type: ['number', 'null'], minimum: 0, maximum: 1000000 } },
        },
      },
    },
    async (req) => {
      if (!UUID.test(req.params.id)) throw httpError(400, 'invalid_id');
      const { rows } = await withUser(apiPool, req.userId, (c) =>
        c.query(
          `UPDATE app.medications SET stock_units = $1
            WHERE id = $2 AND user_id = $3 RETURNING id, stock_units, updated_at`,
          [req.body.stock_units, req.params.id, req.userId],
        ),
      );
      if (!rows[0]) throw httpError(404, 'not_found');
      return rows[0];
    },
  );
}
