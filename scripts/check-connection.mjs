import { loadDotEnvIfPresent } from '../server/src/envLoader.mjs';
import { PostgresOrderStore } from '../server/src/db/postgresOrderStore.mjs';
import { connectionTarget, managed, inspectConnection, safeConnectionError } from '../server/src/db/connectionGuard.mjs';

loadDotEnvIfPresent();
let store;
try {
  const target = connectionTarget();
  const localTest = target === 'local' && ['test','staging'].includes(process.env.NODE_ENV);
  if (process.env.DATABASE_DRIVER !== 'postgres' || !(localTest || managed(target))) {
    throw Error('ARGON_DB_WRONG_TARGET');
  }
  store = new PostgresOrderStore({max:1});
  const result = await inspectConnection(await store._ensurePool(), target);
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(safeConnectionError(error));
  process.exitCode = 1;
} finally {
  if (store) await store.close();
}
