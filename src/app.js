import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { jwtVerify } from 'jose';
import { errorHandler, httpError } from './errors.js';
import authRoutes from './routes/auth.js';
import meRoutes from './routes/me.js';
import syncRoutes from './routes/sync.js';
import logRoutes from './routes/logs.js';
import assistantRoutes from './routes/assistant.js';
import subscriptionRoutes from './routes/subscription.js';
import fileRoutes from './routes/files.js';
import familyRoutes from './routes/family.js';
import notificationRoutes from './routes/notifications.js';
import schoolRoutes from './routes/school.js';
import { makeStorage } from './storage.js';

// ما يسمح به لحساب الطفل (بقية الواجهة محجوبة).
const CHILD_ALLOWED = [
  ['*', '/school'],
  ['*', '/notifications'],
  ['*', '/devices'],
  ['GET', '/me'],
  ['POST', '/auth/logout'],
];
const childAllowed = (method, url = '') =>
  CHILD_ALLOWED.some(([m, p]) => (m === '*' || m === method) && (url === p || url.startsWith(`${p}/`)));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function buildApp({ config, apiPool, authPool, sms, llm, storage = makeStorage(config.r2) }) {
  const app = Fastify({
    logger: config.logger,
    trustProxy: config.trustProxy,
    bodyLimit: 1_000_000,
    // الافتراضي يحذف الحقول الزائدة بصمت؛ نريد رفضها.
    ajv: { customOptions: { removeAdditional: false } },
  });
  const key = new TextEncoder().encode(config.jwtSecret);
  const deps = { config, apiPool, authPool, sms, key, storage };

  await app.register(rateLimit, { max: config.rateLimitMax, timeWindow: '1 minute' });
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: 'not_found' }));

  app.decorateRequest('userId', null);
  app.decorateRequest('sessionId', null);
  app.decorateRequest('isChild', false);
  app.decorate('authenticate', async (req) => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw httpError(401, 'unauthorized');
    try {
      const { payload } = await jwtVerify(header.slice(7), key, {
        issuer: 'zakkirni',
        algorithms: ['HS256'],
      });
      if (!UUID.test(payload.sub ?? '')) throw new Error('bad subject');
      req.userId = payload.sub;
      req.sessionId = payload.sid ?? null;
      req.isChild = payload.ch === true;
    } catch {
      throw httpError(401, 'unauthorized');
    }
    // حساب الطفل يصل إلى مدرسته وإشعاراته فقط.
    if (req.isChild && !childAllowed(req.method, req.routeOptions.url)) throw httpError(403, 'child_account');
  });

  app.get('/health', async () => {
    await apiPool.query('SELECT 1');
    return { ok: true };
  });

  await app.register(authRoutes, deps);
  await app.register(meRoutes, deps);
  await app.register(syncRoutes, deps);
  await app.register(logRoutes, deps);
  await app.register(assistantRoutes, { ...deps, llm });
  await app.register(subscriptionRoutes, deps);
  await app.register(fileRoutes, deps);
  await app.register(familyRoutes, deps);
  await app.register(notificationRoutes, deps);
  await app.register(schoolRoutes, deps);
  return app;
}
