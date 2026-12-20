import { installSchema } from './migrate-postgres.mjs';
/**
 * ARGON 4 — FLUXO OFICIAL UNIFICADO DE HOMOLOGAÇÃO EM POSTGRESQL / SUPABASE (STAGING)
 * Acionado via: `npm run homolog:pg`
 *
 * Pré-requisitos obrigatórios (fail-closed):
 * - NODE_ENV !== 'production' (recomendado: NODE_ENV=staging)
 * - ARGON4_ALLOW_STAGING_HOMOLOGATION=true (confirmação explícita de banco de staging separado de produção)
 * - DATABASE_DRIVER=postgres
 * - DATABASE_URL apontando para instância PostgreSQL/Supabase de STAGING (nunca produção)
 * - ADMIN_API_TOKEN e SESSION_SECRET com >= 32 caracteres
 *
 * Etapas executadas:
 *  1. Verificação da ordem e integridade de todas as 17 migrations (0001 até 0017).
 *  2. Healthcheck do banco PostgreSQL e aplicação sequencial das 17 migrations.
 *  3. Seed inicial concorrente e idempotente (`pg_advisory_xact_lock`).
 *  4. Carregamento completo do catálogo (`loadAll`) com preservação de `external_id`.
 *  5. Persistência após reinicialização, 2º boot sem duplicação e preservação de alteração admin (com restauração do preço).
 *  6. Rollback completo em falha no meio da transação.
 *  7. Persistência de pedido real, replay idempotente e transição de status.
 *  8. Ondas de concorrência (10, 25, 50, 100 pedidos simultâneos) e integridade referencial (`orphan_items_count === 0`).
 *  9. Validação multi-instância (2 servidores): revogação compartilhada (`revoked_sessions`),
 *     rate limit distribuído (`distributed_rate_limits`) e limpeza em lotes (`pruneDistributedRateLimits`).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnvIfPresent } from '../server/src/envLoader.mjs';

loadDotEnvIfPresent();

if (process.env.NODE_ENV === 'production') {
  console.error('[BLOCKED] Recusado: npm run homolog:pg (scripts/run-postgres-homologation.mjs) NUNCA pode ser executado com NODE_ENV=production.');
  process.exit(2);
}
if (process.env.ARGON4_ALLOW_STAGING_HOMOLOGATION !== 'true') {
  console.error('[BLOCKED] Confirmação obrigatória ausente: defina ARGON4_ALLOW_STAGING_HOMOLOGATION=true para confirmar que o alvo é um ambiente de STAGING separado de produção.');
  process.exit(2);
}
if (process.env.DATABASE_DRIVER !== 'postgres') {
  console.error('[BLOCKED] DATABASE_DRIVER=postgres é obrigatório para executar a homologação PostgreSQL.');
  process.exit(2);
}
if (!process.env.DATABASE_URL) {
  console.error('[BLOCKED] DATABASE_URL é obrigatória e deve apontar para um banco PostgreSQL/Supabase de STAGING.');
  process.exit(2);
}

const admToken = String(process.env.ADMIN_API_TOKEN || '').trim();
const sessSecret = String(process.env.SESSION_SECRET || '').trim();
if (admToken.length < 32 || sessSecret.length < 32) {
  console.error('[BLOCKED] ADMIN_API_TOKEN e SESSION_SECRET com pelo menos 32 caracteres são obrigatórios para a homologação multi-instância em staging.');
  process.exit(2);
}

import { PostgresOrderStore, ARGON4_UUID_V5_NAMESPACE } from '../server/src/db/postgresOrderStore.mjs';
import { Argon4PizzeriaEngine } from '../server/src/domain/argon4Engine.mjs';
import { createArgon4HttpServer, issueAdminSessionToken } from '../server/src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../supabase/migrations');

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  return Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))].toFixed(2));
}

async function main() {
  // Etapa 1: Verificar ordem e integridade das 17 migrations (0001..0017)
  const migrationFiles = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  assert.ok(migrationFiles.length >= 17, `Devem existir ao menos 17 migrations (0001 a 0017); encontradas: ${migrationFiles.length}`);
  for (let idx = 1; idx <= migrationFiles.length; idx += 1) {
    const prefix = `${String(idx).padStart(4, '0')}_`;
    assert.ok(
      migrationFiles[idx - 1]?.startsWith(prefix),
      `Ordem de migration inválida na posição ${idx}: esperado prefixo ${prefix}, encontrado ${migrationFiles[idx - 1]}`
    );
  }
  console.log(`[ETAPA 1 - MIGRATIONS CHECK] ${migrationFiles.length} migrations verificadas (0001..${String(migrationFiles.length).padStart(4, '0')}).`);

  let store = new PostgresOrderStore({ connectionString: process.env.DATABASE_URL });
  const health = await store.healthCheck();
  console.log('[ETAPA 0 - PG HEALTH]', health, 'UUID_V5_NAMESPACE:', ARGON4_UUID_V5_NAMESPACE);

  // Etapa 2: Aplicar todas as migrations (0001–0015+)
  const pool = await store._ensurePool();
  await installSchema(pool);

  // Etapa 3 & 4: Seed inicial concorrente e idempotente via Argon4PizzeriaEngine
  const engine1 = new Argon4PizzeriaEngine(undefined, {
    orderStore: store,
    skipInitialSync: true
  });
  const seedPayload = {
    establishment: engine1.state.establishment,
    settings: engine1.state.settings,
    promotions: engine1.state.promotions,
    categories: engine1.state.categories,
    pizza_sizes: engine1.state.pizza_sizes,
    products: engine1.state.products,
    pizza_flavors: engine1.state.pizza_flavors,
    product_addons: engine1.state.product_addons,
    coupons: engine1.state.coupons,
    now_iso: new Date().toISOString()
  };
  await Promise.all([
    store.seedCatalogIfEmpty(seedPayload),
    store.seedCatalogIfEmpty(seedPayload)
  ]);

  // Etapa 5: Carregamento completo do catálogo com external_id preservado
  const loaded1 = await store.loadAll();
  assert.equal(loaded1.catalog_initialized, true, 'Catálogo deve estar inicializado no PostgreSQL');
  assert.equal(loaded1.establishment.id, 'est-forno-nobre-01', 'external_id do estabelecimento deve ser preservado');
  assert.ok(loaded1.categories.length >= 5, 'Categorias devem carregar integralmente');
  assert.ok(loaded1.products.length >= 6, 'Produtos devem carregar integralmente');
  console.log('[ETAPA 4/5 - SEED & LOAD]', {
    establishment_id: loaded1.establishment.id,
    categories: loaded1.categories.length,
    products: loaded1.products.length,
    flavors: loaded1.pizza_flavors.length,
    addons: loaded1.product_addons.length,
    coupons: loaded1.coupons.length
  });

  // Etapa 6/7/8/9: Alteração administrativa + reinicialização sem sobrescrever + restauração
  const targetProd = loaded1.products.find((p) => p.id === 'prod-pepperoni-burrata') || loaded1.products[0];
  const updatedPrice = targetProd.base_price_cents === 7490 ? 7590 : 7490;
  await store.upsertProduct({ ...targetProd, base_price_cents: updatedPrice });
  await store.close();

  store = new PostgresOrderStore({ connectionString: process.env.DATABASE_URL });
  const secondSeed = await store.seedCatalogIfEmpty({ ...seedPayload, now_iso: new Date().toISOString() });
  assert.equal(secondSeed.seeded, false, 'Segunda inicialização não pode reinserir nem duplicar catálogo');

  const loadedAfterRestart = await store.loadAll();
  const prodAfterRestart = loadedAfterRestart.products.find((p) => p.id === targetProd.id);
  assert.equal(prodAfterRestart.base_price_cents, updatedPrice, 'Alteração administrativa deve persistir após restart e 2º seed');
  await store.upsertProduct(targetProd);

  // Etapa 11: Rollback em caso de falha no meio da transação
  await assert.rejects(() =>
    store.createOrderTransaction({
      establishment_id: 'est-forno-nobre-01',
      idempotency_key: `idem-pg-rollback-${Date.now()}`,
      idempotency_payload_hash: 'h1',
      customer_scope_hash: 's1',
      access_token_hash: 't1',
      access_token_expires_at: new Date(Date.now() + 86400000).toISOString(),
      order_access_token: 'raw',
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      payment_status: 'awaiting_pix', estimated_minutes: 40,
      subtotal_cents: 6890,
      discount_cents: 0,
      delivery_fee_cents: 0,
      total_cents: 6890,
      customer: { full_name: 'Teste Rollback', phone: '12999990001' },
      items: [
        { product_id: targetProd.id, product_name: 'Pizza 1', quantity: 1, unit_price_cents: 6890, unit_final_price_cents: 6890, line_total_cents: 6890 },
        { product_id: targetProd.id, product_name: 'Pizza 2', quantity: 1, unit_price_cents: 6890, unit_final_price_cents: 6890, line_total_cents: 6890 }
      ],
      status_history: [{ previous_status: null, new_status: 'received', changed_by: 'homolog', notes: 'test' }],
      now_iso: new Date().toISOString(),
      simulate_mid_tx_failure: true
    })
  );

  // Etapa 13 & 14: Persistência de pedido real, idempotência e transição de status
  const idemKey = `idem-pg-e2e-${Date.now()}`;
  const orderTxPayload = {
    establishment_id: 'est-forno-nobre-01',
    idempotency_key: idemKey,
    idempotency_payload_hash: 'hash-e2e-1',
    customer_scope_hash: 'scope-e2e-1',
    access_token_hash: crypto.randomBytes(16).toString('hex'),
    access_token_expires_at: new Date(Date.now() + 86400000).toISOString(),
    order_access_token: 'tok-e2e',
    fulfillment_type: 'delivery',
    payment_method: 'pix',
    payment_status: 'awaiting_pix', estimated_minutes: 40,
    subtotal_cents: 6890,
    discount_cents: 0,
    delivery_fee_cents: 800,
    total_cents: 7690,
    customer: { full_name: 'Cliente Homologação', phone: '12997409040' },
    address: { neighborhood: 'Itaguá', street: 'Av. Leovigildo', street_number: '810' },
    items: [{ product_id: targetProd.id, product_name: targetProd.name, quantity: 1, unit_price_cents: 6890, unit_final_price_cents: 6890, line_total_cents: 6890 }],
    status_history: [{ previous_status: null, new_status: 'received', changed_by: 'customer', notes: 'Pedido criado' }],
    now_iso: new Date().toISOString()
  };

  const created = await store.createOrderTransaction(orderTxPayload);
  assert.equal(created.ok, true);
  assert.equal(created.idempotent_replay, false);

  const replay = await store.createOrderTransaction(orderTxPayload);
  assert.equal(replay.idempotent_replay, true);
  assert.equal(replay.order.id, created.order.id, 'Retry idempotente deve retornar o mesmo pedido');

  const statusUpd = await store.updateOrderStatus({
    order_id: created.order.id,
    previous_status: 'received',
    new_status: 'confirmed',
    changed_by: 'admin',
    notes: 'Confirmado na homologação PG',
    now_iso: new Date().toISOString()
  });
  assert.equal(statusUpd.order.status, 'confirmed');

  // Etapa 15: Ondas de concorrência (10, 25, 50, 100 pedidos simultâneos)
  const runWave = async (label, count, prefix) => {
    const latencies = [];
    const t0 = performance.now();
    await Promise.all(
      Array.from({ length: count }, async (_, idx) => {
        const s = performance.now();
        await store.createOrderTransaction({
          establishment_id: 'est-forno-nobre-01',
          idempotency_key: `idem-pg-${prefix}-${idx}`,
          idempotency_payload_hash: `hash-${prefix}-${idx}`,
          customer_scope_hash: `scope-${idx}`,
          access_token_hash: crypto.randomBytes(16).toString('hex'),
          access_token_expires_at: new Date(Date.now() + 86400000).toISOString(),
          order_access_token: 'tok',
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          payment_status: 'awaiting_pix', estimated_minutes: 40,
          subtotal_cents: 6890,
          discount_cents: 0,
          delivery_fee_cents: 0,
          total_cents: 6890,
          customer: { full_name: `Cliente PG ${idx}`, phone: `1299${String(1000000 + idx).slice(0, 7)}` },
          items: [{ product_id: targetProd.id, product_name: targetProd.name, quantity: 1, unit_price_cents: 6890, unit_final_price_cents: 6890, line_total_cents: 6890 }],
          status_history: [{ previous_status: null, new_status: 'received', changed_by: 'homolog', notes: 'pg wave' }],
          now_iso: new Date().toISOString()
        });
        latencies.push(performance.now() - s);
      })
    );
    const wall = performance.now() - t0;
    const sorted = [...latencies].sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        driver: 'postgres',
        wave: label,
        operations: count,
        wall_ms: Number(wall.toFixed(2)),
        rps: Number(((count / wall) * 1000).toFixed(2)),
        p50_ms: percentile(sorted, 0.5),
        p95_ms: percentile(sorted, 0.95),
        p99_ms: percentile(sorted, 0.99)
      })
    );
  };

  const runTag = Date.now();
  await runWave('10_concurrent', 10, `w10-${runTag}`);
  await runWave('25_concurrent', 25, `w25-${runTag}`);
  await runWave('50_concurrent', 50, `w50-${runTag}`);
  await runWave('100_concurrent', 100, `w100-${runTag}`);

  // Etapa 12: Relatório de integridade referencial
  const integrity = await store.getIntegrityReport();
  assert.equal(integrity.orphan_items_count, 0, 'Zero itens órfãos no PostgreSQL');
  console.log('[ETAPA 12 - PG INTEGRITY]', integrity);
  await store.close();

  // Etapa 16: Validação Multi-Instância (Migrations 0010 e 0015 — Revogação + Rate Limit Distribuído + Prune)
  const engA = new Argon4PizzeriaEngine(undefined, { databaseDriver: 'postgres', skipInitialSync: true });
  const engB = new Argon4PizzeriaEngine(undefined, { databaseDriver: 'postgres', skipInitialSync: true });
  await engA.init();
  await engB.init();

  const srvOpts = {
    adminToken: admToken,
    sessionSecret: sessSecret,
    distributedRateLimit: true,
    trustProxy: true,
    trustedProxyHops: 1,
    trustedProxyCidrs: ['127.0.0.1/32'],
    maxRequestsPerMinute: 10000,
    maxOrderCreationsPerIpPerMinute: 3,
    maxOrderCreationsPerScopePerMinute: 10
  };
  const srvA = createArgon4HttpServer(engA, srvOpts);
  const srvB = createArgon4HttpServer(engB, srvOpts);
  await Promise.all([
    new Promise((r) => srvA.listen(0, '127.0.0.1', r)),
    new Promise((r) => srvB.listen(0, '127.0.0.1', r))
  ]);

  const urlA = `http://127.0.0.1:${srvA.address().port}`;
  const urlB = `http://127.0.0.1:${srvB.address().port}`;
  try {
    const testJti = `staging-jti-${Date.now()}`;
    const tok = issueAdminSessionToken({ sub: 'staging-adm', role: 'establishment_admin', ttlSeconds: 300, jti: testJti, secret: sessSecret });
    const rOut = await fetch(`${urlA}/api/admin/session/logout`, { method: 'POST', headers: { Authorization: `Bearer ${tok}` } });
    assert.equal(rOut.status, 200);
    const rCheckB = await fetch(`${urlB}/api/admin/dashboard`, { headers: { Authorization: `Bearer ${tok}` } });
    assert.equal(rCheckB.status, 401);

    const testIp = `198.51.100.${(Date.now() % 200) + 1}`;
    const wave = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      fetch(`${i % 2 === 0 ? urlA : urlB}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': testIp },
        body: JSON.stringify({
          idempotency_key: `staging-idem-${Date.now()}-${i}`,
          customer: { full_name: 'Homolog Staging', phone: `(12) 98999-${String(1000 + i)}` },
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
        })
      })
    ));
    const codes = wave.map((r) => r.status);
    assert.equal(codes.filter((c) => c === 201).length, 3, 'Rate limit distribuído deve aceitar exatamente 3 pedidos');
    assert.equal(codes.filter((c) => c === 429).length, 7, 'Rate limit distribuído deve bloquear os 7 pedidos excedentes');

    const pruneRes = await engA.dbStore.pruneDistributedRateLimits(500);
    console.log(JSON.stringify({
      ok: true,
      staging_pg: true,
      migrations_verified: migrationFiles.length,
      revoked_cross_instance: true,
      distributed_rl_10_codes: codes,
      prune: pruneRes
    }));
  } finally {
    srvA.closeAllConnections?.();
    srvB.closeAllConnections?.();
    await Promise.all([new Promise((r) => srvA.close(r)), new Promise((r) => srvB.close(r))]);
    await engA.close();
    await engB.close();
  }
}

main().catch((err) => {
  console.error('[HOMOLOG PG ERROR]', err);
  process.exit(1);
});
