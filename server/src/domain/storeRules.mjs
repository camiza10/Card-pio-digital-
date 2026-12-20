// @ts-check
import {randomBytes} from 'node:crypto';

const clock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
/** @typedef {{start:string, end:string}} Interval */
/** @typedef {string | Interval[] | null} Hours */
/** @typedef {{opening_hours:Hours, operating_days:number[], special_hours?: Record<string,Hours>, is_open_override?:boolean|null}} HoursConfig */

/** @param {string} value */
function minutes(value) {
  const m = /^([01]?\d|2[0-3])[:h]([0-5]\d)$/.exec(value);
  if (!m) throw Error('INVALID_OPENING_HOURS');
  return Number(m[1])*60 + Number(m[2]);
}

/** @param {Hours} value */
function intervals(value) {
  if (value === null || value === 'fechado') return [];
  const list = typeof value === 'string' ? value.split('•').pop()?.split(/[,;]/).map(part => {
    const m = /^\s*(\d{1,2}[h:]\d{2})\s*(?:às|as|a|-|–)\s*(\d{1,2}[h:]\d{2})\s*$/i.exec(part);
    if (!m) throw Error('INVALID_OPENING_HOURS');
    return {start:m[1],end:m[2]};
  }) : value;
  if (!Array.isArray(list)) throw Error('INVALID_OPENING_HOURS');
  return list.map(slot => {
    const start = minutes(slot?.start);
    const end = slot?.end === '24:00' ? 1440 : minutes(slot?.end);
    if (start===end) throw Error('INVALID_OPENING_HOURS');
    return {start,end};
  });
}

/**
 * O campo editável aceita uma faixa de dias antes do separador original.
 * @param {Hours} value
 */
export function daysFromLabel(value) {
  if (typeof value !== 'string' || !value.includes('•')) return undefined;
  const label = value.split('•')[0].trim().normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  if (['todos os dias','diariamente'].includes(label)) return [0,1,2,3,4,5,6];
  const days=['dom','seg','ter','qua','qui','sex','sab'];
  const range=label.split(/\s+(?:a|ate|-)\s+/).map(x=>days.indexOf(x.slice(0,3)));
  if (range.length>2 || range.includes(-1)) throw Error('INVALID_OPENING_HOURS');
  const count=range.length===1?1:((range[1]-range[0]+7)%7)+1;
  return Array.from({length:count},(_,i)=>(range[0]+i)%7);
}

/** @param {HoursConfig} est */
export function validateHours(est) {
  if (est.is_open_override != null && typeof est.is_open_override !== 'boolean') throw Error('INVALID_OPENING_HOURS');
  if (!Array.isArray(est.operating_days) || est.operating_days.some(day=>!Number.isInteger(day)||day<0||day>6)) throw Error('INVALID_OPENING_HOURS');
  intervals(est.opening_hours);
  if (est.special_hours && (typeof est.special_hours !== 'object' || Array.isArray(est.special_hours))) throw Error('INVALID_OPENING_HOURS');
  for (const [key, hours] of Object.entries(est.special_hours || {})) {
    const date = new Date(key+'T00:00:00Z');
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0,10)!==key) throw Error('INVALID_OPENING_HOURS');
    intervals(hours);
  }
}

/** @param {HoursConfig} est */
export function storeIsOpen(est, now=new Date()) {
  if (est.is_open_override===false) return false;
  const {year,month,day,hour,minute}=Object.fromEntries(clock.formatToParts(now).map(p=>[p.type,p.value]));
  const today = year+'-'+month+'-'+day;
  const midnight = Date.parse(today+'T00:00:00Z');
  const yesterday = new Date(midnight-86400000).toISOString().slice(0,10);
  const weekday = new Date(midnight).getUTCDay();
  const t = Number(hour)*60+Number(minute);
  const special = est.special_hours || {};
  const exception = Object.hasOwn(special,today);
  if (!exception && est.is_open_override===true) return true;
  const current = exception ? special[today] : est.operating_days.includes(weekday) ? est.opening_hours : null;
  if (intervals(current).some(({start,end})=> t>=start && (end<start || t<end))) return true;
  // Um feriado explícito substitui também a continuação do turno de ontem.
  if (exception) return false;
  const previous = Object.hasOwn(special,yesterday) ? special[yesterday] :
    est.operating_days.includes((weekday+6)%7) ? est.opening_hours : null;
  return intervals(previous).some(({start,end})=>end<start && t<end);
}

/** @param {string} digits */
function validDocument(digits) {
  for (let n=digits.length-2;n<digits.length;n++) {
    let sum=0;
    for(let i=0;i<n;i++) sum+=Number(digits[i])*(digits.length===11?n+1-i:2+(n-1-i)%8);
    if (Number(digits[n])!==((sum*10)%11)%10) return false;
  }
  return true;
}

/** @param {string} value @param {string} type */
export function pixKey(value,type) {
  const key=String(value??'').trim();
  if (type==='cpf'||type==='cnpj') {
    const digits=key.replace(/[./-]/g,'');
    if (/^\d+$/.test(digits) && !/^(\d)\1+$/.test(digits) && digits.length===(type==='cpf'?11:14)
        && (process.env.NODE_ENV!=='production'||validDocument(digits))) return digits;
  }
  if (type==='email' && key.length<=77 && /^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(key)
      && !(process.env.NODE_ENV==='production' && key.endsWith('.invalid'))) return key.toLowerCase();
  if (type==='evp' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(key)) return key.toLowerCase();
  if (type==='phone') {
    const phone=key.replace(/[()\s-]/g,'');
    if (/^\+[1-9]\d{9,14}$/.test(phone)) return phone;
    if (/^[1-9]\d{9,10}$/.test(phone)) return '+55'+phone;
  }
  throw Error('INVALID_PIX_CONFIG');
}

/** @param {string} tag @param {string} val */
function field(tag,val) {
  if (!val || val.length>99) throw Error('INVALID_PIX_CONFIG');
  return tag+String(val.length).padStart(2,'0')+val;
}
/** @param {string} s @param {number} n */
function clean(s,n) {
  return String(s??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/[^A-Z0-9 ]/g,'').trim().slice(0,n);
}
/** @param {{pixKey:string,holderName:string,city?:string,amountCents:number,txId?:string}} input */
export function generatePixPayload({pixKey,holderName,city='UBATUBA',amountCents,txId=randomBytes(12).toString('hex')}) {
  if (!Number.isSafeInteger(amountCents)||amountCents<=0||!/^[A-Za-z0-9]{1,25}$/.test(txId)) throw Error('INVALID_PIX_CONFIG');
  const merchant=field('00','BR.GOV.BCB.PIX')+field('01',pixKey);
  const base='000201010212'+field('26',merchant)+'520400005303986'+field('54',(amountCents/100).toFixed(2))+
    '5802BR'+field('59',clean(holderName,25))+field('60',clean(city,15))+field('62',field('05',txId))+'6304';
  let crc=0xffff;
  for (const b of Buffer.from(base)) {
    crc ^= b<<8;
    for(let i=0;i<8;i++) crc=((crc<<1)^((crc&0x8000)?0x1021:0))&0xffff;
  }
  return base+crc.toString(16).toUpperCase().padStart(4,'0');
}
