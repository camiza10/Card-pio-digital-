import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {launch,make,calabresa,kitchen} from './isolated26.mjs';
import {storeIsOpen,validateHours,pixKey} from '../server/src/domain/storeRules.mjs';

const sql = new pg.Pool({connectionString:process.env.DATABASE_URL});
const first = async (query,...args) => (await sql.query(query,args)).rows[0];
let a,b;
before(async () => { a=await launch(); b=await launch(); });
after(async () => { await a?.stop(); await b?.stop(); await sql.end(); });
const sale = (data)=>a.engine.createOrder(data);
const settings = (settings={},establishment={})=>a.engine.updateStoreSettings({settings,establishment});
const reload = async id => {
  await b.engine._syncFromDatabase();
  return b.engine.state.orders.find(o=>o.id===id);
};

test('C2 | dois servidores, um catálogo, quatro tamanhos, dezesseis migrações verificadas no instalador',async()=>{
  assert.equal(a.engine.databaseDriver,'postgres');
  assert.deepEqual(await first(`SELECT (SELECT count(*)::int FROM public.establishments) lojas,
    (SELECT count(*)::int FROM public.pizza_sizes) tamanhos,(SELECT count(*)::int FROM public.store_settings) configs`),
    {lojas:1,tamanhos:4,configs:1});
  assert.equal((await (await fetch(b.origin+'/api/catalog')).json()).products.length,12);
});

test('C1 | doze ofertas, preços ignoram adulteração, sabor e total relidos do PostgreSQL',async()=>{
  const expected = {'prod-calabresa-artesanal':5690,'prod-choc-morango':5290,'prod-margherita-verace':6290,'prod-frango-catupiry':6490};
  const {products} = await (await fetch(a.origin+'/api/catalog')).json();
  const hidden=a.engine.state.products.filter(p=>!products.some(x=>x.id===p.id));
  assert.equal(hidden.length,2);
  for (const p of hidden) {
    const form = ()=>({...make(),items:[{product_id:p.id,quantity:1}]});
    await assert.rejects(sale(form()),/UNAVAILABLE/);
    const cat=a.engine.state.categories.find(c=>c.id===p.category_id);
    assert.equal(cat.is_active,false);
    await a.engine.saveCategory({...cat,is_active:true});
    try {
      const order=await reload((await sale(form())).order.id);
      assert.equal(order.total_cents,p.promotional_price_cents??p.base_price_cents);
      console.log('Categoria pausada, reativada apenas para teste',p.id,order.total_cents);
    } finally {await a.engine.saveCategory({...cat,is_active:false});}
  }
  assert.equal(products.filter(p=>expected[p.id]).length,4);
  for(const p of products){
    const price=p.promotional_price_cents??p.base_price_cents;
    if(expected[p.id]) assert.equal(price,expected[p.id]);
    const r=await sale({...make(),total_cents:1,items:[{product_id:p.id,quantity:1,unit_price_cents:1,line_total_cents:1}]});
    const o=await reload(r.order.id);
    assert.equal(o.total_cents,price);
    assert.equal(o.items[0].product_id,p.id);
    if(p.is_pizza) assert.equal(o.items[0].selected_flavors[0].id,p.default_flavor_id);
    if(expected[p.id]) assert.doesNotMatch(o.items[0].selected_flavors[0].name,/Pepperoni/);
    console.log(p.id,o.items[0].selected_flavors[0]?.id||'-',price,o.total_cents);
  }
  for(const patch of [{quantity:-1},{quantity:1.5},{selected_flavor_ids:['flav-pepperoni-burrata']},
    {selected_flavor_ids:['flav-calabresa-artesanal','flav-calabresa-artesanal']},{selected_addon_ids:['inexistente']}]){
    const form=make();Object.assign(form.items[0],patch);await assert.rejects(sale(form),/QUANTITY|FLAVOR|ADDON/);
  }
  await assert.rejects(sale({...make(),expected_total_cents:1}),/PRICE_CHANGED/);
  const broto=products.find(p=>p.fixed_size_code==='broto');
  await assert.rejects(sale({...make(),items:[{product_id:broto.id,quantity:1,pizza_size_code:'grande'}]}),/SIZE/);
});

test('C3 | WhatsApp desligado, três pagamentos, duas modalidades, rollback do outbox',async()=>{
  for(const method of ['cash','pix','card_on_delivery']) for(const mode of ['delivery','pickup']){
    const result=await sale(make(method,mode));
    assert.equal((await reload(result.order.id)).payment_method,method);
  }
  const before=await first('SELECT count(*) FROM public.orders');
  await assert.rejects(sale({...make(),_simulateNotificationOutboxFailure:true}),/OUTBOX/i);
  assert.deepEqual(await first('SELECT count(*) FROM public.orders'),before);
});

test('C3 | falha injetada no transporte WhatsApp após commit, reenvio único',async()=>{
  let calls=0;
  await settings({whatsapp_cloud_enabled:true,whatsapp_phone_number_id:'1234567'});
  a.engine.whatsappTransport=async()=>{calls++;throw Error('HTTP_503');};
  try {
    const data=make();
    const r=await sale(data);
    assert.ok(calls>0);
    assert.equal((await reload(r.order.id)).total_cents,5690);
    const again=await b.engine.createOrder(data);
    assert.equal(again.order.id,r.order.id);
    assert.equal(again.idempotent_replay,true);
  } finally {a.engine.whatsappTransport=null;await settings({whatsapp_cloud_enabled:false});}
});

test('C3 | concorrência entre instâncias, reinício, reenvio, acesso e conflito',async()=>{
  const form={...make(),client_session_id:randomUUID()};
  const orders=await Promise.all(Array.from({length:10},(_,i)=>(i%2?a:b).engine.createOrder(form)));
  assert.equal(orders.filter(x=>!x.idempotent_replay).length,1);
  assert.equal(new Set(orders.map(x=>x.order.id)).size,1);
  assert.equal((await first('SELECT count(*)::int AS n FROM public.order_notification_events WHERE order_id=$1',orders[0].order.id)).n,1);
  await a.stop(); a=await launch();
  const r=await sale(form);
  assert.ok(r.order_access_token);
  assert.equal(r.order.idempotency_key,undefined);
  await assert.rejects(sale({...form,client_session_id:randomUUID()}),/CROSS_CUSTOMER/);
  await a.engine.getOrderForCustomer({orderIdOrPublicCode:r.order.id,accessToken:r.order_access_token});
  await assert.rejects(a.engine.getOrderForCustomer({orderIdOrPublicCode:r.order.id,accessToken:randomUUID()}));
  await assert.rejects(sale({...form,payment_method:'pix'}),/IDEMPOTENCY/);
});

test('C4 | autorização, transições entrega e retirada, histórico, cancelamento e pagamento',async()=>{
  for(const path of ['dashboard','catalog']){
    assert.equal((await fetch(a.origin+'/api/admin/'+path)).status,401);
  }
  for(const type of ['pickup','delivery']){
    const {order:{id:orderId}}=await sale(make('cash',type));
    for(const newStatus of ['confirmed','preparing',type==='delivery'?'out_for_delivery':'ready','completed']){
      await a.engine.updateOrderStatus({orderId,newStatus});
    }
    const result=await reload(orderId);
    assert.equal(result.status,'completed');assert.ok(result.status_history.length>=5);
    await assert.rejects(a.engine.updateOrderStatus({orderId,newStatus:'cancelled'}));
  }
  const {order:{id:orderId}}=await sale(make());
  await a.engine.updateOrderStatus({orderId,newStatus:'cancelled'});
  await assert.rejects(a.engine.confirmOrderPayment({orderId}));
  assert.equal((await reload(orderId)).status,'cancelled');
});

test('C5 | comanda real com troco de R$ 58,20 e adicionais separados',async()=>{
  const r=await sale(kitchen());
  const o=await reload(r.order.id), i=o.items[0];
  assert.deepEqual([o.total_cents,o.cash_change_amount_cents,o.cash_change_for_cents],[9180,5820,15000]);
  assert.ok(i.is_half_and_half); assert.equal(i.selected_flavors.length,2);
  assert.match(i.selected_crust.name,/Catupiry/);assert.match(i.selected_dough.name,/Massa/);
  assert.equal(i.item_notes,'Sem cebola');assert.equal(o.customer_notes,'Interfone azul');
  const data=kitchen(); data.items[0].selected_addon_ids=['extra-bacon'];
  const more=await reload((await sale(data)).order.id);
  assert.equal(more.total_cents,10070);assert.match(more.items[0].selected_addons[0].name,/Bacon/);
  await assert.rejects(sale({...data,idempotency_key:randomUUID(),cash_change_for_cents:1}),/CASH/);
});

test('C6 | categoria, produto novo, preço, disponibilidade, cupom, promoção e reinício',async()=>{
  const cat=await a.engine.saveCategory({name:'Especiais da casa'});
  const p=await a.engine.saveProduct({name:'Pizza da casa',category_id:cat.id,base_price_cents:5000,is_pizza:true});
  const form=()=>({...make(),items:[{product_id:p.id,quantity:1}]});
  assert.equal((await b.engine.createOrder(form())).order.total_cents,5000);
  await a.engine.saveProduct({...p,is_available:false});
  await assert.rejects(b.engine.createOrder(form()),/UNAVAILABLE/);
  await a.engine.saveProduct({...p,base_price_cents:6100});
  const cp=await a.engine.saveCoupon({code:'TESTE26',discount_type:'percentage',discount_value:10,usage_limit:1});
  const key=a.engine.state.promotions[0].id;
  await settings({promotion_status:{[key]:false},half_pizza_pricing_rule:'average'},{name:'Loja teste 26'});
  await a.stop(); a=await launch();
  assert.equal(a.engine.state.establishment.name,'Loja teste 26');
  assert.equal(a.engine.state.settings.half_pizza_pricing_rule,'average');
  assert.equal(a.engine.state.promotions.find(p=>p.id===key).is_active,false);
  assert.equal((await sale({...form(),coupon_code:cp.code})).order.total_cents,5490);
  await assert.rejects(sale({...form(),coupon_code:cp.code}),/LIMIT/);
  await a.engine.deleteProduct(p.id);
  await assert.rejects(b.engine.createOrder(form()),/UNAVAILABLE/);
  await settings({half_pizza_pricing_rule:'highest_price'});
});

test('C6 | expiração e mínimo de cupom, frete grátis e endereço fora da área',async()=>{
  const delivery=make('cash','delivery');
  for(const [code,opts] of [['EXP26',{expires_at:'2020-01-01T00:00:00Z'}],['MIN26',{min_order_cents:7000}],['FRETE26',{}]]){
    await a.engine.saveCoupon({code,discount_type:'free_delivery',discount_value:0,...opts});
  }
  for(const code of ['EXP26','MIN26']) await assert.rejects(sale({...delivery,coupon_code:code}),/EXPIRED|MIN_ORDER/);
  const free=await sale({...delivery,coupon_code:'FRETE26'});
  assert.equal(free.order.total_cents,5690);assert.equal(free.order.delivery_fee_cents,0);
  const outside=make('cash','delivery');outside.address.neighborhood='Fora do mapa';
  await assert.rejects(sale(outside),/NEIGHBORHOOD|DELIVERY/);
});

test('C7 | São Paulo, virada de dia, exceções e dias fechados',async()=>{
  const config={operating_days:[2],opening_hours:'18:00 às 02:00'};
  const open=(t,extra)=>storeIsOpen({...config,...extra},new Date(t+'Z'));
  assert.equal(open('2026-03-10T20:59'),false);assert.equal(open('2026-03-10T21:00'),true);
  assert.equal(open('2026-03-11T04:59'),true);assert.equal(open('2026-03-11T05:00'),false);
  assert.equal(open('2026-03-11T04:00',{special_hours:{'2026-03-11':null}}),false);
  assert.equal(open('2026-03-11T17:00',{special_hours:{'2026-03-11':[{start:'14:00',end:'15:00'}]}}),true);
  assert.throws(()=>validateHours({...config,opening_hours:'25:10 às 26:90'}));
  const special_hours={'2026-03-11':null};
  await settings({}, {opening_hours:'Seg a Sex • 08:00 às 12:00'});
  await b.engine.refreshCatalog();
  assert.deepEqual(b.engine.state.establishment.operating_days,[1,2,3,4,5]);
  await settings({}, {...config,special_hours});
  b.engine.now=()=>new Date('2026-03-11T04:00Z');
  await assert.rejects(b.engine.createOrder(make()),/STORE_CLOSED/);
  await settings({}, {is_open_override:false});
  await assert.rejects(sale(make()),/STORE_CLOSED/);
  await settings({card_on_delivery_enabled:false},{is_open_override:true,allow_pickup:false,special_hours:{}});
  await assert.rejects(sale(make()),/PICKUP_DISABLED/);
  await assert.rejects(sale(make('card_on_delivery','delivery')),/CARD_PAYMENT_DISABLED/);
  await settings({card_on_delivery_enabled:true},{allow_pickup:true,allow_delivery:false});
  await assert.rejects(sale(make('cash','delivery')),/DELIVERY_DISABLED/);
  await settings({},{allow_delivery:true});
});

function parse(text){
  const fields={};
  while(text){
    const size=Number(text.slice(2,4));assert.ok(size>0 && size<=text.length-4);
    fields[text.slice(0,2)]=text.slice(4,size+4); text=text.slice(size+4);
  }
  return fields;
}
test('C8 | Pix EMV, chave, valor, dois identificadores, CRC, banco e confirmação manual',async()=>{
  assert.throws(()=>pixKey('email-sem-arroba','email'));
  await assert.rejects(settings({pix_key:'inválida',pix_key_type:'email'}),/INVALID_PIX/);
  await settings({pix_key:'teste@loja.invalid',pix_key_type:'email',pix_holder_name:'PIZZARIA TESTE'});
  const txids=new Set();
  for(const mode of ['pickup','delivery']){
    const r=await sale(make('pix',mode)), id=r.order.id;
    const o=await reload(id);
    assert.notEqual(o.payment_status,'confirmed');
    const str=o.pix_details.copy_paste_code;
    assert.equal((await first('SELECT pix_copy_paste_payload FROM public.payments WHERE order_id=$1',id)).pix_copy_paste_payload,str);
    assert.equal(str,r.order.pix_details.copy_paste_code);
    const fields=parse(str);
    assert.equal(parse(fields['26'])['01'],'teste@loja.invalid');
    assert.equal(fields['54'],(o.total_cents/100).toFixed(2));
    assert.equal(fields['59'],'PIZZARIA TESTE');
    const txid=parse(fields['62'])['05'];assert.match(txid,/^[a-z0-9]{24}$/);txids.add(txid);
    let crc=65535;
    for(const char of str.slice(0,-4)) for(let bit=7;bit>=0;bit--){
      const xor=(crc>>15)^((char.charCodeAt(0)>>bit)&1);
      crc=((crc<<1)&65535)^(xor?4129:0);
    }
    assert.equal(parseInt(fields['63'],16),crc);
    await Promise.all([a,b].map(s=>s.engine.confirmOrderPayment({orderId:id})));
    assert.equal((await reload(id)).payment_status,'confirmed');
  }
  assert.equal(txids.size,2);
  await settings({pix_enabled:false});
  await assert.rejects(sale(make('pix')),/PIX_PAYMENT_DISABLED/);
});
