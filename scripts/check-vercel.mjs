import { checkDeployment } from '../server/src/vercelRuntime.mjs';
import { PostgresOrderStore } from '../server/src/db/postgresOrderStore.mjs';
import { inspectConnection, safeConnectionError } from '../server/src/db/connectionGuard.mjs';

// Ambientes de prévia não recebem as credenciais de produção.
if (process.env.VERCEL_ENV !== 'preview') {
  let store;
  try {
    const target = checkDeployment({...process.env, NODE_ENV:process.env.NODE_ENV ?? 'production'});
    store = new PostgresOrderStore({max:1});
    const result = await inspectConnection(await store._ensurePool(), target);
    if (!result.tls || result.catalog !== 'visible') throw Error('ARGON_DB_CATALOG_REQUIRED');
    console.log('ARGON_SESSION_TLS_OK',result.tables,result.rls);
  } catch (error) {
    console.error('ARGON_RELEASE_BLOCKED',safeConnectionError(error));
    process.exitCode = 1;
  } finally {
    if (store) await store.close();
  }
}
