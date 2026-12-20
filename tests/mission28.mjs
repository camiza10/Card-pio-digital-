import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {launch,make} from './isolated26.mjs';
import {generateVapidKeys} from '../server/src/webPushVapid.mjs';
import {buildPostgresPoolConfig} from '../server/src/db/postgresOrderStore.mjs';

const submit=async(s,body,route='orders',admin=false)=>{
  const response=await fetch(s.origin+'/api/'+route,{method:'POST',headers:{
    'Content-Type':'application/json',...(admin?{Authorization:'Bearer '+process.env.ADMIN_API_TOKEN}:{})
  },body:JSON.stringify(body)});
  return {status:response.status,data:await response.json()};
};
const row=async(s,q,...values)=>(await (await s.engine.dbStore._ensurePool()).query(q,values)).rows[0];
const eventually=async(fn)=>{
  for(let i=0;i<100;i++){if(await fn())return;await delay(50);}
  assert.fail('Tempo de recuperação excedido');
};
test('Configuração de produção bloqueia atalhos TLS em conexão remota',()=>{
  const nodeEnv=process.env.NODE_ENV;
  try{
    process.env.NODE_ENV='production';
    const remote='postgresql://database.invalid/example';
    assert.throws(()=>buildPostgresPoolConfig({connectionString:remote+'?sslmode=disable'}),/UNSAFE_TLS/);
    assert.equal(buildPostgresPoolConfig({connectionString:remote}).ssl.rejectUnauthorized,true);
  }finally{process.env.NODE_ENV=nodeEnv;}
});
test('72 vendas e reenvios cruzados em dois servidores sem painel',async()=>{
  const hosts=[await launch(),await launch()];
  try{
    const summary=async()=>row(hosts[0],"SELECT count(*)::int n,coalesce(sum(total_cents),0)::int total FROM public.orders");
    const initial=await summary();
    const ids=new Set();
    let total=0;
    for(const n of [6,12,18,36]){
      const elapsed=[];
      const wave=performance.now();
      const results=await Promise.all(Array.from({length:n},async(_,i)=>{
        const body=make(['cash','pix','card_on_delivery'][i%3],i%2?'delivery':'pickup');
        body.customer.phone='11900'+String(100000+n*100+i);
        const t=performance.now();
        const responses=await Promise.all([0,1].map(k=>submit(hosts[(k+i)%2],body)));
        elapsed.push(performance.now()-t);
        assert.deepEqual(responses.map(x=>x.status).sort(),[200,201]);
        assert.equal(responses[0].data.order.id,responses[1].data.order.id);
        assert.equal(responses[0].data.order.total_cents,i%2?6290:5690);
        return responses[0].data.order;
      }));
      for(const o of results){ids.add(o.id);total+=o.total_cents;}
      elapsed.sort((a,b)=>a-b);
      console.log(JSON.stringify({vendas:n,post:2*n,duracao_ms:Math.round(performance.now()-wave),p95_par_ms:Math.round(elapsed[Math.ceil(n*0.95)-1])}));
    }
    assert.equal(ids.size,72);
    assert.deepEqual(await summary(),{n:initial.n+72,total:initial.total+total});
    const stats=await row(hosts[1],`SELECT count(*)::int pedidos,
      (SELECT count(*)::int FROM order_items WHERE order_id=ANY($1::uuid[])) itens,
      (SELECT count(*)::int FROM payments WHERE order_id=ANY($1::uuid[])) pagamentos,
      (SELECT count(*)::int FROM order_notification_events WHERE order_id=ANY($2::text[])) eventos
      FROM orders WHERE id=ANY($1::uuid[])`,[...ids],[...ids]);
    assert.deepEqual(stats,{pedidos:72,itens:72,pagamentos:72,eventos:72});
    console.log({stats,total_centavos:total});
  } finally{await Promise.all(hosts.map(s=>s.stop()));}
});
test('PostgreSQL indisponível de verdade, recuperação do pool e repetição sem duplicar',async t=>{
  const {PG28_CTL:ctl,PG28_DATA:data}=process.env;
  if (!ctl||!data) return t.skip('Exige cluster local efêmero de scripts/test-isolated.sh');
  assert.match(data,/^\/tmp\/argon28\.[a-zA-Z0-9]+\/db$/);
  const s=await launch();
  const health=async()=> (await fetch(s.origin+'/api/health')).status;
  const old=make(),fresh=make();
  const control=(...args)=>execFileSync(ctl,['-D',data,'-w',...args],{stdio:'ignore',timeout:30000});
  try {
    assert.equal((await row(s,'show data_directory')).data_directory,data);
    const first=await submit(s,old);assert.equal(first.status,201);
    control('-m','fast','stop');
    try {
      assert.equal(await health(),503);
      const failed=await submit(s,fresh);
      assert.equal(failed.status,503,JSON.stringify(failed.data));
      assert.ok(!failed.data.persisted);
    } finally {control('-l',data+'/../server.log','-o','-h 127.0.0.1 -p '+new URL(process.env.DATABASE_URL).port+' -k '+data.slice(0,-3),'start');}
    await eventually(async()=>await health()===200);
    const again=await submit(s,old);
    assert.equal(again.data.order.id,first.data.order.id);
    assert.equal(again.status,200);
    assert.equal((await submit(s,fresh)).status,201);
    const result=await row(s,'SELECT count(*)::int n FROM orders WHERE idempotency_key IN ($1,$2)',old.idempotency_key,fresh.idempotency_key);
    assert.equal(result.n,2);
    console.log('Sem banco HTTP 503. Após retorno HTTP 200 para venda aceita e HTTP 201 para tentativa nova. Duas linhas.');
  } finally {await s.stop();}
});
test('PostgreSQL, inscrição expirada, retomada do worker e fencing sem Push externo',async()=>{
  const s=await launch();
  const endpoint='https://push.example.invalid/'+randomUUID(),key=generateVapidKeys();
  const sub={endpoint,keys:{p256dh:key.publicKey,auth:randomBytes(16).toString('base64url')}};
  const service=s.server._notificationService;
  let called=0;
  try {
    const register=async()=>submit(s,sub,'admin/push/subscribe',true);
    const registered=await register();assert.equal(registered.status,201,registered.data.error);
    assert.equal((await register()).data.subscription.id,registered.data.subscription.id);
    const body=make();
    const first=await submit(s,body);assert.equal(first.status,201);
    const id=first.data.order.id;
    const get=()=>row(s,"SELECT status,attempt_count,fencing_token FROM order_notification_events WHERE order_id=$1 AND target_subscription_id IS NOT NULL",id);
    const pending=await get();assert.ok(pending);
    const vapid=generateVapidKeys();
    Object.assign(service,{vapidPublicKey:vapid.publicKey,vapidPrivateKey:vapid.privateKey,vapidSubject:'mailto:teste@example.invalid',
      pushFetchImpl:async()=>{called++;return new Response('',{status:410});}});
    await service.processPendingPushNotifications();
    await eventually(async()=>!(await row(s,'SELECT is_active FROM push_subscriptions WHERE endpoint=$1',endpoint)).is_active);
    const done=await get();
    assert.equal(called,1);
    assert.ok(Number(done.fencing_token)>Number(pending.fencing_token));
    assert.equal((await submit(s,body)).status,200);
    assert.equal((await row(s,'SELECT count(*)::int n FROM orders WHERE id=$1',id)).n,1);
    assert.equal((await register()).status,201);
    assert.equal((await row(s,'SELECT count(*)::int n FROM push_subscriptions WHERE endpoint=$1 AND is_active',endpoint)).n,1);
    console.log('Transporte injetado HTTP 410, reativação no mesmo endpoint e venda preservada',done);
  } finally{await s.stop();}
});
