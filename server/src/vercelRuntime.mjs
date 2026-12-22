import { attachDatabasePool } from '@vercel/functions';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { finished } from 'node:stream/promises';
import { Argon4PizzeriaEngine } from './domain/argon4Engine.mjs';
import { createArgon4HttpServer, validateProductionConfig } from './index.mjs';
import { connectionTarget, inspectConnection, safeConnectionError } from './db/connectionGuard.mjs';

export function checkDeployment(env) {
  const config = validateProductionConfig(env);
  if (!config.isProduction || !config.ok) {
    // Os erros de configuração podem conter detalhes do proxy. Registrar apenas os nomes.
    const missing = config.errors.map(code => code.split(':')[0]).filter(s => /^[A-Z_]+$/.test(s));
    console.error('ARGON_CONFIG', missing.join(','));
    throw Error('ARGON_DB_DEPLOYMENT_CONFIG');
  }
  if (String(env.WHATSAPP_CLOUD_ENABLED || 'false').toLowerCase() !== 'false') {
    throw Error('ARGON_DB_WHATSAPP_DISABLED_REQUIRED');
  }
  const target = connectionTarget(env);
  if (target !== 'session' ||
      createHash('sha256').update(env.CARDAPIO_PROJECT_REF).digest('hex') !==
      'c0b03b224d50522a71d2772eac6cdfb2c43fdce287a4356af9fdda19f2e01bef') {
    throw Error('ARGON_DB_WRONG_TARGET');
  }
  return target;
}

// Repetir somente a sonda de leitura, nunca a inicialização de contas ou o envio do pedido.
export async function inspectSession(pool, target) {
  for (let attempt=0; ; attempt++) {
    try {
      return await inspectConnection(pool, target);
    } catch (error) {
      const busy = error?.code === '53300' || /EMAXCONNSESSION|ECHECKOUTFAILED/.test(error?.message || '');
      if (!busy || attempt >= 3) throw error;
      await delay(500 * (2 ** attempt) + Math.floor(Math.random() * 250));
    }
  }
}

export async function initializeFunction() {
  const target = checkDeployment(process.env);
  const engine = new Argon4PizzeriaEngine(undefined, {
    databaseDriver:'postgres', skipInitialSync:true, allowAutomaticSeed:false
  });
  try {
    const pool = await engine.dbStore._ensurePool();
    attachDatabasePool(pool);
    const result = await inspectSession(pool, target);
    if (result.catalog !== 'visible') throw Error('ARGON_DB_CATALOG_REQUIRED');
    await engine.init();
    const server = createArgon4HttpServer(engine, {bootstrapCreateOnly:true});
    await server._ensureBootstrapAdmins();
    const service = server._notificationService;
    if (service.autoStartPushWorker) service.startWorker();
    console.info('ARGON_SESSION_TLS_OK');
    return server;
  } catch (error) {
    await engine.close();
    throw error;
  }
}

// Uma promessa por instância permite concorrência sem abrir um pool por requisição.
// Após falha, a próxima chamada pode tentar outra conexão. Nunca repetir uma gravação.
export function createFunctionHandler(initialize = initializeFunction) {
  let pending;
  let retryAfter = 0;
  return async function handler(req, res) {
    try {
      if (!pending && Date.now() < retryAfter) throw Error('ARGON_DB_UNAVAILABLE');
      if (!pending) {
        pending = initialize().catch(error => {
          pending = undefined;
          retryAfter = Date.now() + 3000;
          console.error('ARGON_BOOT', safeConnectionError(error));
          throw error;
        });
      }
      const server = await pending;
      if (res.destroyed) return;
      const stream = req.url?.split('?')[0] === '/api/admin/orders/stream';
      // Encerramento normal antes do limite da Function. EventSource reconecta.
      const timer = stream ? setTimeout(() => res.end(), 260000) : null;
      try {
        const [listener] = server.listeners('request');
        await listener.call(server, req, res);
        if (!res.writableFinished && !res.destroyed) await finished(res, {cleanup:true});
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.end();
      res.writeHead(503, {'Content-Type':'application/json; charset=utf-8',
        'Cache-Control':'no-store','Retry-After':'3'});
      res.end(JSON.stringify({ok:false,status:'unavailable'}));
    }
  };
}
