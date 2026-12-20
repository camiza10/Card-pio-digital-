import {test,after,before} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHmac} from 'node:crypto';
import {PNG} from 'pngjs';
import jsQR from 'jsqr';
import pg from 'pg';
import {launch,make,kitchen,calabresa} from './isolated26.mjs';
import {issueAdminSessionToken,validateProductionConfig} from '../server/src/index.mjs';
import {pixKey} from '../server/src/domain/storeRules.mjs';

process.env.WHATSAPP_APP_SECRET=randomUUID()+randomUUID();
const sql=new pg.Pool({connectionString:process.env.DATABASE_URL,max:2});
const one=async (q,...args)=>(await sql.query(q,args)).rows[0];
let a,b;
const admin={Authorization:'Bearer '+process.env.ADMIN_API_TOKEN};
async function request(host,path,body,headers={},method=body?'POST':'GET'){
  const res=await fetch(host.origin+'/api/'+path,{
    method,body:JSON.stringify(body),headers:{'Content-Type':'application/json',...headers}
  });
  const value=await res.json();
  for(const secret of [process.env.ADMIN_API_TOKEN,process.env.SESSION_SECRET,process.env.WHATSAPP_APP_SECRET,process.env.DATABASE_URL]){
    assert.ok(!JSON.stringify(value).includes(secret),'Credencial no corpo da resposta');
  }
  return {status:res.status,value};
}
before(async()=>{a=await launch();b=await launch();});
after(async()=>{await a?.stop();await b?.stop();await sql.end();});

test('04 e 11 | catálogo, tamanhos, sabores, preços, massas, bordas e adicionais',async()=>{
  const {value:catalog}=await request(a,'admin/catalog',undefined,admin);
  assert.equal(catalog.products.length,14);
  const counts={};
  for(const key of ['categories','products','pizza_sizes','pizza_flavors','product_addons']){
    counts[key]=catalog[key].length;
    assert.equal(new Set(catalog[key].map(p=>p.id)).size,counts[key]);
  }
  const visible=(await request(a,'catalog')).value;
  assert.equal(visible.products.length,12);
  for(const p of catalog.products){
    const category=catalog.categories.find(c=>c.id===p.category_id);
    assert.ok(category);assert.equal(visible.products.some(x=>x.id===p.id),p.is_available&&category.is_active);
  }
  let checks=0;
  for(const size of catalog.pizza_sizes){
    for(const flavor of catalog.pizza_flavors){
      const price=flavor.prices_by_size_cents[size.code];
      assert.ok(Number.isInteger(price) && price>0);
      const half=flavor.id!=='flav-calabresa-artesanal';
      const item={product_id:calabresa,quantity:1,pizza_size_code:size.code,
        selected_flavor_ids:half?['flav-calabresa-artesanal',flavor.id]:[flavor.id]};
      const own=catalog.pizza_flavors.find(f=>f.id==='flav-calabresa-artesanal').prices_by_size_cents[size.code];
      if(half && size.max_flavors===1){
        assert.throws(()=>a.engine.calculateVerifiedItemPrice(item),/FLAVORS/);
      } else assert.equal(a.engine.calculateVerifiedItemPrice(item).line_total_cents,Math.max(own,price));
      checks++;
    }
  }
  for (const ad of catalog.product_addons){
    const item=make().items[0];
    if(ad.addon_group==='dough') item.selected_dough_id=ad.id;
    else if(ad.addon_group==='crust') item.selected_crust_id=ad.id;
    else item.selected_addon_ids=[ad.id];
    assert.equal(a.engine.calculateVerifiedItemPrice(item).line_total_cents,5690+ad.price_cents);
  }
  console.log(counts,checks,'pares sabor/tamanho incluindo combinações proibidas');
  const invented={...make(),total_cents:1,payment_status:'confirmed',status:'completed'};
  const r=await request(a,'orders',invented);
  assert.equal(r.status,201);assert.equal(r.value.order.total_cents,5690);
  assert.equal(r.value.order.payment_status,'pending');
  for(const d of [{quantity:-1},{quantity:0.5},{selected_addon_ids:['extra-bacon','extra-bacon']},{selected_flavor_ids:'x'}]){
    const form=make();Object.assign(form.items[0],d);assert.equal((await request(a,'orders',form)).status,400);
  }
  for(const zone of visible.settings.delivery_zones.filter(z=>z.active)){
    const r=await request(a,'cart/calculate',{items:make().items,neighborhood:zone.neighborhood,fulfillmentType:'delivery'});
    assert.equal(r.value.total_cents,5690+zone.fee_cents);
  }
  assert.equal((await request(a,'cart/calculate',{items:make().items,coupon_code:'SEM-CUPOM'})).status,400);
});

test('08 | decodificar o PNG, conferir CRC16, chave, valor e bloquear acesso e confirmação indevidos',async()=>{
  await a.engine.updateStoreSettings({settings:{pix_key:'recebimento@exemplo.invalid',pix_key_type:'email'}});
  const ids=new Set();
  for(const type of ['delivery','pickup']){
    const {value:r}=await request(a,'orders',make('pix',type));
    const id=r.order.id, path='orders/'+id+'/pix-qr';
    assert.equal(r.order.payment_status,'awaiting_pix');
    assert.equal((await request(b,path)).status,403);
    const auth={'X-Order-Access-Token':r.order_access_token};
    const qr=await request(b,path,undefined,auth);
    assert.equal(qr.status,200);
    const png=PNG.sync.read(Buffer.from(qr.value.png.split(',')[1],'base64'));
    const decoded=jsQR(new Uint8ClampedArray(png.data),png.width,png.height);
    assert.ok(decoded);
    const code=r.order.pix_details.copy_paste_code;
    assert.equal(decoded.data,code);
    assert.ok(code.includes('recebimento@exemplo.invalid'));
    assert.ok(code.includes((r.order.total_cents/100).toFixed(2)));
    const tx=code.match(/62280524([a-z0-9]{24})6304/)[1];ids.add(tx);
    let crc=65535;
    for(const ch of code.slice(0,-4))for(let i=7;i>=0;i--){
      const high=((crc>>15)^(ch.charCodeAt(0)>>i))&1;
      crc=((crc<<1)&65535)^(high?0x1021:0);
    }
    assert.equal(crc,parseInt(code.slice(-4),16));
    const pay='admin/orders/confirm-payment', kitchenSession=issueAdminSessionToken({
      secret:process.env.SESSION_SECRET,sub:'kitchen',role:'kitchen_operator',establishment_id:a.engine.state.establishment.id
    });
    assert.equal((await request(a,pay,{orderId:id})).status,401);
    const role={Authorization:'Bearer '+kitchenSession};
    assert.equal((await request(b,pay,{orderId:id},role)).status,403);
    assert.equal((await request(b,'admin/catalog',undefined,role)).status,403);
    assert.equal((await request(a,'orders/'+id,undefined,auth)).value.order.payment_status,'awaiting_pix');
    if(type==='delivery'){
      assert.equal((await request(a,pay,{orderId:id},admin)).status,200);
      assert.equal((await request(a,'orders/'+id,undefined,auth)).value.order.payment_status,'confirmed');
    }else{
      await a.engine.updateOrderStatus({orderId:id,newStatus:'cancelled'});
      assert.ok((await request(b,pay,{orderId:id},admin)).status>=400);
    }
    assert.equal((await request(b,path,undefined,auth)).status,409);
    console.log(type,r.order.total_cents,'QR decodificado igual ao código salvo, CRC conferido');
  }
  assert.equal(ids.size,2);
  for(const [key,type] of [['sem-arroba','email'],['+55','phone'],['abc','evp'],['00000000000','cpf']])assert.throws(()=>pixKey(key,type));
});

test('03 e 06 | concorrência de status, histórico e isolamento por perfil',async()=>{
  const {order:{id}}=await a.engine.createOrder(kitchen());
  await b.engine._syncFromDatabase();
  const results=await Promise.all([a,b].map(host=>request(host,'admin/orders/status',{orderId:id,newStatus:'confirmed'},admin,'PATCH')));
  assert.equal(results.filter(r=>r.status===200).length,1);
  assert.ok(results.some(r=>[400,409].includes(r.status)),JSON.stringify(results.map(r=>r.status)));
  assert.equal((await one("SELECT count(*)::int n FROM public.order_status_history WHERE order_id=$1 AND new_status='confirmed'",id)).n,1);
  // A instância perdedora ainda tem 'received' no cache. O banco já está em 'confirmed'.
  const other=results[0].status===200?b:a;
  const prep=await request(other,'admin/orders/status',{orderId:id,newStatus:'preparing'},admin,'PATCH');
  assert.equal(prep.status,200);
  assert.equal(prep.value.order.status,'preparing');
  console.log('Instância com leitura anterior avançou a partir do status gravado no PostgreSQL');
  assert.equal((await request(b,'admin/settings',{establishment:{is_open_override:false}})).status,401);
  assert.equal((await request(a,'admin/products',{name:'Produto inválido',category_id:'cat-tradicionais',base_price_cents:-5},admin)).status,400);
  const bad={id:"chave'inválida",name:'Categoria inválida'};
  assert.equal((await request(a,'admin/categories',bad,admin)).status,400);
  const res=await request(a,'admin/settings',{establishment:{opening_hours:'25:55 às 29:50'}},admin,'PUT');
  assert.equal(res.status,400);
  assert.equal((await request(b,'catalog')).value.establishment.is_open,true);
});

test('15 | consentimento explícito, credenciais e atribuição só de origens reais',async()=>{
  assert.ok(!validateProductionConfig({NODE_ENV:'production',DATABASE_DRIVER:'postgres'}).ok);
  const publicView=(await request(a,'catalog')).value.settings;
  assert.equal(publicView.pix_key,undefined);
  for(const consent of [true,false,'false']){
    const {value:r}=await request(a,'orders',{...make(),attribution:{utm_source:'busca',gclid:'campanha27'},lgpd_consent:consent});
    assert.ok(r.persisted);
    const item=await one('SELECT gclid FROM public.campaign_attributions WHERE order_id=$1',r.order.id);
    assert.equal(item?.gclid,consent===true?'campanha27':undefined);
    assert.equal((await one("SELECT count(*)::int n FROM public.whatsapp_outbox WHERE order_id=$1 AND direction='to_customer'",r.order.id)).n,0);
  }
  const dash=(await request(b,'admin/dashboard',undefined,admin)).value;
  assert.ok(dash.campaign_attributions.some(r=>r.gclid==='campanha27'));
});

test('02 e 16 | fila persistente, reenvio entre instâncias, confirmação assinada e transporte incerto',async()=>{
  const {value:sale}=await request(a,'orders',make());
  const orderId=sale.order.id;
  const outbox=async id=>one("SELECT * FROM public.whatsapp_outbox WHERE order_id=$1 AND direction='to_merchant'",id);
  const initial=await outbox(orderId);
  assert.equal(initial.status,'not_configured');
  const retry=(host,messageId,headers=admin)=>request(host,'admin/whatsapp/retry',{messageId},headers);
  assert.equal((await retry(a,initial.id,{})).status,401);
  assert.equal((await retry(a,initial.id)).status,400);
  await a.engine.updateStoreSettings({settings:{whatsapp_cloud_enabled:true,whatsapp_phone_number_id:'1234567'}});
  let calls=0;
  const provider='test.'+randomUUID();
  const transport=async()=>{calls++;return {messages:[{id:provider}]};};
  a.engine.whatsappTransport=b.engine.whatsappTransport=transport;
  const requests=await Promise.all([retry(a,initial.id),retry(b,initial.id)]);
  assert.ok(requests.some(r=>r.value.status==='sent'),JSON.stringify(requests));
  assert.equal(calls,1);assert.equal((await outbox(orderId)).attempt_count,1);
  assert.ok((await retry(b,initial.id)).status>=400);
  const webhook={entry:[{changes:[{value:{statuses:[{id:provider,status:'delivered'}]}}]}]};
  const notify=(signature)=>request(b,'webhooks/whatsapp',webhook,{'X-Hub-Signature-256':signature});
  assert.equal((await notify('inválida')).status,401);
  const signature='sha256='+createHmac('sha256',process.env.WHATSAPP_APP_SECRET).update(JSON.stringify(webhook)).digest('hex');
  assert.equal((await notify(signature)).status,200);
  assert.equal((await notify(signature)).value.deduplicated,true);
  assert.equal((await outbox(orderId)).status,'delivered');
  a.engine.whatsappTransport=async()=>({});
  const sale2=await a.engine.createOrder(make());
  const uncertain=await outbox(sale2.order.id);
  assert.equal(uncertain.status,'failed');assert.match(uncertain.last_error,/UNCERTAIN/);
  assert.equal((await retry(b,uncertain.id)).status,400);
  assert.equal(calls,1);
  await a.engine.updateStoreSettings({settings:{whatsapp_cloud_enabled:false}});
  console.log('Transporte de teste injetado. Uma chamada em dois reenvios. Nenhuma mensagem externa.');
});

test('15 e 16 | mesmo telefone, nomes e permissões do pedido após releitura e revogação',async()=>{
  const buy=async(name,opt)=>{
    const data=make();
    Object.assign(data.customer,{full_name:name,phone:'11900887766',whatsapp_opt_in:opt});
    const result=await request(a,'orders',data);
    assert.equal(result.status,201);
    return result.value.order.id;
  };
  const no=await buy('Compra Inicial','false');
  const yes=await buy('Outro Cliente',true);
  const lookup=async id=>(await b.engine.dbStore.getOrderByIdOrCode(id)).customer;
  assert.equal((await lookup(no)).full_name,'Compra Inicial');
  assert.equal((await lookup(no)).whatsapp_opt_in,false);
  assert.equal((await lookup(yes)).whatsapp_opt_in,true);
  await b.engine.updateOrderStatus({orderId:no,newStatus:'confirmed'});
  assert.equal((await one("SELECT count(*)::int n FROM public.whatsapp_outbox WHERE order_id=$1 AND direction='to_customer'",no)).n,0);
  await buy('Terceiro Pedido',false);
  assert.equal((await lookup(yes)).full_name,'Outro Cliente');
  assert.equal((await lookup(yes)).whatsapp_opt_in,false);
  assert.equal((await one('SELECT customer_snapshot FROM public.orders WHERE id=$1',yes)).customer_snapshot.whatsapp_opt_in,true);
});


test('04 e 06 | gravações por duas instâncias, preço bidirecional e exclusão com histórico',async()=>{
  const call=async(host,path,data,method='POST',expected=200)=>{
    const r=await request(host,'admin/'+path,data,admin,method);
    assert.equal(r.status,expected,path+' '+r.value.error);
    return r.value;
  };
  const catalog=async()=> (await request(b,'catalog')).value;
  const initial=await catalog();
  const p=initial.products.find(x=>x.id===calabresa);
  const f=initial.pizza_flavors.find(x=>x.id===p.default_flavor_id);
  await call(a,'pizza-flavors',{...f,prices_by_size_cents:{grande:5900}});
  const changed=(await catalog()).products.find(x=>x.id===calabresa);
  assert.equal(changed.base_price_cents,6290);
  assert.equal(changed.promotional_price_cents,5900);
  assert.equal((await b.engine.createOrder(make())).order.total_cents,5900);
  await call(b,'products',p);
  const price=await one("SELECT prices_by_size_cents FROM public.pizza_flavors WHERE external_id=$1",f.id);
  assert.equal(price.prices_by_size_cents.grande,5690);
  await call(a,'pizza-flavors',{...f,is_available:false});
  assert.equal((await catalog()).products.some(item=>item.id===calabresa),false);
  await call(a,'pizza-flavors',f);
  await call(a,'pizza-flavors',{...f,prices_by_size_cents:{grande:-1}},'POST',400);
  const size=initial.pizza_sizes.find(s=>s.code==='media');
  await call(b,'pizza-sizes',{...size,slices:7});
  assert.equal((await catalog()).pizza_sizes.find(s=>s.id===size.id).slices,7);
  await call(b,'pizza-sizes',size);
  const bacon=initial.product_addons.find(x=>x.id==='extra-bacon');
  await call(a,'addons',{...bacon,price_cents:850});
  const meal=make();meal.items[0].selected_addon_ids=[bacon.id];
  assert.equal((await b.engine.createOrder(meal)).order.total_cents,6540);
  await call(b,'addons',bacon);
  const cat=await call(a,'categories',{id:'cat-m27',name:'Linha 27'});
  const sorted=(await catalog()).categories.map(x=>x.id).reverse();
  await call(b,'categories/reorder',{ordered_ids:sorted},'PATCH');
  assert.deepEqual((await catalog()).categories.map(x=>x.id),sorted);
  await call(a,'categories/reorder',{ordered_ids:[cat.category.id,cat.category.id]},'PATCH',400);
  const product={id:'prod-test27',category_id:cat.category.id,name:'Kit 27',base_price_cents:6500,is_pizza:false};
  await call(b,'products',product);
  const old=(await a.engine.createOrder({...make(),items:[{product_id:product.id,quantity:1}]})).order;
  await call(a,'products/'+product.id,undefined,'DELETE');
  await call(b,'categories/'+cat.category.id,undefined,'DELETE');
  const now=await catalog();
  assert.ok(!now.products.some(x=>x.id===product.id)&&!now.categories.some(c=>c.id===cat.category.id));
  assert.equal((await b.engine.dbStore.getOrderByIdOrCode(old.id)).items[0].product_name,product.name);
  console.log('Preço do sabor → produto → venda, produto → preço no banco, pausa, tamanho, adicional, ordem, exclusão e histórico');
});

