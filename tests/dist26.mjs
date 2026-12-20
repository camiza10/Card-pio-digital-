// Ensaio em dois processos independentes usando só o dist e o PostgreSQL local.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import net from 'node:net';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {make} from './isolated26.mjs';

const probe=net.createServer().listen(0,'127.0.0.1');
await once(probe,'listening');
const port=probe.address().port;
await new Promise(resolve=>probe.close(resolve));
const url='http://127.0.0.1:'+port;
const call=(path,body,headers={},method=body?'POST':'GET')=>fetch(url+path,{method,
  headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
const update=async payload=>call('/api/admin/settings',payload,{Authorization:'Bearer '+process.env.ADMIN_API_TOKEN},'PUT');
const data={...make(),client_session_id:randomUUID()};
let id,token;
for (let run=1;run<=2;run++) {
  const child=spawn(process.execPath,['server/src/start.mjs'],{cwd:'dist',
    env:{...process.env,PORT:String(port),ARGON4_BIND_HOST:'127.0.0.1',NODE_ENV:'production'},stdio:'inherit'});
  console.log('Processo local',run,'PID',child.pid);
  try{
    let health;
    for(let attempt=0;attempt<60;attempt++){
      if(child.exitCode!==null) throw Error('Falha ao inicializar');
      try{health=await (await call('/api/health')).json();break;}catch{await sleep(100);}
    }
    assert.ok(health.ok);assert.equal(health.driver,'postgres');
    const api=await (await call('/api/catalog')).json();
    assert.equal(api.products.length,12);
    assert.equal(api.settings.pix_enabled,false);
    assert.equal((await call('/')).status,200);
    if(run===1){
      assert.equal((await update({settings:{pix_key:'000.000.000-00',pix_key_type:'cpf'}})).status,400);
      assert.equal((await update({establishment:{name:'Teste de reinício',is_open_override:true}})).status,200);
      const disabled=await call('/api/orders',make('pix'));
      assert.equal((await disabled.json()).error,'PIX_PAYMENT_DISABLED');
      const res=await call('/api/orders',data);
      assert.equal(res.status,201);
      const result=await res.json(); id=result.order.id;token=result.order_access_token;
      assert.equal(result.order.total_cents,5690);
      assert.ok(token);
      console.log('Health, interface, doze ofertas, chave inválida recusada, Pix desligado, venda HTTP 201');
    }else{
      assert.equal(api.establishment.name,'Teste de reinício');
      const res=await call('/api/orders',data);
      assert.equal(res.status,200);
      const result=await res.json();
      assert.equal(result.order.id,id);assert.equal(result.order_access_token,token);
      assert.equal(result.idempotent_replay,true);
      assert.equal((await call('/api/orders/'+id,undefined,{'X-Order-Access-Token':token})).status,200);
      assert.equal((await call('/api/orders',{...data,client_session_id:randomUUID()})).status,409);
      console.log('Reenvio HTTP 200, mesmo pedido e token, consulta autorizada, outra sessão HTTP 409');
    }
  }finally{
    if(child.exitCode===null){const exit=once(child,'exit');child.kill('SIGTERM');await exit;}
  }
}
console.log('DIST_RESTART_OK');
