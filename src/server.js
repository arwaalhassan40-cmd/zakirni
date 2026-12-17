import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { makePool } from './db.js';
import { makeSms } from './sms.js';

const config = loadConfig();
const apiPool = makePool(config.apiDbUrl, {
  ssl: config.dbSsl,
  caPath: config.dbCaPath,
  ca: config.dbCa,
});

const authPool = makePool(config.authDbUrl, {
  ssl: config.dbSsl,
  caPath: config.dbCaPath,
  ca: config.dbCa,
  max: 5,
});
const app = await buildApp({ config, apiPool, authPool, sms: makeSms(config) });

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await app.close();
    await Promise.all([apiPool.end(), authPool.end()]);
    process.exit(0);
  });
}
await app.listen({ port: config.port, host: '0.0.0.0' });
