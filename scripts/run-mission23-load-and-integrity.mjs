/**
 * ARGON 4 — NEON MISSÃO 23: BATERIA REAL DE CARGA, CONCORRÊNCIA, PERFORMANCE E INTEGRIDADE
 *
 * Executa exclusivamente em ambiente isolado (HTTP real + SQLite ACID local + múltiplos processos Node).
 * Não atinge produção nem serviços externos e não extrapola resultados SQLite para PostgreSQL.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Argon4PizzeriaEngine } from '../server/src/domain/argon4Engine.mjs';
import { createArgon4HttpServer } from '../server/src/index.mjs';
import { generateVapidKeys } from '../server/src/webPushVapid.mjs';
import { OrderNotificationService } from '../server/src/orderNotificationService.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function runPool(totalTasks, concurrency, fn) {
  const results = new Array(totalTasks);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, totalTasks) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= totalTasks) break;
      results[i] = await fn(i);
    }
  });
  await Promise.all(workers);
  return results;
}

async function runLoadScenario({ name, concurrency, totalOrders }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `argon4-m23-${name}-`));
  const dbPath = path.join(tmpDir, `${name}.sqlite`);
  const vapid = generateVapidKeys();
  const deviceKey = generateVapidKeys();
  const deviceAuth = crypto.randomBytes(16).toString('base64url');
  const secret = 'm23-load-test-secret-token-64-chars-0123456789abcdef0123456789ab';

  let engine = null;
  let server = null;
  try {
    engine = new Argon4PizzeriaEngine(undefined, { dbPath });
    await engine.init();
    const nowIso = new Date().toISOString();
    await engine.dbStore.upsertPushSubscription({
      id: `sub-${name}`,
      establishment_id: 'est-forno-nobre-01',
      admin_user_id: 'admin-owner-01',
      endpoint: 'http://127.0.0.1:1/unused-during-ingest',
      p256dh: deviceKey.publicKey,
      auth: deviceAuth,
      user_agent: 'M23-Load',
      created_at: nowIso,
      updated_at: nowIso
    });

    server = createArgon4HttpServer(engine, {
      adminToken: secret,
      sessionSecret: secret,
      maxRequestsPerMinute: 100_000,
      maxOrderCreationsPerScopePerMinute: 100_000,
      maxOrderCreationsPerIpPerMinute: 100_000,
      autoStartPushWorker: false,
      vapidPublicKey: vapid.publicKey,
      vapidPrivateKey: vapid.privateKey
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const t0 = performance.now();
    const outcomes = await runPool(totalOrders, concurrency, async (i) => {
      const idemKey = `idem-m23-${name}-${i}-${Date.now()}`;
      const payload = {
        idempotency_key: idemKey,
        customer: {
          full_name: `Cliente Carga ${name} ${i}`,
          phone: `1299${String(1000000 + i).slice(0, 7)}`
        },
        fulfillment_type: i % 2 === 0 ? 'pickup' : 'delivery',
        payment_method: i % 3 === 0 ? 'pix' : 'card_on_delivery',
        address: i % 2 === 1
          ? { neighborhood: 'Itaguá', street: `Rua Carga ${i}`, street_number: String(100 + i) }
          : null,
        items: [{
          product_id: 'prod-pepperoni-burrata',
          quantity: 1,
          pizza_size_code: 'grande',
          selected_flavor_ids: ['flav-pepperoni-burrata']
        }]
      };
      const reqStart = performance.now();
      try {
        const res = await fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemKey },
          body: JSON.stringify(payload)
        });
        const body = await res.json().catch(() => ({}));
        const latMs = performance.now() - reqStart;
        return { status: res.status, latMs, orderId: body?.order?.id || null, totalCents: body?.order?.total_cents || 0, error: res.status >= 400 ? (body?.error || `HTTP_${res.status}`) : null };
      } catch (err) {
        return { status: 0, latMs: performance.now() - reqStart, orderId: null, totalCents: 0, error: String(err?.message || 'FETCH_ERR') };
      }
    });
    const totalMs = performance.now() - t0;

    const latencies = outcomes.map((o) => o.latMs).sort((a, b) => a - b);
    const avgMs = Number((latencies.reduce((a, b) => a + b, 0) / Math.max(1, latencies.length)).toFixed(2));
    const accepted = outcomes.filter((o) => o.status === 201).length;
    const conflicts = outcomes.filter((o) => o.status === 409).length;
    const errors = outcomes.filter((o) => o.status !== 201).length;

    // Auditoria direta no banco SQLite
    const dbOrders = (await engine.dbStore.loadAll()).orders || [];
    const uniqueIds = new Set(dbOrders.map((o) => o.id));
    const duplicates = dbOrders.length - uniqueIds.size;
    const lost = Math.max(0, accepted - uniqueIds.size);
    const allEstOk = dbOrders.every((o) => o.establishment_id === 'est-forno-nobre-01');
    const allTotalsPositive = dbOrders.every((o) => Number(o.total_cents) > 0 && Array.isArray(o.items) && o.items.length === 1);

    const outboxEvents = (await engine.dbStore.listNotificationEvents({ establishment_id: 'est-forno-nobre-01', limit: (totalOrders + 50) * 3 })).events || [];
    const sseCount = outboxEvents.filter((e) => e.channel === 'sse').length;
    const pushCount = outboxEvents.filter((e) => e.channel === 'web_push').length;
    const mem = process.memoryUsage();

    return {
      scenario: name,
      concurrency,
      attempted: totalOrders,
      accepted,
      persisted: dbOrders.length,
      unique_ids: uniqueIds.size,
      duplicates,
      lost,
      idempotency_conflicts: conflicts,
      errors,
      items_and_totals_ok: allTotalsPositive,
      establishment_ok: allEstOk,
      outbox_sse_count: sseCount,
      outbox_push_count: pushCount,
      outbox_consistent: sseCount === uniqueIds.size && pushCount === uniqueIds.size,
      rps: Number((totalOrders / (totalMs / 1000)).toFixed(2)),
      avg_ms: avgMs,
      p50_ms: pct(latencies, 0.5),
      p95_ms: pct(latencies, 0.95),
      p99_ms: pct(latencies, 0.99),
      total_ms: Number(totalMs.toFixed(1)),
      rss_mb: Number((mem.rss / 1024 / 1024).toFixed(1)),
      heap_used_mb: Number((mem.heapUsed / 1024 / 1024).toFixed(1))
    };
  } finally {
    if (server) {
      await server._notificationService?.stopWorker?.(2000);
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
    engine?.close?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runMultiProcessWorkerTest(workerProcesses, totalEvents) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `argon4-m23-mp-${workerProcesses}w-`));
  const dbPath = path.join(tmpDir, 'mp-workers.sqlite');
  const vapid = generateVapidKeys();
  const deviceKey = generateVapidKeys();
  const deviceAuth = crypto.randomBytes(16).toString('base64url');

  let pushCalls = 0;
  const mockPush = http.createServer((req, res) => {
    req.resume();
    pushCalls += 1;
    setTimeout(() => {
      if (!res.writableEnded) { res.writeHead(201); res.end('Created'); }
    }, 15);
  });
  await new Promise((r) => mockPush.listen(0, '127.0.0.1', r));
  const pushEndpoint = `http://127.0.0.1:${mockPush.address().port}/push/mp`;

  const engine = new Argon4PizzeriaEngine(undefined, { dbPath });
  await engine.init();
  const nowIso = new Date().toISOString();
  await engine.dbStore.upsertPushSubscription({
    id: `sub-mp-${workerProcesses}`,
    establishment_id: 'est-forno-nobre-01',
    admin_user_id: 'admin-owner-01',
    endpoint: pushEndpoint,
    p256dh: deviceKey.publicKey,
    auth: deviceAuth,
    user_agent: 'M23-MP',
    created_at: nowIso,
    updated_at: nowIso
  });

  for (let i = 0; i < totalEvents; i++) {
    await engine.createOrder({
      idempotency_key: `idem-mp-${workerProcesses}w-${i}-${Date.now()}`,
      customer: { full_name: `Cliente MP ${i}`, phone: `1298${String(1000000 + i).slice(0, 7)}` },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
    });
  }

  const workerCode = `
    import { Argon4PizzeriaEngine } from './server/src/domain/argon4Engine.mjs';
    import { OrderNotificationService } from './server/src/orderNotificationService.mjs';
    const eng = new Argon4PizzeriaEngine(undefined, { dbPath: process.env.M23_DB_PATH });
    await eng.init();
    const svc = new OrderNotificationService(eng, {
      vapidPublicKey: process.env.M23_VAPID_PUB,
      vapidPrivateKey: process.env.M23_VAPID_PRIV,
      workerId: process.env.M23_WORKER_ID,
      pushWorkerBatchSize: 5,
      pushWorkerConcurrency: 3,
      pushWorkerLeaseMs: 15000
    });
    let totalDispatched = 0;
    for (let round = 0; round < 12; round++) {
      const r = await svc.processPendingPushNotifications({ limit: 5 });
      totalDispatched += r.dispatched || 0;
      if ((r.processed || 0) === 0) break;
    }
    const stats = svc._workerStats;
    await svc.stopWorker(2000);
    svc.closeAll();
    eng.close();
    console.log(JSON.stringify({ worker_id: process.env.M23_WORKER_ID, pid: process.pid, claimed: stats.claimed_total, dispatched: stats.dispatched_total, fencing_rejected: stats.fencing_rejected_total }));
  `;

  const t0 = performance.now();
  try {
    const childOutputs = await Promise.all(
      Array.from({ length: workerProcesses }, (_, idx) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
          cwd: projectRoot,
          env: {
            ...process.env,
            M23_DB_PATH: dbPath,
            M23_VAPID_PUB: vapid.publicKey,
            M23_VAPID_PRIV: vapid.privateKey,
            M23_WORKER_ID: `proc-worker-${idx + 1}`
          }
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => { out += d.toString(); });
        child.stderr.on('data', (d) => { err += d.toString(); });
        child.on('exit', (code) => {
          if (code !== 0) return reject(new Error(`Worker ${idx + 1} exit ${code}: ${err}`));
          const line = out.trim().split('\n').pop();
          resolve(JSON.parse(line));
        });
      }))
    );
    const totalMs = performance.now() - t0;

    const evs = (await engine.dbStore.listNotificationEvents({ establishment_id: 'est-forno-nobre-01', limit: totalEvents * 3 })).events
      .filter((e) => e.channel === 'web_push');
    const dispatchedDb = evs.filter((e) => e.status === 'dispatched').length;
    const stuckDb = evs.filter((e) => e.status !== 'dispatched').length;
    const maxFence = Math.max(...evs.map((e) => Number(e.fencing_token || 0)));

    return {
      worker_processes: workerProcesses,
      total_events: totalEvents,
      dispatched_in_db: dispatchedDb,
      stuck_events: stuckDb,
      http_push_calls: pushCalls,
      duplicate_deliveries: Math.max(0, pushCalls - totalEvents),
      max_fencing_token: maxFence,
      total_ms: Number(totalMs.toFixed(1)),
      per_process: childOutputs
    };
  } finally {
    engine.close();
    mockPush.closeAllConnections?.();
    await new Promise((r) => mockPush.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runFailureAndIdempotencyChecks() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argon4-m23-fail-'));
  const dbPath = path.join(tmpDir, 'fail.sqlite');
  const secret = 'm23-fail-secret-token-64-chars-0123456789abcdef0123456789abcdef';
  const engine = new Argon4PizzeriaEngine(undefined, { dbPath });
  await engine.init();
  const server = createArgon4HttpServer(engine, {
    adminToken: secret,
    sessionSecret: secret,
    maxRequestsPerMinute: 1000,
    maxOrderCreationsPerScopePerMinute: 1000,
    maxOrderCreationsPerIpPerMinute: 1000,
    autoStartPushWorker: false
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. 20 requisições concorrentes com MESMA chave de idempotência -> 1 único pedido lógico
    const sameKey = `idem-m23-same-${Date.now()}`;
    const samePayload = JSON.stringify({
      idempotency_key: sameKey,
      customer: { full_name: 'Cliente Idem Unico', phone: '(12) 99740-9030' },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
    });
    const sameRes = await Promise.all(Array.from({ length: 20 }, () =>
      fetch(`${baseUrl}/api/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: samePayload }).then((r) => r.json())
    ));
    const sameOrderIds = new Set(sameRes.map((r) => r?.order?.id).filter(Boolean));
    assert.equal(sameOrderIds.size, 1, '20 requisições concorrentes com mesma chave devem produzir 1 único pedido lógico');

    // 2. 10 requisições concorrentes com chaves DIFERENTES do mesmo cliente -> 10 pedidos distintos
    const diffRes = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotency_key: `idem-m23-diff-${i}-${Date.now()}`,
          customer: { full_name: 'Cliente Mesmo Nome', phone: '(12) 99740-9030' },
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
        })
      }).then((r) => r.json())
    ));
    const diffOrderIds = new Set(diffRes.map((r) => r?.order?.id).filter(Boolean));
    assert.equal(diffOrderIds.size, 10, '10 chaves distintas devem produzir 10 pedidos independentes');

    // 3. Cliente desconectando abruptamente no meio da requisição -> servidor permanece saudável
    await new Promise((resolve) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        sock.write('POST /api/orders HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"partial":');
        setTimeout(() => { sock.destroy(); resolve(); }, 25);
      });
      sock.on('error', () => resolve());
    });
    const healthAfterDrop = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthAfterDrop.status, 200, 'Servidor deve permanecer saudável após desconexão abrupta de cliente');

    // 4. Falha simulada no Outbox durante transação -> rollback total (0 pedidos parciais)
    const beforeCount = (await engine.dbStore.loadAll()).orders.length;
    await assert.rejects(
      () => engine.createOrder({
        idempotency_key: `idem-m23-outbox-fail-${Date.now()}`,
        customer: { full_name: 'Cliente Rollback', phone: '(12) 99740-9031' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }],
        _simulateNotificationOutboxFailure: true
      }),
      /SIMULATED_NOTIFICATION_OUTBOX_FAILURE/
    );
    const afterCount = (await engine.dbStore.loadAll()).orders.length;
    assert.equal(afterCount, beforeCount, 'Falha no Outbox deve fazer rollback completo sem deixar pedido parcial');

    return {
      same_key_20_concurrent_unique_orders: sameOrderIds.size,
      diff_key_10_concurrent_unique_orders: diffOrderIds.size,
      abrupt_disconnect_health_status: healthAfterDrop.status,
      outbox_failure_partial_orders: afterCount - beforeCount
    };
  } finally {
    await server._notificationService?.stopWorker?.(2000);
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    engine.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const skipScenarios = process.argv.includes("--skip-scenarios");
  const scenarios = [];
  if (!skipScenarios) for (const cfg of [
    { name: 'A_baixa', concurrency: 5, totalOrders: 30 },
    { name: 'B_moderada', concurrency: 20, totalOrders: 100 },
    { name: 'C_elevada', concurrency: 50, totalOrders: 300 },
    { name: 'D_pico', concurrency: 100, totalOrders: 500 }
  ]) {
    const r = await runLoadScenario(cfg);
    scenarios.push(r);
    console.error(`[M23] ${r.scenario}: ${r.accepted}/${r.attempted} ok, dup=${r.duplicates}, lost=${r.lost}, rps=${r.rps}, p50=${r.p50_ms}ms, p95=${r.p95_ms}ms, total=${r.total_ms}ms`);
  }

  const idempotencyAndFailures = await runFailureAndIdempotencyChecks();

  const multiProcessWorkers = [];
  multiProcessWorkers.push(await runMultiProcessWorkerTest(2, 20));
  multiProcessWorkers.push(await runMultiProcessWorkerTest(3, 24));
  multiProcessWorkers.push(await runMultiProcessWorkerTest(5, 30));

  for (const s of scenarios) {
    assert.equal(s.duplicates, 0, `${s.scenario}: zero duplicações`);
    assert.equal(s.lost, 0, `${s.scenario}: zero pedidos perdidos`);
    assert.equal(s.errors, 0, `${s.scenario}: zero erros`);
    assert.equal(s.outbox_consistent, true, `${s.scenario}: Outbox 100% consistente`);
  }
  for (const mp of multiProcessWorkers) {
    assert.equal(mp.dispatched_in_db, mp.total_events, `${mp.worker_processes}w: todos os eventos despachados`);
    assert.equal(mp.stuck_events, 0, `${mp.worker_processes}w: zero eventos presos`);
    assert.equal(mp.duplicate_deliveries, 0, `${mp.worker_processes}w: zero duplicações entre processos Node`);
  }

  console.log(JSON.stringify({
    ok: true,
    environment: 'local_isolated_sqlite_http_real',
    k6_installed: false,
    postgres_real_executed: false,
    scenarios,
    idempotency_and_failures: idempotencyAndFailures,
    multi_process_workers: multiProcessWorkers
  }, null, 2));
}

main().catch((err) => {
  console.error('[MISSION 23 LOAD TEST FAILED]', err);
  process.exit(1);
});
