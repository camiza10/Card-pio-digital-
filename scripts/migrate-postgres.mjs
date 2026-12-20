import {controlledMigration} from './controlledMigration.mjs';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {verifyMigrationsDirectory} from './verify-migrations-order.mjs';

// Instalação explícita em base vazia. Não reaplicar DDL histórico em instalações existentes.
export async function installSchema(pool) {
  const {migrations} = verifyMigrationsDirectory();
  const client = await pool.connect();
  try {
    const {rows:[state]} = await client.query(`SELECT
      to_regnamespace('auth') IS NOT NULL AS auth_schema,
      to_regclass('public.establishments') IS NOT NULL AS installed,
      to_regclass('public.uq_admin_users_external_id') IS NOT NULL AS reconciled,
      EXISTS(SELECT FROM pg_policies WHERE schemaname='public' AND tablename='store_settings'
        AND policyname='rls_public_storefront_columns') AS storefront,
      EXISTS(SELECT FROM information_schema.columns WHERE table_schema='public' AND table_name='orders'
        AND column_name='customer_snapshot' AND data_type='jsonb') AS snapshot,
      EXISTS(SELECT FROM pg_tables WHERE schemaname='public') AS occupied`);
    if (state.installed && state.reconciled) {
      await client.query(fs.readFileSync(new URL('./verify_staging_pg.sql',import.meta.url),'utf8'));
      const missing = [];
      if (!state.storefront) missing.push('0016_');
      if (!state.snapshot) missing.push('0017_');
      for (const prefix of missing) {
        const tail = migrations.find(m => m.file.startsWith(prefix));
        await client.query(fs.readFileSync(new URL('../supabase/migrations/'+tail.file, import.meta.url), 'utf8'));
        console.log('Aplicada',tail.file);
      }
      if (!missing.length) console.log('Schema existente verificado. Nenhuma migração reaplicada.');
      return;
    }
    if (state.occupied) throw Error('DATABASE_NOT_EMPTY: confira o histórico antes de aplicar migrações.');
    if (!state.auth_schema) {
      // Não criar papéis em clusters gerenciados. O script separado exige loopback,
      // staging e a autorização explícita usada na homologação.
      if (new URL(process.env.DATABASE_URL).hostname !== '127.0.0.1') throw Error('SUPABASE_AUTH_PREREQUISITES_REQUIRED');
      await import('./prepare-isolated-pg.mjs');
    }
    for (const {file} of migrations) {
      const sql = fs.readFileSync(new URL('../supabase/migrations/'+file,import.meta.url),'utf8');
      await client.query(controlledMigration(file,sql).local);
      console.log('Aplicada',file);
    }
  } catch(err) {
    await client.query('ROLLBACK').catch(()=>{});
    throw err;
  } finally {client.release();}
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.DATABASE_URL || process.env.NODE_ENV==='production') throw Error('NEED_NON_PRODUCTION_DATABASE');
  const pool = new pg.Pool({connectionString: process.env.DATABASE_URL});
  try {await installSchema(pool);} finally {await pool.end();}
}
