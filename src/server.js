import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { makePool } from './db.js';
import { makeSms } from './sms.js';
import { makeFcm, parseServiceAccount } from './push.js';
import { startPushWorker } from './pushWorker.js';

const config = loadConfig();
const dbOptions = { ssl: config.dbSsl, caPath: config.dbCaPath, ca: config.dbCa };
const apiPool = makePool(config.apiDbUrl, dbOptions);
const authPool = makePool(config.authDbUrl, { ...dbOptions, max: 5 });
const app = await buildApp({ config, apiPool, authPool, sms: makeSms(config) });

let pushPool = null;
let worker = null;
if (config.pushDbUrl && config.fcmServiceAccount) {
  pushPool = makePool(config.pushDbUrl, { ...dbOptions, max: 3 });
  worker = startPushWorker({
    pool: pushPool,
    sender: makeFcm(parseServiceAccount(config.fcmServiceAccount)),
    log: (m) => app.log.warn(m),
  });
  app.log.info('push worker started');
} else {
  app.log.warn('push disabled: PUSH_DATABASE_URL / FCM_SERVICE_ACCOUNT not set');
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    worker?.stop();
    await app.close();
    await Promise.all([apiPool.end(), authPool.end(), pushPool?.end()]);
    process.exit(0);
  });
}
await app.listen({ port: config.port, host: '0.0.0.0' });
