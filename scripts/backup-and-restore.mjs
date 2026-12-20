/**
 * ARGON 4 — NEON MISSÃO 25.1 (AUD-25-04 / AUD-25-05): ROTINA OFICIAL DE BACKUP ONLINE E RESTAURAÇÃO VERIFICADA
 *
 * Melhorias da Missão 25.1:
 *  - Reutiliza `assertDistinctPostgresTargets` (`scripts/pg-identity.mjs`) para bloquear restauração na origem
 *    mesmo com aliases de loopback, `?sslmode`, `?schema`, `?options`, trailing dot ou `%70ostgres`.
 *  - Preserva ACLs/GRANTs/REVOKEs no `pg_dump` e `pg_restore` (sem `--no-acl`).
 *  - Após `pg_restore`, executa verificações reais no banco restaurado:
 *      1) Comparação exata de contagens das tabelas críticas (origem vs restaurado).
 *      2) Verificação de integridade referencial (itens órfãos / pedidos sem estabelecimento).
 *      3) Execução de `scripts/verify_staging_pg.sql` no banco restaurado (grants, RLS e policies).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertDistinctPostgresTargets } from './pg-identity.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

export const PG_CRITICAL_TABLES = Object.freeze([
  'establishments',
  'store_settings',
  'admin_users',
  'categories',
  'products',
  'customers',
  'orders',
  'order_items',
  'payments',
  'order_notification_events'
]);

const PG_COUNTS_SQL = `SELECT json_build_object(${PG_CRITICAL_TABLES.map(
  (t) => `'${t}', (SELECT COUNT(*)::bigint FROM public.${t})`
).join(', ')})::text;`;

const PG_INTEGRITY_SQL = `SELECT json_build_object(
  'orders_without_est', (SELECT COUNT(*)::bigint FROM public.orders WHERE establishment_id IS NULL),
  'orphan_order_items', (SELECT COUNT(*)::bigint FROM public.order_items oi LEFT JOIN public.orders o ON o.id = oi.order_id WHERE o.id IS NULL),
  'orphan_payments', (SELECT COUNT(*)::bigint FROM public.payments p LEFT JOIN public.orders o ON o.id = p.order_id WHERE o.id IS NULL)
)::text;`;

function parseArgs(argv) {
  const args = { driver: process.env.DATABASE_DRIVER || 'sqlite', source: process.env.ARGON4_SQLITE_PATH || '', backupDir: './backups', verifyRestore: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--driver' && argv[i + 1]) args.driver = argv[++i];
    else if (a === '--source' && argv[i + 1]) args.source = argv[++i];
    else if (a === '--backup-dir' && argv[i + 1]) args.backupDir = argv[++i];
    else if (a === '--verify-restore') args.verifyRestore = true;
  }
  return args;
}

function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

function defaultSpawn(bin, args) {
  const res = spawnSync(bin, args, { cwd: projectRoot, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  return { status: res.status, stdout: String(res.stdout || ''), stderr: String(res.stderr || '') };
}

export function runSqliteBackupAndRestore({ sourcePath, backupDir, verifyRestore = true }) {
  assert.ok(sourcePath && fs.existsSync(sourcePath), `Arquivo SQLite de origem não encontrado: ${sourcePath}`);
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupFile = path.resolve(backupDir, `argon4-sqlite-backup-${stamp}.sqlite`);

  const pyBackup = spawnSync('python3', ['-c', `
import sqlite3, json, sys
src_path, dst_path = sys.argv[1], sys.argv[2]
src = sqlite3.connect(src_path)
dst = sqlite3.connect(dst_path)
src.backup(dst)
dst.close()
src.close()
print(json.dumps({"ok": True, "backup_file": dst_path}))
`, sourcePath, backupFile], { encoding: 'utf8' });

  if (pyBackup.status !== 0) {
    throw new Error(`SQLITE_BACKUP_FAILED:${pyBackup.stderr || pyBackup.stdout}`);
  }

  const backupSha256 = sha256File(backupFile);
  const backupBytes = fs.statSync(backupFile).size;
  let restoreVerification = null;

  if (verifyRestore) {
    const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argon4-restore-verify-'));
    const restoredPath = path.join(isolatedDir, 'restored.sqlite');
    try {
      fs.copyFileSync(backupFile, restoredPath);
      const pyVerify = spawnSync('python3', ['-c', `
import sqlite3, json, sys
src_path, rst_path = sys.argv[1], sys.argv[2]
def inspect(p):
    conn = sqlite3.connect(p)
    conn.row_factory = sqlite3.Row
    cur = conn.cursor()
    ic = cur.execute("PRAGMA integrity_check;").fetchone()[0]
    fk = len(cur.execute("PRAGMA foreign_key_check;").fetchall())
    tables = {r["name"] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
    counts = {}
    for t in ("orders", "order_items", "payments", "products", "categories", "establishment_config", "admin_users", "order_notification_events"):
        counts[t] = cur.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] if t in tables else 0
    conn.close()
    return {"integrity_check": ic, "fk_violations": fk, "counts": counts}
s = inspect(src_path)
r = inspect(rst_path)
print(json.dumps({"source": s, "restored": r, "counts_match": s["counts"] == r["counts"]}))
`, sourcePath, restoredPath], { encoding: 'utf8' });
      if (pyVerify.status !== 0) {
        throw new Error(`SQLITE_RESTORE_VERIFY_FAILED:${pyVerify.stderr || pyVerify.stdout}`);
      }
      restoreVerification = JSON.parse(pyVerify.stdout.trim());
      assert.equal(restoreVerification.restored.integrity_check, 'ok', 'Restauração deve passar em PRAGMA integrity_check');
      assert.equal(restoreVerification.restored.fk_violations, 0, 'Restauração não pode ter violações de chave estrangeira');
      assert.equal(restoreVerification.counts_match, true, 'Contagens restauradas devem ser idênticas às da origem');
    } finally {
      fs.rmSync(isolatedDir, { recursive: true, force: true });
    }
  }

  return {
    ok: true,
    driver: 'sqlite',
    backup_file: backupFile,
    backup_bytes: backupBytes,
    backup_sha256: backupSha256,
    restore_verification: restoreVerification
  };
}

export function runPostgresBackup({
  backupDir = './backups',
  verifyRestore = false,
  databaseUrl = process.env.DATABASE_URL,
  restoreTargetUrl = process.env.RESTORE_TARGET_DATABASE_URL,
  runner = defaultSpawn
} = {}) {
  const dbUrl = String(databaseUrl || '').trim();
  if (!dbUrl) {
    throw new Error('DATABASE_URL_REQUIRED: DATABASE_URL é obrigatória para backup PostgreSQL.');
  }
  const targetUrl = String(restoreTargetUrl || '').trim();
  if (verifyRestore) {
    assertDistinctPostgresTargets({
      DATABASE_URL: dbUrl,
      RESTORE_TARGET_DATABASE_URL: targetUrl
    });
  }

  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dumpFile = path.resolve(backupDir, `argon4-pg-backup-${stamp}.dump`);

  // Preservar ACLs/GRANTs/REVOKEs (sem --no-acl) para manter a postura de segurança no destino restaurado
  const dump = runner('pg_dump', ['--format=custom', '--no-owner', '--file', dumpFile, dbUrl]);
  if (dump.status !== 0) {
    throw new Error(`PG_DUMP_FAILED:${dump.stderr || dump.stdout}`);
  }

  const backupBytes = fs.existsSync(dumpFile) ? fs.statSync(dumpFile).size : 0;
  const backupSha256 = fs.existsSync(dumpFile) ? sha256File(dumpFile) : null;
  const result = {
    ok: true,
    driver: 'postgres',
    preserves_acls: true,
    backup_file: dumpFile,
    backup_bytes: backupBytes,
    backup_sha256: backupSha256,
    restore_verification: null
  };

  if (verifyRestore) {
    const rst = runner('pg_restore', ['--clean', '--if-exists', '--no-owner', '--dbname', targetUrl, dumpFile]);
    if (rst.status !== 0) {
      throw new Error(`PG_RESTORE_FAILED:${rst.stderr || rst.stdout}`);
    }

    // 1. Comparar contagens das tabelas críticas entre origem e destino restaurado
    const srcCountsRes = runner('psql', [dbUrl, '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', PG_COUNTS_SQL]);
    if (srcCountsRes.status !== 0) {
      throw new Error(`PG_RESTORE_SOURCE_COUNTS_FAILED:${srcCountsRes.stderr || srcCountsRes.stdout}`);
    }
    const dstCountsRes = runner('psql', [targetUrl, '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', PG_COUNTS_SQL]);
    if (dstCountsRes.status !== 0) {
      throw new Error(`PG_RESTORE_TARGET_COUNTS_FAILED:${dstCountsRes.stderr || dstCountsRes.stdout}`);
    }
    const sourceCounts = JSON.parse(srcCountsRes.stdout.trim());
    const restoredCounts = JSON.parse(dstCountsRes.stdout.trim());
    const mismatches = PG_CRITICAL_TABLES.filter((t) => Number(sourceCounts[t]) !== Number(restoredCounts[t]));
    if (mismatches.length > 0) {
      throw new Error(`PG_RESTORE_COUNTS_MISMATCH: Divergência nas tabelas [${mismatches.join(', ')}]`);
    }

    // 2. Verificar integridade referencial no destino restaurado
    const integrityRes = runner('psql', [targetUrl, '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', PG_INTEGRITY_SQL]);
    if (integrityRes.status !== 0) {
      throw new Error(`PG_RESTORE_INTEGRITY_QUERY_FAILED:${integrityRes.stderr || integrityRes.stdout}`);
    }
    const integrity = JSON.parse(integrityRes.stdout.trim());
    if (
      Number(integrity.orders_without_est || 0) !== 0 ||
      Number(integrity.orphan_order_items || 0) !== 0 ||
      Number(integrity.orphan_payments || 0) !== 0
    ) {
      throw new Error(`PG_RESTORE_INTEGRITY_VIOLATION:${JSON.stringify(integrity)}`);
    }

    // 3. Validar grants, RLS, policies e colunas no banco restaurado via verify_staging_pg.sql
    const verifySqlRes = runner('psql', [targetUrl, '-v', 'ON_ERROR_STOP=1', '-f', 'scripts/verify_staging_pg.sql']);
    if (verifySqlRes.status !== 0) {
      throw new Error(`PG_RESTORE_VERIFY_SQL_FAILED:${verifySqlRes.stderr || verifySqlRes.stdout}`);
    }

    result.restore_verification = {
      ok: true,
      restored_to_isolated_pg: true,
      counts_match: true,
      source_counts: sourceCounts,
      restored_counts: restoredCounts,
      integrity,
      verify_staging_pg_ok: true
    };
  }
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const out = args.driver === 'postgres'
    ? runPostgresBackup({ backupDir: args.backupDir, verifyRestore: args.verifyRestore })
    : runSqliteBackupAndRestore({ sourcePath: args.source, backupDir: args.backupDir, verifyRestore: args.verifyRestore });
  console.log(JSON.stringify(out, null, 2));
}
