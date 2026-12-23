import { httpError } from '../errors.js';
import { groqLlm, interpret, isNowString } from '../assistant.js';
import { withUser } from '../db.js';
import { assistantUsedToday, currentPlan, recordAssistantUse } from '../plans.js';

/** حد استعمال لكل مستخدم بالساعة (ذاكرة الخادم؛ يكفي لنسخة واحدة). */
function limiter(max) {
  const hits = new Map();
  return (id, nowMs = Date.now()) => {
    const recent = (hits.get(id) ?? []).filter((t) => nowMs - t < 3_600_000);
    if (recent.length >= max) return false;
    recent.push(nowMs);
    hits.set(id, recent);
    return true;
  };
}

export default async function assistantRoutes(app, { config, llm, apiPool }) {
  const call = llm ?? (config.groqApiKey
    ? groqLlm({ apiKey: config.groqApiKey, model: config.groqModel })
    : null);
  const allow = limiter(config.assistantHourlyLimit);

  app.post(
    '/assistant/parse',
    {
      preHandler: app.authenticate,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['text', 'now'],
          properties: {
            text: { type: 'string', minLength: 2, maxLength: 300 },
            // وقت المستخدم المحلي: YYYY-MM-DDTHH:mm
            now: { type: 'string', maxLength: 16 },
          },
        },
      },
    },
    async (req) => {
      if (!call) throw httpError(503, 'assistant_unavailable');
      if (!isNowString(req.body.now)) throw httpError(400, 'invalid_now');
      if (!allow(req.userId)) throw httpError(429, 'assistant_limit');
      // الحد اليومي حسب الباقة (يُحسب من القاعدة فيصمد عند إعادة التشغيل).
      if (apiPool) {
        await withUser(apiPool, req.userId, async (c) => {
          const [plan, used] = await Promise.all([currentPlan(c), assistantUsedToday(c)]);
          if (used >= (plan.limits.assistant_per_day ?? 0)) throw httpError(402, 'assistant_daily_limit');
          await recordAssistantUse(c, req.userId);
        });
      }
      try {
        // نص المستخدم لا يُسجَّل.
        return await interpret({ text: req.body.text.trim(), now: req.body.now, llm: call });
      } catch (err) {
        req.log.warn({ err: err.message }, 'assistant failed');
        throw httpError(502, 'assistant_failed');
      }
    },
  );
}
