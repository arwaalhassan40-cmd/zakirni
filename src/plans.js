/** باقة المستخدم الحالية وحدودها. تُستدعى داخل withUser. */
export async function currentPlan(c) {
  const { rows } = await c.query('SELECT * FROM app.my_plan()');
  const p = rows[0];
  return { code: p.code, kind: p.kind, name: p.name_ar, limits: p.limits, ends_at: p.ends_at };
}

export async function fileUsage(c) {
  const { rows } = await c.query('SELECT count(*)::int AS n, coalesce(sum(size_bytes), 0)::bigint AS bytes FROM app.files');
  return { count: rows[0].n, bytes: Number(rows[0].bytes) };
}

/** عدد طلبات المساعد منذ بداية اليوم بتوقيت دمشق. */
export async function assistantUsedToday(c) {
  const { rows } = await c.query(
    `SELECT count(*)::int AS n FROM app.assistant_commands
      WHERE created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Damascus') AT TIME ZONE 'Asia/Damascus')`,
  );
  return rows[0].n;
}

export async function recordAssistantUse(c, userId) {
  // النص لا يُخزَّن: عمود input_text إلزامي فنضع فراغاً.
  await c.query(
    `INSERT INTO app.assistant_commands (user_id, source, input_text, provider) VALUES ($1, 'text', '', 'groq')`,
    [userId],
  );
}
