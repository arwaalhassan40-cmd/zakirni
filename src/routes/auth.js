import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { SignJWT } from 'jose';
import { httpError } from '../errors.js';
import { normalizePhone } from '../phone.js';
import { hashPairing, normalizePairing } from './school.js';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const newRefreshToken = () => randomBytes(48).toString('base64url');

export default async function authRoutes(app, { config, authPool, sms, key }) {
  const hashCode = (phone, code) =>
    createHmac('sha256', config.otpSecret).update(`${phone}:${code}`).digest('hex');

  const accessToken = (userId, sessionId, child = false) =>
    new SignJWT(child ? { sid: sessionId, ch: true } : { sid: sessionId })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuer('zakkirni')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(key);

  const phoneBody = {
    type: 'object',
    required: ['phone'],
    properties: { phone: { type: 'string', maxLength: 30 } },
  };

  app.post(
    '/auth/otp/request',
    {
      schema: { body: phoneBody },
      config: { rateLimit: { max: config.otpIpLimit, timeWindow: '1 minute' } },
    },
    async (req, reply) => {
      const phone = normalizePhone(req.body.phone);
      if (!phone) throw httpError(422, 'invalid_phone');

      const recent = await authPool.query(
        `SELECT count(*)::int AS n FROM app.otp_codes
          WHERE destination = $1 AND created_at > now() - interval '10 minutes'`,
        [phone],
      );
      if (recent.rows[0].n >= 3) throw httpError(429, 'too_many_requests');

      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const { rows } = await authPool.query(
        `INSERT INTO app.otp_codes (destination, code_hash, expires_at)
         VALUES ($1, $2, now() + interval '5 minutes') RETURNING id`,
        [phone, hashCode(phone, code)],
      );
      try {
        await sms.send(phone, `رمز التحقق لتطبيق ذكّرني: ${code}`);
      } catch (e) {
        req.log.error(e, 'sms failed');
        await authPool.query('DELETE FROM app.otp_codes WHERE id = $1', [rows[0].id]);
        throw httpError(502, 'sms_failed');
      }
      return reply.code(204).send();
    },
  );

  app.post(
    '/auth/otp/verify',
    {
      schema: {
        body: {
          type: 'object',
          required: ['phone', 'code'],
          properties: {
            phone: { type: 'string', maxLength: 30 },
            code: { type: 'string', pattern: '^[0-9]{6}$' },
          },
        },
      },
      config: { rateLimit: { max: config.otpIpLimit * 3, timeWindow: '1 minute' } },
    },
    async (req) => {
      const phone = normalizePhone(req.body.phone);
      if (!phone) throw httpError(422, 'invalid_phone');

      // المحاولة تحسب حتى لو كان الرمز خاطئاً (ملتزمة خارج أي معاملة).
      const attempt = await authPool.query(
        `UPDATE app.otp_codes SET attempts = attempts + 1
          WHERE id = (SELECT id FROM app.otp_codes
                       WHERE destination = $1 AND used_at IS NULL
                         AND expires_at > now() AND attempts < 5
                       ORDER BY created_at DESC LIMIT 1 FOR UPDATE)
        RETURNING id, code_hash`,
        [phone],
      );
      const row = attempt.rows[0];
      const expected = Buffer.from(row?.code_hash ?? '0'.repeat(64), 'hex');
      const given = Buffer.from(hashCode(phone, req.body.code), 'hex');
      if (!row || !timingSafeEqual(expected, given)) throw httpError(401, 'invalid_code');

      const used = await authPool.query(
        'UPDATE app.otp_codes SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id',
        [row.id],
      );
      if (used.rowCount === 0) throw httpError(401, 'invalid_code');

      const refresh = newRefreshToken();
      const c = await authPool.connect();
      let userId;
      let sessionId;
      let isNew;
      try {
        await c.query('BEGIN');
        const user = await c.query(
          `INSERT INTO app.users (display_name, phone) VALUES ('مستخدم', $1)
           ON CONFLICT (phone) DO UPDATE SET phone = EXCLUDED.phone
           RETURNING id, (xmax = 0) AS created`,
          [phone],
        );
        userId = user.rows[0].id;
        isNew = user.rows[0].created;
        await c.query(
          `INSERT INTO app.auth_identities (user_id, provider, subject)
           VALUES ($1, 'phone', $2) ON CONFLICT (provider, subject) DO NOTHING`,
          [userId, phone],
        );
        const session = await c.query(
          `INSERT INTO app.sessions (user_id, refresh_hash, expires_at)
           VALUES ($1, $2, now() + interval '90 days') RETURNING id`,
          [userId, sha256(refresh)],
        );
        sessionId = session.rows[0].id;
        await c.query('UPDATE app.users SET last_active_at = now() WHERE id = $1', [userId]);
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        c.release();
      }
      return {
        access_token: await accessToken(userId, sessionId),
        refresh_token: refresh,
        expires_in: 900,
        user_id: userId,
        is_new_user: isNew,
      };
    },
  );

  app.post(
    '/auth/refresh',
    {
      schema: {
        body: {
          type: 'object',
          required: ['refresh_token'],
          properties: { refresh_token: { type: 'string', minLength: 20, maxLength: 200 } },
        },
      },
    },
    async (req) => {
      const next = newRefreshToken();
      // الرمز القديم يبطل فور التبديل.
      const { rows } = await authPool.query(
        `UPDATE app.sessions
            SET refresh_hash = $1, expires_at = now() + interval '90 days'
          WHERE refresh_hash = $2 AND revoked_at IS NULL AND expires_at > now()
        RETURNING id, user_id, (SELECT is_child FROM app.users u WHERE u.id = user_id) AS child`,
        [sha256(next), sha256(req.body.refresh_token)],
      );
      if (!rows[0]) throw httpError(401, 'invalid_refresh_token');
      return {
        access_token: await accessToken(rows[0].user_id, rows[0].id, rows[0].child === true),
        refresh_token: next,
        expires_in: 900,
      };
    },
  );

  // جهاز الطفل: كود الربط من ولي الأمر يعطيه جلسة حساب طفل (دون هاتف).
  app.post(
    '/auth/child/pair',
    {
      schema: {
        body: {
          type: 'object',
          required: ['code'],
          additionalProperties: false,
          properties: { code: { type: 'string', minLength: 6, maxLength: 20 } },
        },
      },
      config: { rateLimit: { max: config.otpIpLimit, timeWindow: '1 minute' } },
    },
    async (req) => {
      const code = normalizePairing(req.body.code);
      if (!code) throw httpError(422, 'pairing_invalid');
      const refresh = newRefreshToken();
      const c = await authPool.connect();
      let userId;
      let sessionId;
      try {
        await c.query('BEGIN');
        try {
          userId = (await c.query('SELECT app.redeem_child_pairing($1) AS id', [hashPairing(code, config.codeSecret)])).rows[0].id;
        } catch (e) {
          if (e.code === 'P0001' && e.message === 'pairing_invalid') throw httpError(404, 'pairing_invalid');
          throw e;
        }
        const s = await c.query(
          `INSERT INTO app.sessions (user_id, refresh_hash, expires_at)
           VALUES ($1, $2, now() + interval '90 days') RETURNING id`,
          [userId, sha256(refresh)],
        );
        sessionId = s.rows[0].id;
        await c.query('UPDATE app.users SET last_active_at = now() WHERE id = $1', [userId]);
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        c.release();
      }
      return {
        access_token: await accessToken(userId, sessionId, true),
        refresh_token: refresh,
        expires_in: 900,
        user_id: userId,
        is_child: true,
      };
    },
  );

  app.post('/auth/logout', { preHandler: app.authenticate }, async (req, reply) => {
    if (req.sessionId) {
      await authPool.query(
        'UPDATE app.sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2',
        [req.sessionId, req.userId],
      );
    }
    return reply.code(204).send();
  });
}
