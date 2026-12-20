/**
 * ARGON 4 — VERIFICADOR DE ORDEM, INTEGRIDADE E COMPATIBILIDADE DAS MIGRATIONS SQL (0001–0017)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../supabase/migrations');

export function verifyMigrationsDirectory(dir = migrationsDir) {
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  if (files.length < 17) throw Error('MIGRATIONS_MISSING: 0001–0017 obrigatórias');
  files.forEach((file,i) => {
    if (!file.startsWith(String(i+1).padStart(4,'0')+'_')) throw Error('MIGRATION_ORDER_INVALID: '+file);
  });

  const report = files.map((file) => {
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    const hasBegin = /\bBEGIN\s*;/i.test(sql);
    const hasCommit = /\bCOMMIT\s*;/i.test(sql);
    const hasDestructiveDrop = /\bDROP\s+TABLE\b/i.test(sql.replace(/^\s*--.*$/gm,''));
    if (!hasBegin || !hasCommit) {
      throw new Error(`MIGRATION_TX_MISSING: ${file} precisa conter BEGIN; e COMMIT;`);
    }
    if (hasDestructiveDrop) {
      throw new Error(`MIGRATION_DESTRUCTIVE_DROP: ${file} contém DROP TABLE não autorizado.`);
    }
    return {
      file,
      bytes: Buffer.byteLength(sql, 'utf8'),
      has_transaction: true,
      destructive_drop: false
    };
  });

  const m0006 = fs.readFileSync(path.join(dir, files[5]), 'utf8');
  const m0007 = fs.readFileSync(path.join(dir, files[6]), 'utf8');
  if (!m0006.includes('SET search_path = public, pg_temp')) {
    throw new Error('MIGRATION_0006_SEARCH_PATH_MISSING');
  }
  if (!m0007.includes('security_invoker = true')) {
    throw new Error('MIGRATION_0007_SECURITY_INVOKER_MISSING');
  }

  return { ok: true, count: files.length, migrations: report };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = verifyMigrationsDirectory();
  console.log(JSON.stringify(res, null, 2));
}
