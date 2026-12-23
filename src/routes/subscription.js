import { withUser } from '../db.js';
import { httpError } from '../errors.js';
import { currentPlan, assistantUsedToday, fileUsage } from '../plans.js';
import { hashCode, normalizeCode } from '../codes.js';

const REDEEM_ERRORS = {
  code_invalid: [404, 'invalid_code'],
  code_used: [409, 'code_used'],
  code_expired: [410, 'code_expired'],
};

/** محاولات فاشلة لكل مستخدم: 8 خلال ساعة، فلا يمكن تخمين الأكواد. */
function failureLimiter(max) {
  const fails = new Map();
  return {
    blocked(id, now = Date.now()) {
      return (fails.get(id) ?? []).filter((t) => now - t < 3_600_000).length >= max;
    },
    fail(id, now = Date.now()) {
      fails.set(id, [...(fails.get(id) ?? []).filter((t) => now - t < 3_600_000), now]);
    },
  };
}

export default async function subscriptionRoutes(app, { apiPool, config }) {
  const auth = { preHandler: app.authenticate };
  const limiter = failureLimiter(8);

  app.get('/subscription', auth, async (req) =>
    withUser(apiPool, req.userId, async (c) => {
      const plan = await currentPlan(c);
      const [assistant, files] = await Promise.all([assistantUsedToday(c), fileUsage(c)]);
      return {
        plan: plan.code,
        kind: plan.kind,
        name: plan.name,
        ends_at: plan.ends_at,
        limits: plan.limits,
        usage: { assistant_today: assistant, files: files.count, files_bytes: files.bytes },
      };
    }),
  );

  app.post(
    '/subscription/redeem',
    {
      ...auth,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['code'],
          properties: { code: { type: 'string', minLength: 4, maxLength: 40 } },
        },
      },
    },
    async (req) => {
      if (limiter.blocked(req.userId)) throw httpError(429, 'too_many_attempts');
      const code = normalizeCode(req.body.code);
      if (!code) {
        limiter.fail(req.userId);
        throw httpError(404, 'invalid_code');
      }
      try {
        return await withUser(apiPool, req.userId, async (c) => {
          const { rows } = await c.query('SELECT * FROM app.redeem_activation_code($1)', [
            hashCode(code, config.codeSecret),
          ]);
          return { plan: rows[0].plan_code, name: rows[0].plan_name, ends_at: rows[0].ends_at };
        });
      } catch (e) {
        const mapped = e.code === 'P0001' ? REDEEM_ERRORS[e.message] : null;
        if (!mapped) throw e;
        limiter.fail(req.userId);
        throw httpError(...mapped);
      }
    },
  );
}
