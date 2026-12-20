/**
 * ARGON 4 — NEON MISSÃO 25.1 (AUD-25-04 / AUD-25-05): ORQUESTRADOR DE HOMOLOGAÇÃO REAL EM STAGING (POSTGRESQL / SUPABASE)
 *
 * Garantias:
 *  - Exige obrigatoriamente DATABASE_URL, DISPOSABLE_TEST_DATABASE_URL e RESTORE_TARGET_DATABASE_URL.
 *  - Usa validação centralizada (`scripts/pg-identity.mjs`) que normaliza loopback, trailing dot,
 *    porta 5432 e percent-encoding, ignorando query params (`schema`, `options`, `sslmode`) para
 *    impedir contorno destrutivo no banco principal.
 *  - Isola cada um dos 4 testes negativos do SQL (reset completo + restauração de GRANT USAGE ON SCHEMA public
 *    para roles Supabase quando existirem -> 15 migrations -> saúde inicial OK -> sabotagem -> verify falha
 *    com marker exato -> reset final em finally).
 *  - Exige exatamente 4 testes negativos executados e aprovados e backup/restore PostgreSQL efetivamente verificado.
 *  - Nunca aprova critérios não executados (classifica como PENDENTE ou REPROVADO).
 */
import { spawnSync, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnvIfPresent } from '../server/src/envLoader.mjs';
import { parsePostgresIdentity, assertDistinctPostgresTargets } from './pg-identity.mjs';

export { parsePostgresIdentity, assertDistinctPostgresTargets };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

export const DISPOSABLE_SCHEMA_RESET_SQL = [
  'DROP SCHEMA IF EXISTS public CASCADE;',
  'CREATE SCHEMA public;',
  'GRANT ALL ON SCHEMA public TO CURRENT_USER;',
  `DO $$ DECLARE r TEXT; BEGIN FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', r); END IF; END LOOP; END $$;`
].join(' ');

export const R1_R3_EXTENDED_SABOTAGE_SCENARIOS = Object.freeze([
  {
    label: 'r1_function_security_invoker',
    sabotageSql: 'ALTER FUNCTION public.current_user_has_establishment_role(UUID, TEXT[]) SECURITY INVOKER;',
    expectedMarker: '[VERIFY_PG_FAIL_CLOSED][FUNCTION_NOT_SECURITY_DEFINER]'
  },
  {
    label: 'r1_function_unsafe_search_path',
    sabotageSql: 'ALTER FUNCTION public.current_user_has_establishment_role(UUID, TEXT[]) RESET search_path;',
    expectedMarker: '[VERIFY_PG_FAIL_CLOSED][FUNCTION_SEARCH_PATH_UNSAFE]'
  },
  {
    label: 'r1_function_public_execute_granted',
    sabotageSql: 'GRANT EXECUTE ON FUNCTION public.current_user_has_establishment_role(UUID, TEXT[]) TO PUBLIC;',
    expectedMarker: '[VERIFY_PG_FAIL_CLOSED][EXCESSIVE_PRIVILEGE]'
  },
  {
    label: 'r1_function_authenticated_execute_revoked',
    sabotageSql: 'REVOKE EXECUTE ON FUNCTION public.current_user_has_establishment_role(UUID, TEXT[]) FROM authenticated;',
    expectedMarker: '[VERIFY_PG_FAIL_CLOSED][MISSING_REQUIRED_PRIVILEGE]'
  },
  {
    label: 'r3_missing_select_orders_authenticated',
    sabotageSql: 'REVOKE SELECT ON TABLE public.orders FROM authenticated;',
    expectedMarker: '[VERIFY_PG_FAIL_CLOSED][MISSING_REQUIRED_PRIVILEGE]'
  },
  {
    label: 'r3_missing_update_payments_authenticated',
    sabotageSql: 'REVOKE UPDATE ON TABLE public.payments FROM authenticated;',
    expectedMarker: '[VERIFY_PG_FAIL_CLOSED][MISSING_REQUIRED_PRIVILEGE]'
  },
  {
    label: 'r3_missing_insert_coupons_authenticated',
    sabotageSql: 'REVOKE INSERT ON TABLE public.coupons FROM authenticated;',
    expectedMarker: '[VERIFY_PG_FAIL_CLOSED][MISSING_REQUIRED_PRIVILEGE]'
  },
  {
    label: 'r3_missing_delete_store_settings_authenticated',
    sabotageSql: 'REVOKE DELETE ON TABLE public.store_settings FROM authenticated;',
    expectedMarker: '[VERIFY_PG_FAIL_CLOSED][MISSING_REQUIRED_PRIVILEGE]'
  },
  {
    label: 'r3_excessive_delete_orders_authenticated',
    sabotageSql: 'GRANT DELETE ON TABLE public.orders TO authenticated;',
    expectedMarker: '[VERIFY_PG_FAIL_CLOSED][EXCESSIVE_PRIVILEGE]'
  },
  {
    label: 'r3_excessive_grant_public_customers',
    sabotageSql: 'GRANT SELECT ON TABLE public.customers TO PUBLIC;',
    expectedMarker: '[VERIFY_PG_FAIL_CLOSED][EXCESSIVE_PRIVILEGE]'
  }
]);

export const NEGATIVE_SABOTAGE_SCENARIOS = Object.freeze([
  {
    label: 'missing_column_fencing_token',
    sabotageSql: 'ALTER TABLE public.order_notification_events DROP COLUMN fencing_token;',
    expectedMarker: '[VERIFY_PG_FAIL_CLOSED][COLUMN_MISSING]'
  },
  {
    label: 'missing_index_fencing',
    sabotageSql: 'DROP INDEX IF EXISTS public.idx_order_notif_events_fencing;',
    expectedMarker: '[VERIFY_PG_FAIL_CLOSED][INDEX_MISSING]'
  },
  {
    label: 'missing_policy_orders_select',
    sabotageSql: 'DROP POLICY IF EXISTS rls_orders_tenant_select ON public.orders;',
    expectedMarker: '[VERIFY_PG_FAIL_CLOSED][POLICY_MISSING]'
  },
  {
    label: 'excessive_grant_anon_orders',
    sabotageSql: 'GRANT SELECT ON TABLE public.orders TO anon;',
    expectedMarker: '[VERIFY_PG_FAIL_CLOSED][EXCESSIVE_PRIVILEGE]'
  }
]);

export function validateStagingHomologationEnv(env = process.env) {
  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  if (nodeEnv === 'production') {
    throw new Error('BLOCKED_IN_PRODUCTION: Nunca execute homolog:m24 em NODE_ENV=production.');
  }
  if (String(env.ARGON4_ALLOW_STAGING_HOMOLOGATION || '').trim().toLowerCase() !== 'true') {
    throw new Error('STAGING_CONFIRMATION_REQUIRED: Defina ARGON4_ALLOW_STAGING_HOMOLOGATION=true para confirmar ambiente de staging.');
  }
  if (String(env.DATABASE_DRIVER || '').trim().toLowerCase() !== 'postgres') {
    throw new Error('POSTGRES_DRIVER_REQUIRED: Defina DATABASE_DRIVER=postgres.');
  }

  const parsed = assertDistinctPostgresTargets({
    DATABASE_URL: env.DATABASE_URL,
    DISPOSABLE_TEST_DATABASE_URL: env.DISPOSABLE_TEST_DATABASE_URL,
    RESTORE_TARGET_DATABASE_URL: env.RESTORE_TARGET_DATABASE_URL
  });

  return {
    ok: true,
    mainDb: parsed.DATABASE_URL,
    disposableDb: parsed.DISPOSABLE_TEST_DATABASE_URL,
    restoreDb: parsed.RESTORE_TARGET_DATABASE_URL
  };
}

function defaultRunCmd(bin, args, envOverride = {}) {
  const t0 = Date.now();
  const res = spawnSync(bin, args, {
    cwd: projectRoot,
    env: { ...process.env, ...envOverride },
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024
  });
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
    duration_ms: Date.now() - t0,
    error: res.error ? res.error.message : null
  };
}

export function runIsolatedNegativeSqlSuite(disposableUrl, runner = defaultRunCmd) {
  const results = [];

  for (const scenario of NEGATIVE_SABOTAGE_SCENARIOS) {
    let initialDbHealthy = false;
    let sabotageApplied = false;
    let expectedMarkerMatched = false;
    let verifyExitCode = null;
    let cleanupOk = false;
    let failureReason = null;

    try {
      // 1. Reset completo do banco descartável + restauração segura de GRANT USAGE para roles Supabase
      const resetRes = runner('psql', [disposableUrl, '-v', 'ON_ERROR_STOP=1', '-c', DISPOSABLE_SCHEMA_RESET_SQL]);
      if (!resetRes.ok) {
        failureReason = 'DISPOSABLE_DB_RESET_FAILED';
      } else {
        // 2. Aplicar toda a cadeia de migrations (0001..0015) em banco limpo
        const applyRes = runner('bash', [
          '-c',
          'set -e; for f in supabase/migrations/00*.sql; do psql "$1" -v ON_ERROR_STOP=1 -f "$f" >/dev/null; done',
          '_',
          disposableUrl
        ]);
        if (!applyRes.ok) {
          failureReason = 'DISPOSABLE_DB_MIGRATIONS_FAILED';
        } else {
          // 3. Confirmar que o banco inicial está íntegro antes da sabotagem
          const preVerify = runner('psql', [disposableUrl, '-v', 'ON_ERROR_STOP=1', '-f', 'scripts/verify_staging_pg.sql']);
          initialDbHealthy = Boolean(preVerify.ok);
          if (!initialDbHealthy) {
            failureReason = 'INITIAL_DB_NOT_HEALTHY_BEFORE_SABOTAGE';
          } else {
            // 4. Aplicar sabotagem específica
            const sabRes = runner('psql', [disposableUrl, '-v', 'ON_ERROR_STOP=1', '-c', scenario.sabotageSql]);
            sabotageApplied = Boolean(sabRes.ok);
            if (!sabotageApplied) {
              failureReason = 'SABOTAGE_SQL_FAILED';
            } else {
              // 5. Executar verify_staging_pg.sql e comprovar exit != 0 + marker exato esperado
              const postVerify = runner('psql', [disposableUrl, '-v', 'ON_ERROR_STOP=1', '-f', 'scripts/verify_staging_pg.sql']);
              verifyExitCode = postVerify.status;
              const combinedOut = `${postVerify.stderr || ''}\n${postVerify.stdout || ''}`;
              expectedMarkerMatched = combinedOut.includes(scenario.expectedMarker);
              if (postVerify.status === 0) {
                failureReason = 'VERIFY_SQL_DID_NOT_FAIL_ON_SABOTAGE';
              } else if (!expectedMarkerMatched) {
                failureReason = 'VERIFY_SQL_FAILED_WITH_UNEXPECTED_ERROR';
              }
            }
          }
        }
      }
    } finally {
      // 6. Limpeza segura do banco descartável após cada cenário
      const cleanRes = runner('psql', [disposableUrl, '-v', 'ON_ERROR_STOP=1', '-c', DISPOSABLE_SCHEMA_RESET_SQL]);
      cleanupOk = Boolean(cleanRes.ok);
      if (!cleanupOk && !failureReason) {
        failureReason = 'DISPOSABLE_DB_POST_CLEANUP_FAILED';
      }
    }

    const passed = Boolean(
      initialDbHealthy &&
      sabotageApplied &&
      verifyExitCode !== null &&
      verifyExitCode !== 0 &&
      expectedMarkerMatched &&
      cleanupOk &&
      !failureReason
    );

    results.push({
      label: scenario.label,
      expected_marker: scenario.expectedMarker,
      initial_db_healthy: initialDbHealthy,
      sabotage_applied: sabotageApplied,
      verify_exit_code: verifyExitCode,
      expected_marker_matched: expectedMarkerMatched,
      cleanup_ok: cleanupOk,
      ok: passed,
      status: passed ? 'APROVADO' : 'REPROVADO',
      failure_reason: failureReason
    });
  }

  return results;
}

export function evaluateHomologationSummary(summary) {
  const s = summary || {};
  const negList = Array.isArray(s.verify_sql_negative_disposable) ? s.verify_sql_negative_disposable : [];
  const allFourNegativePassed =
    negList.length === NEGATIVE_SABOTAGE_SCENARIOS.length &&
    NEGATIVE_SABOTAGE_SCENARIOS.every((exp) =>
      negList.some((r) => r.label === exp.label && r.ok === true && r.initial_db_healthy === true && r.sabotage_applied === true && r.expected_marker_matched === true && r.cleanup_ok === true)
    );

  const classify = (item) => {
    if (!item) return 'PENDENTE';
    return item.ok === true ? 'APROVADO' : 'REPROVADO';
  };

  const statusByItem = {
    staging_homolog_pg: classify(s.staging_homolog_pg),
    rls_suite: classify(s.rls_suite),
    verify_sql_positive: classify(s.verify_sql_positive),
    verify_sql_negative_disposable:
      negList.length === 0
        ? 'PENDENTE'
        : allFourNegativePassed
          ? 'APROVADO'
          : 'REPROVADO',
    multi_instance_pg: classify(s.multi_instance_pg),
    backup_restore_pg: classify(s.backup_restore_pg)
  };

  const failedOrPending = Object.entries(statusByItem)
    .filter(([, st]) => st !== 'APROVADO')
    .map(([k, st]) => `${k}:${st}`);

  return {
    ok: failedOrPending.length === 0,
    status_by_item: statusByItem,
    failed_or_pending: failedOrPending
  };
}

async function runTwoNodeInstancesPg() {
  const workerCode = `
    import { Argon4PizzeriaEngine } from './server/src/domain/argon4Engine.mjs';
    const eng = new Argon4PizzeriaEngine(undefined, { databaseDriver: 'postgres', skipInitialSync: true });
    await eng.init();
    const res = await eng.createOrder({
      idempotency_key: process.env.M24_SHARED_IDEM_KEY,
      customer: { full_name: 'Homolog Multi PG', phone: '(12) 99740-9024' },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
    });
    await eng.close();
    console.log(JSON.stringify({ pid: process.pid, order_id: res.order.id, replay: Boolean(res.idempotent_replay) }));
  `;
  const sharedKey = `idem-m24-pg-mp-${Date.now()}`;
  const outputs = await Promise.all([1, 2].map(() => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
      cwd: projectRoot,
      env: { ...process.env, M24_SHARED_IDEM_KEY: sharedKey }
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`PG instance failed (${code}): ${err.slice(0, 200)}`));
      resolve(JSON.parse(out.trim().split('\n').pop()));
    });
  })));
  const uniqueIds = new Set(outputs.map((o) => o.order_id));
  return {
    ok: uniqueIds.size === 1,
    pids: outputs.map((o) => o.pid),
    unique_order_ids: uniqueIds.size
  };
}

async function main() {
  loadDotEnvIfPresent(path.join(projectRoot, '.env'));
  validateStagingHomologationEnv(process.env);

  const summary = {
    node_version: process.version,
    staging_homolog_pg: defaultRunCmd('npm', ['run', 'homolog:pg']),
    rls_suite: defaultRunCmd('npm', ['run', 'test:pg:rls']),
    verify_sql_positive: defaultRunCmd('psql', [process.env.DATABASE_URL, '-v', 'ON_ERROR_STOP=1', '-f', 'scripts/verify_staging_pg.sql']),
    verify_sql_negative_disposable: runIsolatedNegativeSqlSuite(process.env.DISPOSABLE_TEST_DATABASE_URL, defaultRunCmd),
    multi_instance_pg: await runTwoNodeInstancesPg(),
    backup_restore_pg: defaultRunCmd('node', ['scripts/backup-and-restore.mjs', '--driver', 'postgres', '--verify-restore'])
  };

  const verdict = evaluateHomologationSummary(summary);
  console.log(JSON.stringify({
    ok: verdict.ok,
    status_by_item: verdict.status_by_item,
    failed_or_pending: verdict.failed_or_pending,
    node_version: summary.node_version,
    verify_sql_negative_disposable: summary.verify_sql_negative_disposable,
    multi_instance_pg: summary.multi_instance_pg
  }, null, 2));

  if (!verdict.ok) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[HOMOLOG M24.1 ERROR]', err?.message || err);
    process.exit(1);
  });
}
