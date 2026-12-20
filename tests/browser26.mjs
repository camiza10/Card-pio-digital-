import {chromium} from 'playwright-core';
import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import {basename,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {launch,make,kitchen,calabresa,email,password} from './isolated26.mjs';

const out=resolve(process.env.M26_OUTPUT||'data/visual26'), old=process.env.M26_ORIGINAL;
const assets=process.env.M26_ASSETS;
mkdirSync(out,{recursive:true});
async function baseline(){
  const original = file=>pathToFileURL(join(old,'server/src',file)).href;
  const {Argon4PizzeriaEngine,createInitialSeedState}=await import(original('domain/argon4Engine.mjs'));
  const {createArgon4HttpServer}=await import(original('index.mjs'));
  const seed=createInitialSeedState();
  // Limitação da base de comparação. Somente os IDs ausentes no seed original.
  for(const size of seed.pizza_sizes) size.id='size-'+size.code;
  const engine=new Argon4PizzeriaEngine(seed,{databaseDriver:'postgres'});
  await engine.init();
  const server=createArgon4HttpServer(engine);
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  return {origin:'http://127.0.0.1:'+server.address().port,stop:async()=>{
    await server._notificationService?.stopWorker?.(1000);
    server.closeAllConnections();await new Promise(ok=>server.close(ok));await engine.close();
  }};
}
let instance=old?await baseline():await launch();
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_BIN||'/usr/bin/chromium',
  args:process.getuid?.()===0?['--no-sandbox']:[]});
const errors=[];
async function visit(width,height){
  const page=await browser.newPage({viewport:{width,height},isMobile:width<500,hasTouch:width<500,locale:'pt-BR'});
  page.setDefaultTimeout(7000);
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
  const got=page.waitForResponse(r=>r.url().endsWith('/api/catalog'));
  await page.goto(instance.origin,{waitUntil:'domcontentloaded'});
  const api=await (await got).json();
  await page.waitForFunction(()=>typeof db!=='undefined'&&db.establishment.is_open_override!==undefined);
  await page.evaluate(async()=>{await document.fonts.ready;});
  return {page,api};
}
async function picture(page,name){
  await page.evaluate(async()=>{
    const v=document.querySelector('video');
    if(v){v.pause();if(v.readyState>=1)v.currentTime=0.25;}
    await document.fonts.ready;
  });
  await page.waitForTimeout(420);
  const filename=(old?'antes':'depois')+'-'+name+'.png';
  const metrics=await page.evaluate(()=>({
    width:innerWidth, documentWidth:document.documentElement.scrollWidth,
    fonts:[...document.fonts].filter(x=>x.status==='loaded').map(x=>x.family),
    sizes:['header','#categoryNavPills','#customizerModalBody','#customizerProductName'].map(sel=>{
      const el=document.querySelector(sel);return el?[el.offsetWidth,el.offsetHeight,getComputedStyle(el).fontSize]:null;
    })
  }));
  console.log(filename,JSON.stringify(metrics));
  assert.equal(metrics.width,metrics.documentWidth);
  assert.ok(await page.evaluate(()=>getComputedStyle(document.querySelector('#customizerModal')).position==='fixed'));
  await page.screenshot({path:join(out,filename)});
}
async function login(page){
  await page.locator('#btnViewAdmin').click();
  await page.waitForResponse(r=>r.url().endsWith('/api/admin/auth/me'),{timeout:600}).catch(()=>{});
  await page.fill('#adminLoginEmail',email);await page.fill('#adminLoginPassword',password);
  await page.locator('#adminLoginForm').evaluate(el=>el.requestSubmit());
  await page.waitForFunction(()=>appState.adminAuthenticated && appState.adminSseSource?.readyState===1);
}
async function checkMenu(page,api){
  const offers=await page.evaluate(()=>{
    appState.checkoutForm.fulfillment_type='pickup';
    return db.products.map(p=>{
      appState.cart=[];openProductModal(p.id);
      const draft=structuredClone(appState.customizerDraft);
      const modal=calculateVerifiedItemServerSide(draft).line_total_cents;
      const price=document.getElementById('customizerInitialPriceBadge').innerText;
      confirmCustomizerToCart();renderCartCheckoutModal();
      const totals=calculateOrderTotalsServerSide();
      return {id:p.id,shown:p.promotional_price_cents??p.base_price_cents,price,
        flavor:draft.base_flavor_id,modal,cart:appState.cart[0].line_total_cents,checkout:totals.total_cents};
    });
  });
  assert.equal(offers.length,12);
  for(const x of offers){
    const p=api.products.find(y=>y.id===x.id);
    assert.equal(x.flavor,p.is_pizza?p.default_flavor_id:null);
    assert.equal(x.modal,x.shown); assert.equal(x.shown,x.cart);assert.equal(x.shown,x.checkout);
    assert.ok(x.price.includes((x.shown/100).toFixed(2).replace('.',',')),JSON.stringify(x));
  }
  console.log('Ofertas',JSON.stringify(offers));
  await page.evaluate(()=>{appState.cart=[];persistCart();renderStorefront();});
}
async function userOrder(page,method){
  const sale=page.waitForResponse(r=>r.url().endsWith('/api/orders'));
  await page.evaluate(async ({calabresa,method})=>{
    openProductModal(calabresa);confirmCustomizerToCart();
    Object.assign(appState.checkoutForm,{full_name:'Cliente Teste',phone:'11900000000',payment_method:method,fulfillment_type:'pickup'});
    openCartCheckoutModal();
    if(method==='pix'&&!document.querySelector('#cartCheckoutBody input[readonly]')?.value.includes('Aguardando')) throw Error('Pix prematuro');
    await submitFinalOrder();
  },{calabresa,method});
  const data=await (await sale).json();
  assert.ok(data.persisted,data.message);
  assert.equal(data.order.total_cents,5690);
  if(method==='pix'){
    const input=page.locator('#orderConfirmationContent input[readonly]');
    assert.equal(await input.inputValue(),data.order.pix_details.copy_paste_code);
    assert.match(await input.inputValue(),/^000201/);
    await page.context().grantPermissions(['clipboard-write','clipboard-read']);
    await page.locator('#orderConfirmationContent button').filter({hasText:'Copiar Pix'}).click();
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),data.order.pix_details.copy_paste_code);
  }
  await page.evaluate(()=>closeOrderConfirmationModal());
  return data.order.id;
}
async function operations(admin,client){
  await login(admin);
  const submit=async form=>{
    const response=await fetch(instance.origin+'/api/orders',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(form)});
    return [response.status,await response.json()];
  };
  const noCsrf=await admin.evaluate(async()=>(await fetch('/api/admin/settings',{method:'PUT',body:'{}'})).status);
  assert.equal(noCsrf,403);
  const [status,data]=await submit(kitchen()); assert.equal(status,201);
  const id=data.order.id;
  await admin.waitForFunction(id=>db.orders.some(o=>o.id===id),id);
  const panel=admin.locator('#adminTabContent_orders');
  for(const part of ['Interfone azul','Sem cebola','Borda Recheada com Catupiry','Troco','58,20','150,00','Calabresa Artesanal','Grande','Meio a meio','Dinheiro','Entrega','Retirada','Massa Tradicional']){
    assert.ok((await panel.textContent()).includes(part),part);
  }
  await picture(admin,'cozinha');
  await admin.evaluate(async id=>{await adminConfirmPayment(id);await adminUpdateOrderStatus(id,'confirmed');},id);
  await admin.waitForFunction(id=>db.orders.some(o=>o.id===id&&o.status==='confirmed'&&o.payment_status==='confirmed'),id);
  await admin.evaluate(id=>adminUpdateOrderStatus(id,'cancelled'),id);
  await admin.waitForFunction(id=>db.orders.some(o=>o.id===id&&o.status==='cancelled'),id);
  console.log('Login, cookie, CSRF, SSE, comanda, confirmação, alteração e cancelamento aprovados');
  const toggle=()=>admin.evaluate(async id=>{switchAdminTab('menu');await adminToggleProductAvailability(id);},calabresa);
  await toggle();
  assert.equal((await submit(make()))[0],400);
  await client.reload();
  await client.waitForFunction(id=>!db.products.some(p=>p.id===id),calabresa);
  await toggle();
  await admin.evaluate(()=>switchAdminTab('settings'));
  const name=admin.locator('#adminTabContent_settings input').first();
  await name.fill('Loja da Missão 26');await name.blur();
  await admin.evaluate(()=>adminWrites);
  await admin.evaluate(async()=>{
    switchAdminTab('promos');
    document.getElementById('newCouponCode').value='LOJA26';
    document.getElementById('newCouponVal').value=10;
    await adminCreateCoupon();
    switchAdminTab('menu');
  });
  admin.once('dialog',d=>d.accept('Linha especial'));
  await admin.selectOption('#newProdCategory','@new');
  await admin.waitForFunction(()=>db.categories.some(c=>c.name==='Linha especial'));
  await admin.fill('#newProdName','Pizza teste');await admin.fill('#newProdDesc','Ingredientes do teste');
  await admin.fill('#newProdPrice','66.90');
  await admin.evaluate(()=>adminCreateProduct());
  await admin.locator('[title="Editar produto e preço"]').filter({hasText:'Pizza teste'}).click();
  await admin.fill('#newProdPrice','65.90');await admin.evaluate(()=>adminCreateProduct());
  await admin.close();await client.close();
  await instance.stop();instance=await launch();
  const {page,api}=await visit(390,844);
  assert.equal(api.establishment.name,'Loja da Missão 26');
  const p=api.products.find(p=>p.name==='Pizza teste');
  assert.equal(p.base_price_cents,6590);
  assert.equal(api.categories.find(c=>c.id===p.category_id).name,'Linha especial');
  const total=await page.evaluate(async id=>{
    openProductModal(id);confirmCustomizerToCart();appState.checkoutForm.fulfillment_type='pickup';openCartCheckoutModal();
    document.getElementById('checkoutCouponInput').value='LOJA26';await applyCouponFromInput();
    return calculateOrderTotalsServerSide().total_cents;
  },p.id);
  assert.equal(total,5931);
  await page.evaluate(()=>closeCartCheckoutModal());
  await login(page);
  assert.ok(await page.evaluate(id=>db.orders.some(o=>o.id===id&&o.status==='cancelled'&&o.status_history.length>=3),id));
  console.log('Pausa, reativação, nome, criação, edição de preço, categoria, cupom, histórico após reinício e novo login aprovados');
}
try{
  console.log(browser.version(),old?'Original, seed com identificadores dos tamanhos':'Missão 26', 'PostgreSQL');
  const devices=[];
  for(const [name,w,h] of [['desktop',1440,960],['mobile',390,844]]){
    const {page,api}=await visit(w,h);
    devices.push(page);
    await picture(page,name);
    await page.evaluate(id=>openProductModal(id),calabresa);
    await picture(page,name+'-modal');
    await page.evaluate(()=>closeCustomizerModal());
    const photos=[...new Set([...api.products,...api.promotions].map(p=>p.image_url).filter(Boolean))];
    const codes=await Promise.all(photos.map(async u=>(await fetch(new URL(u,instance.origin))).status));
    console.log('Fotos',codes);
    if(old)continue;
    assert.equal(photos.length,6);assert.ok(codes.every(c=>c===200));
    await checkMenu(page,api);
    await userOrder(page,name==='mobile'?'pix':'cash');
    console.log('Checkout aprovado',name);
  }
  if(!old)await operations(...devices);
  assert.deepEqual(errors,[]);
  console.log('OK Chromium, zero erros JavaScript');
}finally{await browser.close();await instance.stop();}
