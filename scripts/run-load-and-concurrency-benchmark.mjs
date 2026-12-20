/**
 * ARGON 4 — MISSÃO 03: BENCHMARK REAL DE CONCORRÊNCIA, CARGA E ESTABILIDADE (Node.js HTTP + SQLite ACID)
 * Mede RPS real, latências p50/p95/p99, taxa de erros, CPU, memória (RSS/Heap), deadlocks e acúmulo de pedidos
 * para os estágios de 10, 25, 50 e 100 clientes simultâneos, 100 retries simultâneos e 100 operações mistas.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Argon4PizzeriaEngine } from '../server/src/domain/argon4Engine.mjs';
import { createArgon4HttpServer } from '../server/src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbPath = path.join(__dirname, `../data/benchmark-missao03-${process.pid}-${Date.now()}.sqlite`);

function percentile(sortedArr, p) {
  if (sortedArr.length === 0) return 0;
  return Number(sortedArr[Math.min(sortedArr.length - 1, Math.floor(sortedArr.length * p))].toFixed(2));
}

async function runBenchmark() {
  const engine = new Argon4PizzeriaEngine(undefined, { dbPath });
  const server = createArgon4HttpServer(engine, { adminToken: 'bench-admin-token', maxRequestsPerMinute: 100000 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const memStart = process.memoryUsage();
  const cpuStart = process.cpuUsage();
  const stageResults = [];

  try {
    const buildReq = (stage, i) => ({
      idempotency_key: `idem-bench-${stage}-${i}`,
      fulfillment_type: i % 2 === 0 ? 'delivery' : 'pickup',
      payment_method: i % 3 === 0 ? 'pix' : 'card_on_delivery',
      customer: {
        full_name: `Cliente Benchmark ${stage}_${i}`,
        phone: `1296${String(1000000 + i).slice(0, 7)}`
      },
      address:
        i % 2 === 0
          ? {
              neighborhood: 'Itaguá',
              street: `Av. Benchmark ${i}`,
              street_number: String(100 + i),
              complement: `Sala ${i}`,
              reference_point: 'Benchmark Missão 03'
            }
          : null,
      items: [
        {
          product_id: 'prod-calabresa-artesanal',
          quantity: (i % 2) + 1,
          pizza_size_code: 'grande',
          selected_flavor_ids: ['flav-calabresa-artesanal'],
          selected_crust_id: 'crust-none'
        }
      ]
    });

    async function executeWave(label, payloads, expectedStatus = null) {
      const latencies = [];
      let errors = 0;
      const t0 = performance.now();
      const responses = await Promise.all(
        payloads.map(async (p) => {
          const reqStart = performance.now();
          const res = await fetch(`${baseUrl}/api/orders`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(p)
          });
          const body = await res.json();
          const dur = performance.now() - reqStart;
          latencies.push(dur);
          if ((expectedStatus && res.status !== expectedStatus) || (!expectedStatus && ![200, 201].includes(res.status))) {
            errors += 1;
          }
          return { status: res.status, body };
        })
      );
      const wallMs = performance.now() - t0;
      const sorted = [...latencies].sort((a, b) => a - b);
      const rps = Number(((payloads.length / wallMs) * 1000).toFixed(2));
      stageResults.push({
        stage: label,
        operations: payloads.length,
        wall_ms: Number(wallMs.toFixed(2)),
        rps,
        p50_ms: percentile(sorted, 0.5),
        p95_ms: percentile(sorted, 0.95),
        p99_ms: percentile(sorted, 0.99),
        errors,
        created_201: responses.filter((r) => r.status === 201).length,
        replayed_200: responses.filter((r) => r.status === 200 && r.body.idempotent_replay).length,
        total_orders_in_db: engine.state.orders.length
      });
    }

    const w10 = Array.from({ length: 10 }, (_, i) => buildReq('s10', i + 1));
    await executeWave('10 Clientes Simultâneos (Pedidos Independentes)', w10, 201);

    const w25 = Array.from({ length: 25 }, (_, i) => buildReq('s25', i + 1));
    await executeWave('25 Clientes Simultâneos (Pedidos Independentes)', w25, 201);

    const w50 = Array.from({ length: 50 }, (_, i) => buildReq('s50', i + 1));
    await executeWave('50 Clientes Simultâneos (Pedidos Independentes)', w50, 201);

    const w100 = Array.from({ length: 100 }, (_, i) => buildReq('s100', i + 1));
    await executeWave('100 Clientes Simultâneos (Pedidos Independentes)', w100, 201);

    await executeWave('100 Clientes Simultâneos (Repetir Operações Mesma Chave)', w100, 200);

    const wMixed = [
      ...w100.slice(0, 50),
      ...Array.from({ length: 50 }, (_, i) => buildReq('sMixedNew', i + 1))
    ];
    await executeWave('100 Clientes Simultâneos (Misturar 50 Retries + 50 Novos)', wMixed, null);

    const memEnd = process.memoryUsage();
    const cpuDelta = process.cpuUsage(cpuStart);
    const dbIntegrity = engine.getDatabaseIntegrityReport();

    console.log(
      JSON.stringify(
        {
          stages: stageResults,
          resources: {
            rss_start_mb: Number((memStart.rss / 1048576).toFixed(2)),
            rss_end_mb: Number((memEnd.rss / 1048576).toFixed(2)),
            heap_used_start_mb: Number((memStart.heapUsed / 1048576).toFixed(2)),
            heap_used_end_mb: Number((memEnd.heapUsed / 1048576).toFixed(2)),
            cpu_user_ms: Number((cpuDelta.user / 1000).toFixed(2)),
            cpu_system_ms: Number((cpuDelta.system / 1000).toFixed(2))
          },
          db_integrity: dbIntegrity
        },
        null,
        2
      )
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
    }
  }
}

runBenchmark();
