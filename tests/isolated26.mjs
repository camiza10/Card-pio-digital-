import { randomUUID } from 'node:crypto';
import { Argon4PizzeriaEngine } from '../server/src/domain/argon4Engine.mjs';
import { createArgon4HttpServer } from '../server/src/index.mjs';

const url = new URL(process.env.DATABASE_URL);
if (url.hostname !== '127.0.0.1' || url.search || !/^\/missao26_[0-9]+$/.test(url.pathname)
    || process.env.DATABASE_DRIVER !== 'postgres' || process.env.NODE_ENV !== 'staging'
    || !process.env.SESSION_SECRET || process.env.ARGON4_ALLOW_STAGING_HOMOLOGATION !== 'true'
    || process.env.WHATSAPP_ACCESS_TOKEN || process.env.META_CAPI_ACCESS_TOKEN) throw Error('LOCAL_STAGING_REQUIRED');

export const email = 'teste@auditoria.invalid', password = 'P!z9' + randomUUID();
export async function launch(options = {}) {
  const engine = new Argon4PizzeriaEngine(undefined, { databaseDriver:'postgres', ...options });
  await engine.init();
  const server = createArgon4HttpServer(engine, {
    adminToken: process.env.ADMIN_API_TOKEN, sessionSecret: process.env.SESSION_SECRET,
    bootstrapAdminUsers:[{id:'owner-m26', establishment_id:engine.state.establishment.id,
      email,password,display_name:'Operador Loja',role:'establishment_admin'}]
  });
  await server._ensureBootstrapAdmins();
  await new Promise(ok => server.listen(0,'127.0.0.1',ok));
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function stop() {
    await server._notificationService?.stopWorker?.(1000);
    server.closeAllConnections();
    await new Promise(r=>server.close(r));
    await engine.close();
  }
  return {engine,server,origin,stop};
}

export const calabresa = 'prod-calabresa-artesanal';
export const make = (payment_method='cash', fulfillment_type='pickup')=>({
  idempotency_key:randomUUID(),customer:{full_name:'Cliente Auditoria',phone:'11900000000'},
  items:[{product_id:calabresa,quantity:1,pizza_size_code:'grande'}],fulfillment_type,payment_method,
  ...(fulfillment_type==='delivery'?{address:{neighborhood:'Centro',street:'Rua de Teste',street_number:'100'}}:{})
});
export const kitchen = () => ({...make('cash','delivery'), customer_notes:'Interfone azul',
  cash_needs_change:true,cash_change_for_cents:15000,
  items:[{product_id:'prod-pepperoni-burrata',quantity:1,pizza_size_code:'grande',
    selected_flavor_ids:['flav-pepperoni-burrata','flav-calabresa-artesanal'],
    selected_crust_id:'crust-catupiry',item_notes:'Sem cebola'}]});
