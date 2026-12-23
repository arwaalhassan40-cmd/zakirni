const MAX_ATTEMPTS = 3;
const CLAIM_TTL = '2 minutes';

/**
 * يرسل الإشعارات المستحقة مرة واحدة. pool بدور zakkirni_push.
 * الصف يُحجز (claimed_at) فلا يرسله نسختان من الخادم معاً، ويُعاد محاولته إن فشل مؤقتاً.
 */
export async function deliverDue({ pool, sender, limit = 50, log = () => {} }) {
  const { rows: items } = await pool.query(
    `WITH due AS (
       SELECT id FROM app.notifications
        WHERE sent_at IS NULL AND scheduled_for <= now() AND attempts < $2
          AND (claimed_at IS NULL OR claimed_at < now() - interval '${CLAIM_TTL}')
        ORDER BY scheduled_for LIMIT $1 FOR UPDATE SKIP LOCKED)
     UPDATE app.notifications n SET claimed_at = now(), attempts = attempts + 1
       FROM due WHERE n.id = due.id
     RETURNING n.id, n.user_id, n.kind, n.title, n.body, n.data`,
    [limit, MAX_ATTEMPTS],
  );
  const stats = { claimed: items.length, sent: 0, noDevice: 0, failed: 0, deadTokens: 0 };
  if (!items.length) return stats;

  const { rows: devices } = await pool.query(
    `SELECT user_id, push_token FROM app.devices WHERE user_id = ANY($1) AND push_token IS NOT NULL`,
    [[...new Set(items.map((i) => i.user_id))]],
  );
  const byUser = new Map();
  for (const d of devices) byUser.set(d.user_id, [...(byUser.get(d.user_id) ?? []), d.push_token]);

  for (const n of items) {
    const tokens = byUser.get(n.user_id) ?? [];
    let delivered = 0;
    let transient = 0;
    for (const token of tokens) {
      try {
        const r = await sender.send(token, {
          title: n.title,
          body: n.body,
          data: { ...n.data, kind: n.kind, notification_id: n.id },
        });
        if (r === 'ok') delivered++;
        else {
          await pool.query('UPDATE app.devices SET push_token = NULL WHERE push_token = $1', [token]);
          stats.deadTokens++;
        }
      } catch (e) {
        transient++;
        log(`push failed for ${n.id}: ${e.message}`);
      }
    }
    // نغلق الصف إن وصل لجهاز، أو لم يبقَ له جهاز، ولم يبقَ فشل مؤقت.
    if (delivered > 0 || transient === 0) {
      await pool.query('UPDATE app.notifications SET sent_at = now() WHERE id = $1', [n.id]);
      if (delivered > 0) stats.sent++;
      else stats.noDevice++;
    } else {
      stats.failed++;
    }
  }
  return stats;
}

export function startPushWorker({ pool, sender, intervalMs = 15_000, log = () => {} }) {
  let running = false;
  let lastExpiry = 0;
  let lastSchool = 0;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (Date.now() - lastExpiry > 3_600_000) {
        lastExpiry = Date.now();
        await pool.query('SELECT app.queue_expiry_notices()');
      }
      if (Date.now() - lastSchool > 3_600_000) {
        lastSchool = Date.now();
        await pool.query('SELECT app.queue_school_notices()');
      }
      await deliverDue({ pool, sender, log });
    } catch (e) {
      log(`push worker error: ${e.message}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return { stop: () => clearInterval(timer) };
}
