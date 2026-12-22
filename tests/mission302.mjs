import { test } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { email, password, launch, make } from './isolated26.mjs';
import { supabaseTls, verifySupabaseRoot } from '../server/src/db/supabaseTls.mjs';
import { buildPostgresPoolConfig, postgresApplicationName } from '../server/src/db/postgresOrderStore.mjs';
import { createArgon4HttpServer } from "../server/src/index.mjs";
import { createFunctionHandler, checkDeployment } from '../server/src/vercelRuntime.mjs';

const localCA = readFileSync(process.env.LOCAL_TEST_ROOT,'utf8');
const ref = 'abcdefghijklmnopqrst';
const uri = `postgresql://app.${ref}:${randomBytes(16).toString('hex')}@aws-0-example.pooler.supabase.com:5432/postgres`;
const config = (connectionString=uri, options={}) => buildPostgresPoolConfig({connectionString,...options});

test('M30.2 • raiz oficial íntegra e idêntica no pacote Node e na configuração Vercel',async()=>{
  const tls = supabaseTls();
  const cert = new X509Certificate(tls.ca);
  assert.ok(cert.ca && cert.subject.includes('Supabase Root 2021 CA'));
  assert.equal(tls.rejectUnauthorized,true);
  const packaged = await import('../dist/server/src/db/supabaseTls.mjs');
  assert.deepEqual(packaged.supabaseTls(),tls);
  const settings = JSON.parse(readFileSync('vercel.json','utf8'));
  assert.equal(settings.outputDirectory,'public');
  assert.equal(settings.functions['api/backend.mjs'].includeFiles,'server/src/db/certs/prod-ca-2021.crt');
  assert.equal(typeof (await import('../dist/api/backend.mjs')).default,'function');
});

test('M30.2 • certificado inválido, vencido, diferente ou concatenado é recusado',()=>{
  for (const input of ['',localCA, supabaseTls().ca+localCA]) {
    assert.throws(()=>verifySupabaseRoot(input),/CA_INVALID/);
  }
  assert.throws(()=>verifySupabaseRoot(supabaseTls().ca,Date.UTC(2032,1,1)),/CA_INVALID/);
});

test('M30.2 • pg recebe CA e validação ativa para sessão e conexão direta sem substituir a raiz por URL',()=>{
  for(const target of [uri,uri.replace('aws-0-example.pooler.supabase.com','db.'+ref+'.supabase.co')]){
    const client = new pg.Client(config(target));
    assert.deepEqual(client.ssl,supabaseTls());
    assert.equal(client.port,5432);
  }
  for(const target of [uri+'?sslmode=require',uri+'?sslrootcert=ignored',uri.replace(':5432/',':6543/')]){
    assert.throws(()=>config(target),/UNSAFE_TLS/);
  }
  assert.throws(()=>config(uri,{ssl:false}),/UNSAFE_TLS/);
  assert.throws(()=>config(uri,{ssl:{ca:localCA}}),/UNSAFE_TLS/);
});

test('M30.2 • PostgreSQL TLS real recusa cadeia alheia e aceita a CA correspondente em loopback',async()=>{
  const bad = new pg.Client(config(process.env.DATABASE_URL,{ssl:supabaseTls()}));
  try {
    await assert.rejects(bad.connect(),error=>{
      console.log('TLS_CA_RECUSADA',error.code);
      return ['SELF_SIGNED_CERT_IN_CHAIN','UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(error.code);
    });
  } finally { await bad.end(); }
  const good = new pg.Client(config(process.env.DATABASE_URL,{ssl:{...supabaseTls(),ca:localCA}}));
  try {
    await good.connect();
    assert.equal(good.connection.stream.authorized,true);
    const {rows:[row]} = await good.query('SELECT ssl,version FROM pg_stat_ssl WHERE pid=pg_backend_pid()');
    assert.equal(row.ssl,true);
    console.log('TLS_PG_LOCAL_OK',row.version);
  } finally {await good.end();}
});

test('M30.2 • publicação rejeita projeto de terceiros e WhatsApp habilitado',()=>{
  const env = {...process.env,NODE_ENV:'production',CARDAPIO_PROJECT_REF:ref,DATABASE_URL:uri};
  assert.throws(()=>checkDeployment(env),/WRONG_TARGET/);
  assert.throws(()=>checkDeployment({...env,WHATSAPP_CLOUD_ENABLED:'true'}),/WHATSAPP_DISABLED_REQUIRED/);
});

async function serve(handler, run) {
  const web = createServer(handler);
  await new Promise(ok=>web.listen(0,'127.0.0.1',ok));
  try { await run('http://127.0.0.1:'+web.address().port); }
  finally {
    web.closeAllConnections();
    await new Promise(resolve=>web.close(resolve));
  }
}

test('M30.2 • falha de inicialização retorna 503 sem encerrar o processo nem mostrar segredo e permite retomada',async()=>{
  let attempt=0;
  const app = await launch();
  try {
    const handler = createFunctionHandler(async()=>{
      if (++attempt===1) throw Error(password);
      return app.server;
    });
    await serve(handler, async url=>{
      for(let i=0;i<2;i++){
        const response=await fetch(url+'/api/health');
        assert.equal(response.status,503);
        assert.deepEqual(await response.json(),{ok:false,status:'unavailable'});
      }
      assert.equal(attempt,1);
      await new Promise(resolve=>setTimeout(resolve,3100));
      assert.equal((await fetch(url+'/api/health')).status,200);
      assert.equal(attempt,2);
    });
  } finally {await app.stop();}
});

test('M30.2 • adaptador HTTP compartilha instância, login, sessão, cardápio, venda, SSE e painel PostgreSQL',async()=>{
  const app=await launch();
  let starts=0;
  try {
    await serve(createFunctionHandler(async()=>{starts++;return app.server;}),async url=>{
      const route=(path,options)=>fetch(url+'/api/'+path,options);
      const post=(path,body)=>route(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      const requests=await Promise.all(['catalog','health','admin/dashboard'].map(path=>route(path)));
      assert.equal(starts,1);
      assert.deepEqual(requests.slice(0,2).map(r=>r.status),[200,200]);
      assert.ok([401,403].includes(requests[2].status));
      const login=await post('admin/auth/login',{email,password});
      assert.equal(login.status,200);
      const headers={cookie:login.headers.get('set-cookie').split(';')[0]};
      const stream=await route('admin/orders/stream',{headers,signal:AbortSignal.timeout(6000)});
      assert.equal(stream.status,200);
      assert.match(stream.headers.get('content-type'),/text\/event-stream/);
      const body=make();
      const sale=await post('orders',body);
      assert.equal(sale.status,201);
      assert.equal((await post('orders',body)).status,200);
      const dashboard=await route('admin/dashboard',{headers});
      assert.equal(dashboard.status,200);
      assert.ok(JSON.stringify(await dashboard.json()).includes((await sale.json()).order.public_code));
      await stream.body.cancel();
      assert.equal(starts,1);
    });
  } finally {await app.stop();}
});

test('M30.2 • novas instâncias não alteram senha, perfil ou bloqueio de conta existente',async()=>{
  const app = await launch();
  const store = app.engine.dbStore;
  const account = {id:'owner-302',email:'owner302@teste.invalid',password,display_name:'Teste controlado',
    role:'kitchen_operator',establishment_id:app.engine.state.establishment.id};
  const boot = (user) => createArgon4HttpServer(app.engine,{
    bootstrapCreateOnly:true,bootstrapAdminUsers:[user],autoStartPushWorker:false
  })._ensureBootstrapAdmins();
  try {
    await Promise.all([boot(account),boot(account)]);
    const {user:first} = await store.getAdminUserByEmail(account.email);
    assert.ok(first?.is_active);
    await (await store._ensurePool()).query('UPDATE admin_users SET is_active=false WHERE email=$1',[account.email]);
    const replacement = {...account,role:'establishment_admin',password:randomBytes(24).toString('hex')};
    await boot(replacement);
    await store.upsertAdminUser({...first,password_hash:'test-only',is_active:true},{createOnly:true});
    const {user:last} = await store.getAdminUserByEmail(account.email);
    assert.ok(last.password_hash === first.password_hash);
    assert.equal(last.is_active,false);
    assert.equal(last.role,'kitchen_operator');
  } finally { await app.stop(); }
});

test('M30.2 • nome de conexão não registra links privados nem parâmetros',()=>{
  const appName = host => postgresApplicationName({VERCEL:'1',VERCEL_ENV:'production',VERCEL_PROJECT_PRODUCTION_URL:host});
  assert.equal(appName('cardapi0-example.vercel.app'),'argon4/cardapi0-example.vercel.app');
  for (const host of ['','https://example.invalid','cardapi0.vercel.app?x=1','name@cardapi0.vercel.app']){
    assert.equal(appName(host),'argon4-vercel');
  }
});

test('M30.2 • lote PostgreSQL real usa só uma sessão por instância Vercel e devolve a conexão ociosa',async()=>{
  const {attachDatabasePool}=await import('@vercel/functions');
  const initial=process.env.VERCEL;
  let options;
  try {
    process.env.VERCEL='1';
    options=config(process.env.DATABASE_URL,{max:10,idleTimeoutMillis:30000,ssl:{rejectUnauthorized:true,ca:localCA}});
  } finally {
    if (initial===undefined) delete process.env.VERCEL;
    else process.env.VERCEL=initial;
  }
  assert.equal(options.max,1);
  assert.equal(options.idleTimeoutMillis,1000);
  const pool=new pg.Pool(options);
  attachDatabasePool(pool);
  try {
    const queries=await Promise.all(Array.from({length:12},()=>pool.query('SELECT pg_backend_pid() AS pid')));
    assert.equal(new Set(queries.map(q=>q.rows[0].pid)).size,1);
    assert.equal(pool.waitingCount,0);
    for(let i=0;i<30 && pool.totalCount;i++) await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(pool.totalCount,0);
    const next=await pool.query('SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()');
    assert.equal(next.rows[0].ssl,true);
  } finally { await pool.end(); }
});
