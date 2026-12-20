import {chromium} from 'playwright-core';
import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import {basename,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {hashAdminPassword} from '../server/src/adminPasswordAuth.mjs';
import assert from 'node:assert/strict';
import {launch,calabresa,email,password,make} from './isolated26.mjs';

const out=resolve(process.env.M26_OUTPUT||'data/visual28');
const assets=process.env.M26_ASSETS;
mkdirSync(out,{recursive:true});
const instance=await launch();
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_BIN||'/usr/bin/chromium',
  args:process.getuid?.()===0?['--no-sandbox']:[]});
const errors=[];
async function visit(width,height){
  const page=await browser.newPage({viewport:{width,height},isMobile:width<500,hasTouch:width<500,locale:'pt-BR'});
  page.setDefaultTimeout(18000);
  page.on('pageerror',err=>{console.error(err.message);errors.push(err.message);});
  page.on('response',r=>{if(r.status()>=400 && r.url().includes('/api/') && r.status()!==401)
    console.log('HTTP',r.status(),new URL(r.url()).pathname);});
  await page.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin===instance.origin)return route.continue();
    if(['cdn.tailwindcss.com','fonts.googleapis.com','fonts.gstatic.com'].includes(url.hostname)){
      if(!assets)return route.continue();
      const file=join(assets,basename(url.pathname));
      if(existsSync(file))return route.fulfill({path:file,contentType:url.hostname.startsWith('cdn.')?'application/javascript':
        url.hostname.includes('googleapis')?'text/css':'font/ttf'});
    }
    return route.abort();
  });
  await page.addInitScript(()=>localStorage.setItem('argon4_lgpd_consent_v1','false'));
  if(width===320){
    const cdp=await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:250,downloadThroughput:400000,uploadThroughput:90000});
    console.log('320 x 568, latência adicional 250 ms e limite de download 400 kB/s');
  }
  const got=page.waitForResponse(r=>r.url().endsWith('/api/catalog'));
  await page.goto(instance.origin,{waitUntil:'domcontentloaded'});
  const api=await (await got).json();
  await page.waitForFunction(()=>typeof db!=='undefined'&&db.establishment.is_open_override!==undefined);
  await page.evaluate(async()=>{await document.fonts.ready;});
  return {page,api};
}
async function login(page,{email,password}){
  await page.locator('#btnViewAdmin').click();
  await page.waitForResponse(r=>r.url().endsWith('/api/admin/auth/me'),{timeout:600}).catch(()=>{});
  await page.fill('#adminLoginEmail',email);await page.fill('#adminLoginPassword',password);
  await page.locator('#adminLoginForm').evaluate(el=>el.requestSubmit());
  await page.waitForFunction(()=>appState.adminAuthenticated && appState.adminSseSource?.readyState===1);
}


const {engine,origin}=instance;
const staff=[{email,password,role:'establishment_admin',display_name:'Administrador'}];
const api=async(data)=>{
  const res=await fetch(origin+'/api/orders',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  return {code:res.status,body:await res.json()};
};
const picture=(p,name)=>p.screenshot({path:join(out,name+'.png')});
const waitState=async(p,id,status)=>p.waitForFunction(({id,status})=>{
  const row=db.orders.find(o=>o.id===id);return row && (!status || row.status===status);
},{id,status});
async function action(p,id,status){
  const response=p.waitForResponse(r=>r.url().endsWith('/api/admin/orders/status'));
  await p.evaluate(({id,status})=>adminUpdateOrderStatus(id,status),{id,status});
  const r=await response;assert.equal(r.status(),200,(await r.json()).message);
  await waitState(p,id,status);
}
async function pay(p,id,pix=false){
  if(pix)p.once('dialog',d=>d.accept());
  const response=p.waitForResponse(r=>r.url().endsWith('/api/admin/orders/confirm-payment'));
  await p.evaluate(id=>adminConfirmPayment(id),id);assert.equal((await response).status(),200);
}
const setOpen=(p,value)=>p.evaluate(v=>saveAdminField('establishment','is_open_override',v),value);
async function prepare(p,i){
  await p.evaluate(id=>openProductModal(id),calabresa);
  if(i===0){
    const opts=p.getByRole('button',{name:/Tamanho, massa e adicionais/}).first();
    await p.waitForFunction(()=>document.querySelector('#customizerProductImage')?.naturalWidth>0);
    await p.locator('#customizerProductImage').evaluate(img=>img.decode());
    await opts.scrollIntoViewIfNeeded();
    await p.evaluate(async()=>{await document.fonts.ready;await new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)));});
    assert.ok(await p.locator('#choosePizzaOptions').isVisible());
    console.log('Foto decodificada e personalização disponível na tela estreita.');
    await picture(p,'pequeno-modal');
    await opts.click();
    await p.selectOption('#draftDough','dough-integral');
    await p.check('input[value="extra-bacon"]');
    await picture(p,'pequeno-opcoes');
    await p.click('#btnSplit2Flavors');
    await p.click('[onclick*="toggleDraftFlavor"][onclick*="flav-pepperoni-burrata"]');
    await p.click('[onclick*="setDraftCrust"][onclick*="crust-catupiry"]');
    await p.fill('#draftItemNotes','Sem cebola. Cortar em oito.');
  }
  await p.click('#btnCustomizerAddToCart');
  await p.evaluate(i=>{
    Object.assign(appState.checkoutForm,{full_name:'Cliente Teste',phone:'1190002000'+i,
      payment_method:['cash','pix','card_on_delivery','cash'][i],
      fulfillment_type:i===0?'delivery':'pickup',street:'Rua de Testes',street_number:'28',
      neighborhood:'Centro',cash_needs_change:i===0,cash_change_for_reais:'150'});
    openCartCheckoutModal();
  },i);
  if(i===1){
    await p.fill('#checkoutCouponInput','BEMVINDO10');
    await p.evaluate(()=>applyCouponFromInput());
  }
  assert.equal(await p.evaluate(()=>calculateOrderTotalsServerSide().total_cents),[10570,5121,5690,5690][i]);
  assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth===innerWidth));
}
async function buy(p){
  const wait=p.waitForResponse(r=>r.url().endsWith('/api/orders'));
  await p.click('#btnSubmitOrderFinal');const res=await wait; const json=await res.json();
  assert.equal(res.status(),201,json.message);return json.order;
}
try{
  for(const [name,role] of [['Atendente','establishment_admin'],['Cozinha','kitchen_operator'],['Expedição','kitchen_operator']]){
    const account={id:'adm-'+staff.length,email:'func'+staff.length+'@example.invalid',password:randomUUID(),display_name:name,role};
    staff.push(account);
    const {password,...rest}=account;
    await engine.dbStore.upsertAdminUser({...rest,...hashAdminPassword(password),establishment_id:engine.state.establishment.id,
      is_active:true,created_at:new Date().toISOString(),updated_at:new Date().toISOString()});
  }
  const catalog=async()=> (await (await fetch(origin+'/api/catalog')).json()).establishment;
  await engine.updateStoreSettings({establishment:{is_open_override:false}});
  assert.equal((await api(make())).body.error,'STORE_CLOSED');
  const panels=await Promise.all(staff.map(async (person,i)=>{
    const {page}=await visit(...(i===3?[360,740]:[1366,900]));await login(page,person);
    assert.equal(await page.evaluate(()=>appState.adminUser.role),person.role);
    return page;
  }));
  const [admin,counter,kitchen,delivery]=panels;
  assert.equal(await kitchen.locator('#adminTabBtn_settings').isVisible(),false);
  assert.equal(await delivery.evaluate(async()=>(await fetch('/api/admin/catalog')).status),403);
  console.log(browser.version(),'Quatro sessões de funcionários, cozinha e expedição limitadas a operação. Abertura.');
  await setOpen(admin,true);assert.equal((await catalog()).is_open,true);
  const clients=await Promise.all([[320,568],[360,740],[1440,960],[390,844]].map(async([w,h],i)=>{
    const {page,api}=await visit(w,h);assert.equal(api.products.length,12);
    await prepare(page,i);return page;
  }));
  // Recebimento independente das telas. O fechamento é do painel, sem alterar a loja.
  await Promise.all(panels.map(p=>p.close()));
  const unattended=await api(make());assert.equal(unattended.code,201);
  console.log('Sem painel, venda salva',unattended.body.order.public_code);
  const work=await Promise.all(staff.map(async(person,i)=>{
    const {page}=await visit(...(i===3?[360,740]:[1366,900]));await login(page,person);
    await waitState(page,unattended.body.order.id);return page;
  }));
  const [owner,desk,oven,courier]=work;
  const cdp=await courier.context().newCDPSession(courier);
  await cdp.send('Page.setWebLifecycleState',{state:'frozen'});
  await oven.context().setOffline(true);
  await oven.waitForFunction(()=>!navigator.onLine);
  const orders=await Promise.all(clients.map(buy));
  assert.equal(new Set(orders.map(x=>x.id)).size,4);
  assert.deepEqual(orders.map(x=>x.total_cents),[10570,5121,5690,5690]);
  console.log('4 clientes simultâneos, 4 vendas únicas. Totais em centavos',orders.map(o=>o.total_cents));
  await Promise.all(orders.map(o=>waitState(desk,o.id)));
  await desk.waitForFunction(()=>document.querySelector('[data-incoming-orders]')?.dataset.incomingOrders==='4');
  assert.equal(await desk.locator('[data-incoming-orders]').count(),1);
  assert.equal(await desk.evaluate(()=>new Set(db.orders.map(o=>o.id)).size),5);
  console.log('SSE do atendente agrupou 4 novos pedidos em um aviso. Cinco IDs distintos na fila.');
  await oven.context().setOffline(false);
  await cdp.send('Page.setWebLifecycleState',{state:'active'});
  await courier.bringToFront();
  await Promise.all(work.flatMap(p=>orders.map(o=>waitState(p,o.id))));
  console.log('Painel offline recuperado. Aba congelada via CDP e retomada. Quatro painéis com os cinco pedidos.');
  await picture(oven,'cozinha');
  const text=await oven.locator('#adminTabContent_orders').textContent();
  for(const term of ['Sem cebola','44,30','Integral','Bacon','Catupiry','Meio a meio'])assert.ok(text.includes(term),term);
  const [cash,pix,card,voided]=orders.map(o=>o.id);
  await action(desk,voided,'cancelled');
  await action(desk,unattended.body.order.id,'cancelled');
  await pay(owner,pix,true);
  for(const id of [cash,pix,card]){
    await action(desk,id,'confirmed');await waitState(oven,id,'confirmed');
    await action(oven,id,'preparing');
    await action(oven,id,id===cash?'out_for_delivery':'ready');
    await waitState(courier,id,id===cash?'out_for_delivery':'ready');
    if(id!==pix)await pay(desk,id);
    await action(id===cash?courier:desk,id,'completed');
  }
  await setOpen(owner,false);
  assert.equal((await catalog()).is_open,false);
  assert.equal((await api(make())).body.error,'STORE_CLOSED');
  const sql=await engine.dbStore._ensurePool();
  const {rows}=await sql.query(`SELECT o.id,o.status,o.total_cents,p.status payment,
    (SELECT count(*)::int FROM order_status_history h WHERE h.order_id=o.id) history
    FROM orders o JOIN payments p ON p.order_id=o.id ORDER BY order_number`);
  assert.equal(rows.length,5);
  for(const p of work){
    await Promise.all(rows.map(o=>waitState(p,o.id,o.status)));
    const matches=await p.evaluate(rows=>rows.every(r=>{
      const o=db.orders.find(o=>o.id===r.id);
      return o.total_cents===r.total_cents && o.status_history.length===r.history && o.payment_status===r.payment;
    }),rows);
    assert.ok(matches);
  }
  for(const [i,p] of clients.entries()){
    await p.evaluate(()=>openOrderLookupModal());
    await waitState(p,orders[i].id,i===3?'cancelled':'completed');
  }
  assert.equal(rows.filter(o=>o.status==='cancelled').length,2);
  const paid=rows.filter(o=>o.status==='completed'&&o.payment==='confirmed');
  assert.equal(paid.length,3);assert.equal(paid.reduce((acc,o)=>acc+o.total_cents,0),21381);
  console.log('Fechamento. 3 concluídos e confirmados em teste, 2 cancelados, R$ 213,81. Clientes, painéis e PG reconciliados.');
  await picture(owner,'fechamento');
  await owner.goto(origin+'/#admin-orders');
  await owner.reload();
  await owner.waitForFunction(()=>appState.adminAuthenticated && appState.mainView==='admin' &&
    appState.adminTab==='orders' && db.orders.length===5);
  await owner.evaluate(async()=>{
    await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    switchMainView('storefront');
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message',{data:{type:'ARGON4_OPEN_ADMIN_ORDERS'}}));
  });
  await owner.waitForFunction(()=>appState.mainView==='admin' && appState.adminSseSource?.readyState===1);
  console.log('Abertura por fragmento e encaminhamento local de mensagem do Service Worker validados sem Push externo.');
  assert.deepEqual(errors,[]);
  console.log('TURNO_OK');
} finally {await browser.close();await instance.stop();}

