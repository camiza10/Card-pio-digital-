import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomUUID} from 'node:crypto';
import pg from 'pg';
import {launch,make} from './isolated26.mjs';
import {inboundEvent,brazilPhone} from '../server/src/domain/whatsappPolicy.mjs';

const env=process.env, pool=new pg.Pool({connectionString:env.DATABASE_URL,max:3});
const sql=async(q,...a)=>(await pool.query(q,a)).rows;
const request=globalThis.fetch;
const number='12345678',waba='98765432',sent=[],lookups=[];
let app,other,mode='APPROVED';
const customer=i=>'1190000010'+i;
const phone=i=>'55'+customer(i);
const sale=async(i,opt=true)=>{const f=make();Object.assign(f.customer,{phone:customer(i),whatsapp_opt_in:opt});return app.engine.createOrder(f);};
const event=(i,text='AUTORIZO PEDIDOS',seconds=3)=>({from:phone(i),type:'text',text:{body:text},
  id:'wamid.'+randomUUID(),timestamp:String(Math.floor(Date.now()/1000)-seconds)});
const webhook=async (messages,options={})=>{
  const body=JSON.stringify({entry:[{id:options.waba||waba,changes:[{field:'messages',value:{
    messaging_product:'whatsapp',metadata:{phone_number_id:options.number||number},messages,statuses:options.statuses||[]}}]}]});
  const signature='sha256='+createHmac('sha256',env.WHATSAPP_APP_SECRET).update(body).digest('hex');
  const res=await request(app.origin+'/api/webhooks/whatsapp',{method:'POST',headers:{
    'Content-Type':'application/json','X-Hub-Signature-256':options.invalid?'invalid':signature},body});
  return {code:res.status,data:await res.json()};
};
const out=async id=>(await sql("SELECT * FROM whatsapp_outbox WHERE order_id=$1 AND direction='to_customer'",id))[0];
before(async()=>{
  Object.assign(env,{WHATSAPP_APP_SECRET:randomUUID(),WHATSAPP_PHONE_NUMBER_ID:number,
    WHATSAPP_BUSINESS_ACCOUNT_ID:waba,WHATSAPP_POLICY_SECRET:randomUUID(),
    WHATSAPP_API_BASE_URL:'https://graph.facebook.com/v27.0',WHATSAPP_CLOUD_ENABLED:'false'});
  // Nenhum acesso à rede externa. O teste intercepta a fronteira HTTP do provedor.
  globalThis.fetch=async(input,init)=>{
    const u=new URL(input);
    if(u.hostname==='127.0.0.1')return request(input,init);
    assert.equal(u.origin,'https://graph.facebook.com');
    if(u.pathname.endsWith('/message_templates')){
      lookups.push(u.searchParams.get('name'));
      if(mode==='offline') throw Error('offline');
      return Response.json({data:[{language:'pt_BR',name:'recebido',category:mode==='marketing'?'MARKETING':'UTILITY',
        status:mode==='marketing'?'APPROVED':mode,components:[{type:'BODY',text:'Pedido {{1}} registrado.'}]}]});
    }
    assert.equal(u.pathname,'/v27.0/'+number+'/messages');
    sent.push(JSON.parse(init.body));
    if(mode==='timeout')throw new DOMException('timeout','AbortError');
    return Response.json({messages:[{id:'wamid.'+randomUUID()}]});
  };
  app=await launch({whatsappAccessToken:randomUUID()});
  await app.engine.updateStoreSettings({settings:{whatsapp_cloud_enabled:true,whatsapp_phone_number_id:number}});
  other=await launch({whatsappAccessToken:randomUUID()});
});
after(async()=>{globalThis.fetch=request;await app?.stop();await other?.stop();await pool.end();});

test('01 • Desativado por padrão e venda sem autorização do destinatário', async()=>{
  assert.equal(app.engine.whatsAppEnabled(),false);
  const off=await sale(0);
  assert.ok(off.persisted);assert.equal(sent.length,0);
  env.WHATSAPP_CLOUD_ENABLED='true';
  const s=await sale(1);
  assert.equal((await out(s.order.id)).status,'failed');
  assert.equal(sent.length,0);assert.equal(s.order.total_cents,5690);
});
test('02 • Assinatura, conta, número, tempo e deduplicação do evento',async()=>{
  const m=event(1);
  assert.equal((await webhook([m],{invalid:true})).code,401);
  await webhook([m],{number:'1111111'});await webhook([m],{waba:'2222222'});
  assert.equal(inboundEvent(event(1,'oi',-120)),null);
  assert.equal(inboundEvent(event(1,'oi',86400)),null);
  assert.equal(brazilPhone('abcd'),null);
  assert.equal((await sql("SELECT id FROM webhook_events_dedup WHERE provider='argon_inbound'")).length,0);
  assert.equal((await webhook([m])).code,200);
  assert.equal((await webhook([m])).data.deduplicated,true);
  const rows=await sql("SELECT * FROM webhook_events_dedup WHERE provider='argon_inbound'");
  assert.equal(rows.length,1);
  for(const privateValue of [m.id,m.from,m.text.body,env.WHATSAPP_POLICY_SECRET]) assert.ok(!JSON.stringify(rows).includes(privateValue));
});
test('03 • Janela aberta, opt-in da compra, número brasileiro e idempotência entre instâncias',async()=>{
  await webhook([event(2)]);
  await sale(2,false);
  const f=make();Object.assign(f.customer,{phone:customer(2),whatsapp_opt_in:true});
  const results=await Promise.all([app.engine.createOrder(f),other.engine.createOrder(f)]);
  assert.equal(results[0].order.id,results[1].order.id);
  assert.equal(sent.length,1);
  assert.equal(sent[0].type,'text');assert.equal(sent[0].to,phone(2));
  assert.equal((await out(results[0].order.id)).status,'sent');
});
test('04 • Revogação e retorno de status não abrem atendimento',async()=>{
  const count=sent.length;
  await webhook([event(3,'AUTORIZO PEDIDOS',10),event(3,'SAIR',2)]);
  await webhook([],{statuses:[{id:'wamid.'+randomUUID(),status:'read',timestamp:String(Math.floor(Date.now()/1000))}]});
  await sale(3);await webhook([event(4,'olá')]);await sale(4);
  assert.equal(sent.length,count);
});
test('05 • Fora de 24h só aceita modelo UTILITY, aprovado, idioma e parâmetro exatos',async()=>{
  const prior=sent.length;
  await webhook([event(5)]);
  await sql("UPDATE webhook_events_dedup SET event_timestamp=now()-interval '24 hours' WHERE provider='argon_inbound'");
  await sale(5);assert.equal(lookups.length,0);
  env.WHATSAPP_TEMPLATES_ENABLED='true';env.WHATSAPP_TEMPLATE_CUSTOMER_ORDER_RECEIVED='recebido';
  for(mode of ['PENDING','PAUSED','marketing','offline'])assert.ok((await sale(5)).persisted);
  assert.equal(sent.length,prior);
  mode='APPROVED';const sale5=await sale(5);
  assert.equal(sent.length,prior+1,JSON.stringify((await out(sale5.order.id))?.last_error));
  const msg=sent.at(-1);
  assert.equal(msg.type,'template');assert.equal(msg.template.language.code,'pt_BR');assert.ok(!msg.text);
  assert.equal(msg.template.components[0].parameters[0].text,sale5.order.public_code);
  assert.equal(lookups.length,5);
});
test('06 • Timeout incerto mantém venda e impede reenvio cego',async()=>{
  await webhook([event(6)]);
  mode='timeout';const res=await sale(6);mode='APPROVED';
  const msg=await out(res.order.id);
  assert.match(msg.last_error,/UNCERTAIN_DELIVERY_OUTCOME/);
  await assert.rejects(()=>other.engine.retryOrderMessage(msg.id,'*'),/INVALID_MESSAGE_RETRY/);
  assert.equal((await sql("SELECT id FROM orders WHERE id=$1",res.order.id)).length,1);
  assert.equal((await out(res.order.id)).attempt_count,1);
  const summary=await sql("SELECT event_status,count(*)::int FROM webhook_events_dedup WHERE provider='argon_policy' GROUP BY 1 ORDER BY 1");
  assert.ok(summary.some(x=>x.event_status==='template:recebido'));
  console.log('Decisões de política em PostgreSQL. Meta interceptada localmente.',summary);
});
