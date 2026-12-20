import {chromium} from 'playwright-core';
import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import {basename,join,resolve} from 'node:path';
import jsQR from 'jsqr';
import {PNG} from 'pngjs';
import assert from 'node:assert/strict';
import {launch,calabresa,email,password} from './isolated26.mjs';

const out=resolve(process.env.M26_OUTPUT||'data/visual27');
const assets=process.env.M26_ASSETS;
mkdirSync(out,{recursive:true});
const instance=await launch();
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_BIN||'/usr/bin/chromium',
  args:process.getuid?.()===0?['--no-sandbox']:[]});
const errors=[];
async function visit(width,height){
  const page=await browser.newPage({viewport:{width,height},isMobile:width<500,hasTouch:width<500,locale:'pt-BR'});
  page.setDefaultTimeout(10000);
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
async function login(page){
  await page.locator('#btnViewAdmin').click();
  await page.waitForResponse(r=>r.url().endsWith('/api/admin/auth/me'),{timeout:600}).catch(()=>{});
  await page.fill('#adminLoginEmail',email);await page.fill('#adminLoginPassword',password);
  await page.locator('#adminLoginForm').evaluate(el=>el.requestSubmit());
  await page.waitForFunction(()=>appState.adminAuthenticated && appState.adminSseSource?.readyState===1);
}

async function photoAndPrivacy(page) {
  await page.route('**/images/*.jpg',route=>route.abort());
  await page.reload();
  await page.waitForFunction(()=>db.establishment.is_open_override!==undefined&&db.products.length>=12);
  const images=await page.evaluate(async()=>{
    const paths=new Map(db.products.filter(p=>p.image_url).map(p=>[p.image_url,p.id]));
    const sizes=[];
    for (const [path,id] of paths) {
      openProductModal(id);
      const img=document.querySelector('#customizerProductImage');
      if(!img.dataset.recovered)await new Promise((ok,fail)=>{
        img.addEventListener('load',ok,{once:true});
        setTimeout(()=>fail(Error('foto não recuperada '+path)),3000);
      });
      await img.decode();
      if(!img.dataset.recovered || !img.src.startsWith('data:image/jpeg'))throw Error(path);
      sizes.push([path,img.naturalWidth,img.naturalHeight]);closeCustomizerModal();
    }
    return sizes;
  });
  assert.equal(images.length,6);
  assert.ok(images.every(([,w,h])=>w>0&&h>0));
  console.log('JPEGs no modal com downloads bloqueados',JSON.stringify(images));
  assert.deepEqual(await page.evaluate(()=>{
    history.replaceState(null,'','/?utm_source=busca&gclid=clique');
    const result=[initCampaignAttribution().gclid];setLgpdConsent(true);
    result.push(appState.attribution.gclid);setLgpdConsent(false);
    return [...result,appState.attribution.gclid,safeStorageGet('argon4_attribution_v2',null)];
  }),[null,'clique',null,null]);
  console.log('Privacidade antes, durante e após revogação');
  await page.close();
}
async function orderOn(page,method) {
  const delivery=method==='cash';
  await page.evaluate(id=>openProductModal(id),calabresa);
  if (delivery){
    await page.click('[onclick="toggleDraftOptions()"]');
    await page.selectOption('#draftSize','media');
    assert.equal(await page.evaluate(()=>calculateVerifiedItemServerSide(appState.customizerDraft).line_total_cents),4890);
    await page.selectOption('#draftSize','grande');
    await page.selectOption('#draftDough','dough-integral');
    await page.check('input[value="extra-bacon"]');
    await page.click('#btnSplit2Flavors');
    await page.click('[onclick*="toggleDraftFlavor"][onclick*="flav-pepperoni-burrata"]');
    await page.click('[onclick*="setDraftCrust"][onclick*="crust-catupiry"]');
    await page.fill('#draftItemNotes','<b data-prova>Sem cebola</b>');
    await page.screenshot({path:join(out,'personalizacao.png')});
  }
  const amount=await page.evaluate(({method,delivery})=>{
    confirmCustomizerToCart();
    Object.assign(appState.checkoutForm,{full_name:'Cliente Teste',phone:'11900000000',payment_method:method,
      fulfillment_type:delivery?'delivery':'pickup',street:'Rua Teste',street_number:'10',
      neighborhood:'Centro',customer_notes:'Interfone azul',cash_needs_change:delivery,cash_change_for_reais:'150'});
    updateCheckoutField('full_name','Cliente Teste');
    openCartCheckoutModal();return calculateOrderTotalsServerSide().total_cents;
  },{delivery,method});
  assert.equal(amount,delivery?10570:5690);
  let first;
  if(delivery){
    await page.route('**/api/orders',async route=>{
      const result=await route.fetch();
      first={code:result.status(),json:await result.json()};
      await route.abort('failed');
    },{times:1});
    await page.evaluate(()=>submitFinalOrder());
    assert.equal(first?.code,201);
    await page.reload();
    await page.waitForFunction(()=>db.establishment.is_open_override!==undefined&&db.products.length>=12);
    assert.equal(await page.evaluate(()=>appState.cart.length),1);
    await page.evaluate(()=>openCartCheckoutModal());
  }
  const response=page.waitForResponse(r=>r.url().endsWith('/api/orders'));
  await page.click('#btnSubmitOrderFinal');
  const res=await response;
  const data=await res.json();
  assert.equal(res.status(),delivery?200:201,data.message);
  assert.equal(data.order.total_cents,amount);
  if(delivery)assert.equal(data.order.id,first.json.order.id);
  if(method==='pix'){
    await page.click('[aria-controls="pixQr"]');
    const qr=page.locator('#pixQr');
    await qr.waitFor({state:'visible'});
    await page.waitForFunction(()=>document.querySelector('#pixQr')?.naturalWidth>0);
    await qr.evaluate(el=>el.decode());
    const image=PNG.sync.read(await qr.screenshot());
    assert.equal(jsQR(image.data,image.width,image.height)?.data,data.order.pix_details.copy_paste_code);
    assert.equal(await page.locator('#orderConfirmationContent input[readonly]').inputValue(),data.order.pix_details.copy_paste_code);
    assert.equal(data.order.payment_status,'awaiting_pix');
    await page.screenshot({path:join(out,'pix.png')});
    console.log('QR lido da tela igual ao texto e ao valor salvo. Pagamento pendente.');
  }
  console.log(method,amount,delivery?'HTTP 201 perdido, reload, HTTP 200 mesmo pedido':'HTTP 201');
  return data.order.id;
}
const observed=(page,id,status)=>page.waitForFunction(({id,status})=>db.orders.filter(o=>o.id===id && (!status||o.status===status)).length===1,{id,status});
async function sale(admin,second,method){
  const {page}=await visit(...(method==='card_on_delivery'?[1440,960]:[390,844]));
  const id=await orderOn(page,method);
  const delivery=method==='cash';
  await Promise.all([observed(admin,id),observed(second,id)]);
  if(delivery){
    const panel=admin.locator('#adminTabContent_orders');
    const receipt=await panel.textContent();
    for(const text of ['Meio a meio','Sem cebola','Catupiry','Integral','Bacon','Interfone azul','44,30','Entrega','Calabresa','Pepperoni'])assert.ok(receipt.includes(text),text);
    assert.equal(await panel.locator('[data-prova]').count(),0);
    await admin.screenshot({path:join(out,'operacao.png')});
  }
  const payment=()=>admin.evaluate(id=>adminConfirmPayment(id),id);
  if(method==='pix'){
    admin.once('dialog',d=>d.dismiss());
    await payment();
    assert.equal(await admin.evaluate(id=>db.orders.find(o=>o.id===id).payment_status,id),'awaiting_pix');
    admin.once('dialog',d=>d.accept());
  }
  await payment();
  await second.waitForFunction(id=>db.orders.find(o=>o.id===id)?.payment_status==='confirmed',id);
  const states=['confirmed','preparing',delivery?'out_for_delivery':'ready','completed'];
  for(const status of states){
    console.log('Transição',method,status);
    const offline=delivery && status==='preparing';
    let release,late;
    if (delivery && status==='confirmed') {
      let received;
      const snapshot=new Promise(resolve=>{received=resolve;});
      const proceed=new Promise(resolve=>{release=resolve;});
      await second.route('**/api/admin/dashboard',async route=>{
        const response=await route.fetch();
        received();
        await proceed;
        await route.fulfill({response});
      },{times:1});
      late=second.evaluate(()=>hydrateAdminDashboardFromBackend());
      await snapshot;
    }
    if(offline){
      await second.evaluate(()=>appState.adminSseSource.close());
      await second.context().setOffline(true);
      await second.waitForFunction(()=>!navigator.onLine);
    }
    const pending=admin.waitForResponse(r=>r.url().endsWith('/api/admin/orders/status'));
    await admin.evaluate(({id,status})=>adminUpdateOrderStatus(id,status),{id,status});
    const reply=await pending;
    assert.equal(reply.status(),200,(await reply.json()).error);
    await observed(admin,id,status);
    if(offline){
      await second.context().setOffline(false);
      await second.waitForFunction(()=>navigator.onLine && appState.adminSseSource?.readyState===1);
    }
    await observed(second,id,status);
    if(late) {
      release();await late;
      assert.equal(await second.evaluate(id=>db.orders.find(o=>o.id===id).status,id),status);
      console.log('Resposta HTTP anterior ao SSE não reverteu o status');
    }
  }
  assert.ok(await second.evaluate(id=>db.orders.find(o=>o.id===id).status_history.length>=5,id));
  console.log('Dois painéis',method,states.join(' → '),delivery?'com pausa e retomada de rede':'SSE');
  await page.close();
}
async function adminChecks(admin,second){
  const hours='Todos os dias • 09:00 às 23:50';
  await admin.evaluate(async hours=>{
    switchAdminTab('settings');
    await saveAdminField('establishment','opening_hours',hours);
    await saveAdminField('settings','half_pizza_pricing_rule','average');
  },hours);
  await second.evaluate(()=>hydrateAdminCatalog());
  assert.deepEqual(await second.evaluate(()=>[db.establishment.opening_hours,db.establishment.is_open_override,
    db.settings.half_pizza_pricing_rule]),[hours,null,'average']);
  await second.evaluate(()=>saveAdminField('establishment','is_open_override',false));
  const closed=await visit(390,844);
  assert.equal(closed.api.establishment.is_open,false);
  await closed.page.close();
  await admin.evaluate(()=>saveAdminField('establishment','is_open_override',true));
  await instance.engine.updateStoreSettings({settings:{whatsapp_cloud_enabled:true,whatsapp_phone_number_id:'1234567'}});
  instance.engine.whatsappTransport=async()=>{throw Error('não enviar neste cenário');};
  const {page,api}=await visit(390,844);
  assert.equal(api.settings.whatsapp_updates_available,true);
  await page.evaluate(id=>{openProductModal(id);confirmCustomizerToCart();openCartCheckoutModal();},calabresa);
  const opt=page.locator('#checkoutWhatsapp');
  assert.equal(await opt.isChecked(),false);
  await opt.check();
  assert.equal(await page.evaluate(()=>appState.checkoutForm.whatsapp_opt_in),true);
  await page.fill('#checkoutCustomerPhoneInput','11909999999');
  assert.equal(await opt.isChecked(),false);
  console.log('Horário, regra de metade, fechamento em outro dispositivo e opt-in por telefone conferidos');
  await page.close();
}
try{
  console.log(browser.version(),'PG, 1440x960 e 390x844');
  await photoAndPrivacy((await visit(390,844)).page);
  const {page:admin}=await visit(1440,960),{page:second}=await visit(390,844);
  await login(admin);await login(second);
  for(const method of ['cash','card_on_delivery','pix'])await sale(admin,second,method);
  await adminChecks(admin,second);
  assert.deepEqual(errors,[]);
  console.log('OK Chromium 27');
} finally {await browser.close();await instance.stop();}

