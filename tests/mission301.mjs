import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { connectionTarget, inspectConnection, safeConnectionError } from '../server/src/db/connectionGuard.mjs';
import { Argon4PizzeriaEngine } from '../server/src/domain/argon4Engine.mjs';
import { PostgresOrderStore } from '../server/src/db/postgresOrderStore.mjs';
import './isolated26.mjs';

const ref = 'abcdefghijklmnopqrst';
const password = randomBytes(16).toString('hex');
const env = {DATABASE_DRIVER:'postgres', CARDAPIO_PROJECT_REF:ref,
  DATABASE_URL:`postgresql://app.${ref}:${password}%40%23@aws-1-test.pooler.supabase.com:5432/postgres`};
const probe = (override={}) => spawnSync(process.execPath,['scripts/check-connection.mjs'],{
  env:{...process.env,...override}, encoding:'utf8', timeout:15000
});

test('M30.1 • sessão IPv4 e endereço direto exigem o projeto correto',()=>{
  assert.equal(connectionTarget(env),'session');
  assert.equal(connectionTarget({...env,DATABASE_URL:`postgresql://app:${password}@db.${ref}.supabase.co/postgres`}),'direct');
  assert.throws(()=>connectionTarget({...env,PROJECT_HOST:'elsewhere.invalid'}),/WRONG_TARGET/);
  assert.throws(()=>connectionTarget({...env,CARDAPIO_PROJECT_REF:'z'.repeat(20)}),/WRONG_TARGET/);
  assert.throws(()=>connectionTarget({...env,CARDAPIO_PROJECT_REF:''}),/PROJECT_REF/);
  assert.throws(()=>connectionTarget({...env,DATABASE_DRIVER:'sqlite'}),/DRIVER/);
});

test('M30.1 • transação 6543, redirecionamento de host e TLS fraco recusados antes da rede',()=>{
  assert.throws(()=>connectionTarget({...env,PG_SSL_REJECT_UNAUTHORIZED:'false'}),/TLS_REQUIRED/);
  for(const url of [env.DATABASE_URL.replace(':5432/',':6543/'), env.DATABASE_URL+'?sslmode=disable',
    env.DATABASE_URL+'?host=other', env.DATABASE_URL.replace('com:', 'com.example.org:'),
    env.DATABASE_URL.replace('/postgres','/other')]){
    assert.throws(()=>connectionTarget({...env,DATABASE_URL:url}),/ARGON_DB_/);
  }
});

test('M30.1 • erros da sonda não imprimem dados de conexão',()=>{
  const result = probe({...env,PROJECT_DB:'wrong'});
  assert.equal(result.status,1);
  assert.equal(result.stderr.trim(),'ARGON_DB_WRONG_TARGET');
  assert.equal(result.stdout,'');
  assert.equal(safeConnectionError(Error(password)),'ARGON_DB_CONNECTION_FAILED');
  assert.equal(safeConnectionError({code:'ENETUNREACH'}),'ENETUNREACH');
});

test('M30.1 • PostgreSQL isolado permite diagnóstico sem criar loja e sem fallback de transporte',async()=>{
  const result = probe();
  assert.equal(result.status,0,result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.catalog,'empty_or_invisible');
  assert.equal(summary.tables,27);
  assert.equal(summary.rls,27);
  const store = new PostgresOrderStore({max:1});
  try {
    const pool = await store._ensurePool();
    await assert.rejects(inspectConnection(pool,'session'),/TLS_REQUIRED/);
    assert.equal((await pool.query('SELECT count(*)::int n FROM establishments')).rows[0].n,0);
  } finally {await store.close();}
});

test('M30.1 • inicialização sem seed bloqueia catálogo vazio, depois preserva a loja existente',async()=>{
  const create = (allowAutomaticSeed) => new Argon4PizzeriaEngine(undefined,{
    databaseDriver:'postgres', skipInitialSync:true, allowAutomaticSeed
  });
  const empty = create(false);
  try {await assert.rejects(empty.init(),/CATALOG_REQUIRED/);} finally {await empty.close();}
  assert.equal(JSON.parse(probe().stdout).catalog,'empty_or_invisible');
  const seed = create(true);
  let id;
  try {await seed.init();id = seed.state.establishment.id;} finally {await seed.close();}
  const existing = create(false);
  try {
    await existing.init();
    assert.equal(existing.state.establishment.id,id);
    assert.equal(JSON.parse(probe().stdout).catalog,'visible');
  } finally {await existing.close();}
});
