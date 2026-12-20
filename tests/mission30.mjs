import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {readFileSync} from 'node:fs';
import {controlledMigration} from '../scripts/controlledMigration.mjs';
import {verifyMigrationsDirectory} from '../scripts/verify-migrations-order.mjs';
import './isolated26.mjs';

const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:2});
after(async()=>pool.end());
const migrations=verifyMigrationsDirectory().migrations;
test('M30 • 17 transações únicas, sem adulterar fontes',()=>{
  assert.equal(migrations.length,17);
  for(const {file} of migrations){
    const s=readFileSync(new URL('../supabase/migrations/'+file,import.meta.url),'utf8');
    const {body,local}=controlledMigration(file,s);
    assert.doesNotMatch(body,/^(BEGIN|COMMIT);/m);
    assert.equal(local,'BEGIN;\n'+body+'\nCOMMIT;');
    assert.throws(()=>controlledMigration(file,s+'\nCOMMIT;'),/BOUNDARY/);
  }
});
test('M30 • instalação sobre public ocupado é recusada',async()=>{
  const file=migrations[0].file;
  const {body}=controlledMigration(file,readFileSync(new URL('../supabase/migrations/'+file,import.meta.url),'utf8'));
  await assert.rejects(pool.query(body),/ARGON_TARGET_NOT_EMPTY/);
});
test('M30 • as duas assinaturas da RPC de venda são exclusivas do backend',async()=>{
  const {rows}=await pool.query(`SELECT pronargs,
    has_function_privilege('anon',oid,'execute') a,
    has_function_privilege('authenticated',oid,'execute') b,
    has_function_privilege('service_role',oid,'execute') s,
    proconfig FROM pg_proc WHERE pronamespace='public'::regnamespace
    AND proname='create_order_transactional' ORDER BY pronargs`);
  assert.deepEqual(rows.map(r=>r.pronargs),[13,16]);
  for(const r of rows){
    assert.ok(!r.a && !r.b && r.s);
    assert.ok(r.proconfig.includes('search_path=public, pg_temp'));
  }
});
test('M30 • RLS, sigilo de dados e proibição de TRUNCATE por papéis web',async()=>{
  const {rows:[r]}=await pool.query(`SELECT count(*)::int n, bool_and(relrowsecurity) protected,
    bool_or(has_table_privilege('anon',oid,'TRUNCATE') OR has_table_privilege('authenticated',oid,'TRUNCATE')) dangerous
    FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r'`);
  assert.equal(r.n,27);assert.ok(r.protected && !r.dangerous);
  const {rows:[guard]}=await pool.query(`SELECT
    has_table_privilege('anon','public.orders','SELECT') exposed,
    has_table_privilege('anon','public.v_public_storefront_settings','SELECT') view_ok,
    has_function_privilege('anon','public.current_user_has_establishment_role(uuid,text[])','execute') helper`);
  assert.ok(!guard.exposed && guard.view_ok && !guard.helper);
});
