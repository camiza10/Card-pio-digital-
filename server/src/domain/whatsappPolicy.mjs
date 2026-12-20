import { createHmac, randomUUID } from 'node:crypto';

// Política de saída da única loja. Um check no checkout não abre a janela da Meta.
// O corpo das mensagens recebidas nunca é salvo. O HMAC vincula remetente e conta.
const ACCOUNT = /^\d{5,24}$/;
const TYPE = new Set(['text','audio','image','document','location','video','sticker','contacts','order','button','interactive']);
const validStage = /^(merchant_order_received|customer_order_(received|confirmed|preparing|out_for_delivery|ready_for_pickup|completed))$/;
export function brazilPhone(value) {
  let digits=String(value||'').replace(/\D/g,'');
  if (/^\d{10,11}$/.test(digits)) digits='55'+digits;
  return /^55[1-9][0-9]\d{8,9}$/.test(digits)?digits:null;
}
function configured() {
  const env=process.env;
  return env.WHATSAPP_CLOUD_ENABLED==='true' && ACCOUNT.test(env.WHATSAPP_PHONE_NUMBER_ID||'')
    && ACCOUNT.test(env.WHATSAPP_BUSINESS_ACCOUNT_ID||'') && !!env.WHATSAPP_APP_SECRET
    && (env.WHATSAPP_POLICY_SECRET||'').length>=32;
}
function tag(value) {
  const env=process.env;
  return createHmac('sha256',env.WHATSAPP_POLICY_SECRET)
    .update(JSON.stringify([env.WHATSAPP_BUSINESS_ACCOUNT_ID,env.WHATSAPP_PHONE_NUMBER_ID,value])).digest('hex');
}
export function matchingAccount(entry,change) {
  return configured() && change?.field==='messages' && change.value?.messaging_product==='whatsapp'
    && entry?.id===process.env.WHATSAPP_BUSINESS_ACCOUNT_ID
    && change.value?.metadata?.phone_number_id===process.env.WHATSAPP_PHONE_NUMBER_ID;
}
export function inboundEvent(message,now=Date.now()) {
  const from=brazilPhone(message?.from);
  const time=Number(message?.timestamp)*1000;
  if (!configured() || !from || from!==message?.from || !TYPE.has(message?.type)
      || !/^wamid\.[\w=+/.-]{1,512}$/.test(message?.id||'')
      || !Number.isSafeInteger(time) || time<=0 || time>now) return null;
  const text=message.type==='text'?String(message.text?.body||'').trim().normalize('NFD')
    .replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/\s+/g,' '):'';
  const stop=/\b(SAIR|STOP|CANCELAR|PARAR|REMOVER|DESCADASTRAR|REVOGAR|NAO QUERO|NAO AUTORIZO|UNSUBSCRIBE)\b/.test(text);
  // Aceitar também descadastramento atrasado. Um evento antigo não reabre a janela.
  if (!stop && now-time>=86400000) return null;
  const status=stop?'stop':text==='AUTORIZO PEDIDOS'?'orders_v1':'inbound';
  return {key:tag(['message',message.id]),recipient:tag(['phone',from]),status,time:new Date(time).toISOString()};
}

async function approvedTemplate({base,stage,token,publicCode,timeout}) {
  if (process.env.WHATSAPP_TEMPLATES_ENABLED!=='true') return null;
  const name=process.env['WHATSAPP_TEMPLATE_'+stage.toUpperCase()];
  if (!/^[a-z0-9_]{1,128}$/.test(name||'') || !/^[A-Za-z0-9-]{1,40}$/.test(publicCode||'')) return null;
  const url=new URL(base+'/'+process.env.WHATSAPP_BUSINESS_ACCOUNT_ID+'/message_templates');
  url.searchParams.set('name',name);
  url.searchParams.set('fields','name,status,language,category,components');
  const result=await fetch(url,{headers:{Authorization:'Bearer '+token},
    redirect:'error',signal:AbortSignal.timeout(timeout)});
  if (!result.ok) return null;
  const {data}=await result.json();
  const match=Array.isArray(data) && data.find(t=>t.name===name && t.language==='pt_BR'
    && t.status==='APPROVED' && t.category==='UTILITY');
  // Contrato de implantação: corpo apenas, com um parâmetro posicional para o número do pedido.
  const body=match?.components?.[0];
  if (match?.components?.length!==1 || body?.type!=='BODY' ||
      String(body.text||'').match(/\{\{[^}]+\}\}/g)?.join('')!=='{{1}}') return null;
  return {name,language:{code:'pt_BR'},components:[{type:'body',parameters:[{type:'text',text:publicCode}]}]};
}

export async function decideWhatsApp(store,{message,base,token,phoneNumberId,timeout}) {
  const to=brazilPhone(message.recipient_phone);
  const sender=phoneNumberId===process.env.WHATSAPP_PHONE_NUMBER_ID;
  const audit=async(reason,template=null)=>{
    const allowed=reason==='window' || reason==='template';
    await store.recordWhatsAppPolicy({key:randomUUID(),recipient:message.deduplication_key,
      status:template?'template:'+template.name:reason,time:new Date().toISOString()},'argon_policy');
    return {allowed,reason,to,template};
  };
  if (!configured() || !sender || !to || !validStage.test(message.stage) ||
      !/^https:\/\/graph\.facebook\.com\/v\d{2}\.\d$/.test(base)) return audit('configuration');
  const customer=message.direction==='to_customer';
  if ((customer!==message.stage.startsWith('customer_')) ||
      (!customer && (message.direction!=='to_merchant'||to!==brazilPhone(process.env.WHATSAPP_MERCHANT_RECIPIENT_PHONE))))
    return audit('recipient');
  const read=()=>store.readWhatsAppPolicy(message.order_id,tag(['phone',to]));
  const valid=row=>row?.enabled && row.sender===phoneNumberId && row.status!=='cancelled'
    && row.consent==='orders_v1' && (customer ?
      row.original && row.current && to===brazilPhone(row.phone) && !row.revoked_after_order :
      to===brazilPhone(row.merchant));
  const current=await read();
  if (!valid(current)) return audit('consent_or_order');
  if (current.open) return audit('window');
  let template;
  try {
    template=await approvedTemplate({base,stage:message.stage,token,publicCode:current.public_code,timeout});
  } catch {return audit('template_unavailable');}
  if (!template) return audit('template_required');
  if (!valid(await read())) return audit('consent_or_order');
  return audit('template',template);
}
