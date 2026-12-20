import { loadDotEnvIfPresent } from './envLoader.mjs';
loadDotEnvIfPresent();
import { connectionTarget, inspectConnection, managed, safeConnectionError } from './db/connectionGuard.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDatabaseDriver } from './db/createOrderStore.mjs';
import { Argon4PizzeriaEngine } from './domain/argon4Engine.mjs';
import { createArgon4HttpServer, validateProductionConfig } from './index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isProd = process.env.NODE_ENV === 'production';

const prodConfigCheck = validateProductionConfig(process.env);
for (const warn of prodConfigCheck.warnings) {
  console.warn(`[ARGON 4 CONFIG WARN] ${warn}`);
}
if (isProd && !prodConfigCheck.ok) {
  console.error(
    `[ARGON 4 SECURITY FATAL] Inicialização abortada (Fail-Closed) em NODE_ENV=production: ${prodConfigCheck.errors.join(', ')}`
  );
  process.exit(1);
}

let driver;
try {
  driver = resolveDatabaseDriver();
} catch (err) {
  console.error(`[ARGON 4 DB FATAL] ${err.message}`);
  process.exit(1);
}

const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NETLIFY);
if (driver === "sqlite" && isServerless) {
  console.error("[ARGON 4 DB FATAL] SQLite em disco local é incompatível com execução serverless efêmera. Utilize DATABASE_DRIVER=postgres com servidor Node.js persistente ou Supabase.");
  process.exit(1);
}
if (driver === "sqlite" && isProd && String(process.env.ALLOW_SQLITE_IN_PRODUCTION || "false").toLowerCase() !== "true") {
  console.error("[ARGON 4 DB FATAL] Em NODE_ENV=production, utilize DATABASE_DRIVER=postgres (Supabase) ou defina explicitamente ALLOW_SQLITE_IN_PRODUCTION=true em servidor com disco persistente.");
  process.exit(1);
}

const defaultDbPath = process.env.ARGON4_SQLITE_PATH || path.resolve(__dirname, '../../data/argon4-orders.sqlite');
const port = Number(process.env.PORT || 3000);

let engine;
try {
  const target = connectionTarget();
  if (managed(target) && !isProd) throw Error('ARGON_DB_PRODUCTION_REQUIRED');
  engine = new Argon4PizzeriaEngine(undefined, {
    databaseDriver: driver,
    allowAutomaticSeed: !managed(target),
    dbPath: driver === 'sqlite' ? defaultDbPath : undefined,
    skipInitialSync: driver === 'postgres'
  });
  if (managed(target)) {
    const result = await inspectConnection(await engine.dbStore._ensurePool(), target);
    if (result.catalog !== 'visible') throw Error('ARGON_DB_CATALOG_REQUIRED');
  }
  await engine.init();
} catch (err) {
  console.error(`[ARGON 4 DB FATAL] Falha ao inicializar persistência (${driver}) — sem fallback silencioso:`, driver === 'postgres' ? safeConnectionError(err) : err.message);
  process.exit(1);
}

const server = createArgon4HttpServer(engine);
await server._ensureBootstrapAdmins();

server.listen(port, process.env.ARGON4_BIND_HOST || '0.0.0.0', () => {
  console.log(`[ARGON 4] Servidor de Cardápio Digital e API rodando em http://localhost:${port}`);
  console.log(`[ARGON 4] Driver de persistência ativo: ${driver}${driver === 'sqlite' ? ` (${defaultDbPath})` : ' (PostgreSQL/Supabase Pool)'}`);
});

async function shutdown(signal) {
  console.log(`[ARGON 4] Recebido ${signal}; encerrando worker de notificações, servidor e pool de conexões graciosamente...`);
  await server._notificationService?.stopWorker?.();
  await new Promise((resolve) => server.close(resolve));
  await engine.close();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
