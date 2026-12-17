import { readFileSync } from 'node:fs';
import pg from 'pg';

// نعيد التواريخ نصوصاً كما هي (بدقة الميكروثانية) حتى لا تضيع صفوف في المزامنة.
pg.types.setTypeParser(1184, (v) => v); // timestamptz
pg.types.setTypeParser(1114, (v) => v); // timestamp
pg.types.setTypeParser(1082, (v) => v); // date
pg.types.setTypeParser(20, (v) => Number(v)); // bigint
pg.types.setTypeParser(1700, (v) => Number(v)); // numeric


export function makePool(url, { ssl = false, caPath, ca, max = 10 } = {}) {
  const u = new URL(url);
  u.searchParams.delete('sslmode');

  const certificate = ca || (caPath ? readFileSync(caPath, 'utf8') : undefined);

  return new pg.Pool({
    connectionString: u.toString(),
    max,
    ssl: ssl
      ? {
          rejectUnauthorized: true,
          ...(certificate ? { ca: certificate } : {}),
        }
      : undefined,
  });
}


/** معاملة بهوية المستخدم، فتعمل سياسات الصفوف عليه. */
export async function withUser(pool, userId, fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    const result = await fn(c);
    await c.query('COMMIT');
    return result;
  } catch (e) {
    try {
      await c.query('ROLLBACK');
    } catch {
      /* الاتصال فُقد */
    }
    throw e;
  } finally {
    c.release();
  }
}
