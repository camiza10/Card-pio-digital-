// Execução explícita, por operador. Nenhum comando de migração no start do servidor.
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {hashAdminPassword,normalizeAdminEmail} from '../server/src/adminPasswordAuth.mjs';
import {buildPostgresPoolConfig} from '../server/src/db/postgresOrderStore.mjs';
import {installSchema} from './migrate-postgres.mjs';
import {verifyMigrationsDirectory} from './verify-migrations-order.mjs';
import {Argon4PizzeriaEngine,createInitialSeedState} from '../server/src/domain/argon4Engine.mjs';

const cmd=process.argv[2];
const ensure=(value,code)=>{if(!value)throw Error('ARGON28_'+code);};
async function run(){
  ensure(['inspect','install','verify','seed','staff'].includes(cmd),'COMMAND');
  const url=new URL(process.env.DATABASE_URL);
  const env=process.env;
  ensure(url.hostname===env.PROJECT_HOST && decodeURIComponent(url.pathname.slice(1))===env.PROJECT_DB &&
    !url.search && !url.hash && url.username && env.DATABASE_DRIVER==='postgres','TARGET_MISMATCH');
  const local=url.hostname==='127.0.0.1';
  if (!local){
    ensure((url.port||'5432')==='5432' && env.PG_SSL_REJECT_UNAUTHORIZED!=='false','SESSION_TLS');
    const ref=env.CARDAPIO_PROJECT_REF;
    ensure(/^[a-z0-9]{20}$/.test(ref||'') &&
      (url.hostname==='db.'+ref+'.supabase.co'||(url.hostname.endsWith('.pooler.supabase.com') &&
      decodeURIComponent(url.username).endsWith('.'+ref))),'PROJECT_REF');
  }
  const pool=new pg.Pool(buildPostgresPoolConfig({max:3}));
  const client=await pool.connect();
  try{
    const {rows:[state]}=await client.query(`SELECT current_database() db,
      current_setting('server_version') version,
      EXISTS(SELECT FROM pg_namespace WHERE nspname='auth') auth,
      EXISTS(SELECT FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl) tls,
      (SELECT count(*)::int FROM pg_class WHERE relnamespace='public'::regnamespace
       AND relkind IN ('r','p','v','m','S','f') AND NOT EXISTS (
         SELECT FROM pg_depend WHERE classid='pg_class'::regclass AND objid=pg_class.oid AND deptype='e')) objects,
      to_regclass('public.establishments') IS NOT NULL installed`);
    ensure(state.db===env.PROJECT_DB && (local||state.tls),'TARGET_TLS');
    console.log('Inspeção',state,'Migrações',verifyMigrationsDirectory().count);
    if(cmd==='inspect')return;
    if(cmd!=='verify')ensure(env.CARDAPIO_CONFIRM==='CARDAPIO_DIGITAL','CONFIRM');
    if(cmd==='install'){
      ensure(env.NODE_ENV!=='production' && state.objects===0,'EMPTY_STAGING_REQUIRED');
      ensure(state.auth || local,'AUTH_PREREQUISITES');
      await installSchema(pool);
    }else ensure(state.installed,'NOT_INSTALLED');
    await client.query(await readFile(new URL('./verify_staging_pg.sql',import.meta.url),'utf8'));
    const {rows:[checks]}=await client.query(`SELECT
      EXISTS(SELECT FROM pg_policies WHERE tablename='store_settings' AND schemaname='public'
       AND policyname='rls_public_storefront_columns') storefront,
      EXISTS(SELECT FROM information_schema.columns WHERE table_schema='public' AND table_name='orders'
       AND column_name='customer_snapshot' AND data_type='jsonb') snapshot,
      NOT EXISTS(SELECT FROM pg_class WHERE relnamespace='public'::regnamespace
       AND relkind IN ('r','p') AND NOT relrowsecurity AND
       (has_table_privilege('anon',oid,'SELECT') OR has_table_privilege('authenticated',oid,'SELECT'))) protected,
      (SELECT count(*)::int FROM establishments) stores,
      (SELECT count(*)::int FROM orders WHERE NOT EXISTS (SELECT FROM order_items i WHERE i.order_id=orders.id)
        OR NOT EXISTS (SELECT FROM payments p WHERE p.order_id=orders.id AND p.amount_cents=orders.total_cents)) broken`);
    console.log('Verificação',checks);
    ensure(checks.storefront && checks.snapshot && checks.protected && !checks.broken && checks.stores<=1,'INTEGRITY');
    if(cmd==='seed'){
      ensure(!checks.stores && env.NODE_ENV==='production','NEW_STORE_PRODUCTION_DEFAULTS');
      const seed=createInitialSeedState();
      seed.establishment.is_open_override=false;
      const engine=new Argon4PizzeriaEngine(seed,{databaseDriver:'postgres'});
      try{
        await engine.init();
        ensure(!engine.isOpen() && !engine.state.settings.pix_enabled && !engine.state.settings.whatsapp_cloud_enabled,'INITIAL_STATE');
        console.log('Catálogo criado. Loja fechada, Pix e WhatsApp desativados.');
      }finally{await engine.close();}
    }
    if(cmd==='staff'){
      ensure(checks.stores===1,'STORE_REQUIRED');
      const role=env.STAFF_ROLE,email=normalizeAdminEmail(env.STAFF_EMAIL);
      ensure(['establishment_admin','kitchen_operator'].includes(role) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),'ACCOUNT');
      ensure(!process.stdin.isTTY,'USE_HIDDEN_INPUT');
      let pass=''; for await(const part of process.stdin)pass+=part;
      pass=pass.trim();ensure(pass.length>=16 && pass.length<=128,'PASSWORD_LENGTH');
      const auth=hashAdminPassword(pass);
      const name=String(env.STAFF_NAME||'').trim();ensure(name.length>=2 && name.length<=80,'NAME');
      const r=await client.query(`INSERT INTO public.admin_users
        (id,external_id,establishment_id,email,full_name,display_name,role,password_hash,password_salt,is_active)
        SELECT $1,$2,id,$3,$4,$4,$5,$6,$7,true FROM public.establishments ON CONFLICT(email) DO NOTHING`,
        [randomUUID(),'adm-'+randomUUID(),email,name,role,auth.password_hash,auth.password_salt]);
      ensure(r.rowCount===1,'ACCOUNT_EXISTS');
      console.log('Conta individual criada',role);
    }
  }finally{client.release();await pool.end();}
}
run().catch(e=>{
  console.error(/^ARGON28_[A-Z_]+$/.test(e.message)?e.message:'ARGON28_FAILED '+(e.code||'CHECK_DATABASE_AND_CONFIG'));
  process.exitCode=1;
});
