import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {verifyMigrationsDirectory} from './verify-migrations-order.mjs';

// Apenas instalação inicial. O Supabase pode conceder automaticamente privilégios a
// anon e authenticated. Limitar os objetos recém-criados antes da primeira confirmação.
// Sem alterar defaults globais, o schema de Auth ou as 17 fontes históricas.
export function controlledMigration(file,source) {
  const step=Number(file.slice(0,4));
  if (source.match(/^BEGIN;[ \t]*$/gm)?.length!==1 || source.match(/^COMMIT;[ \t]*$/gm)?.length!==1)
    throw Error('MIGRATION_TRANSACTION_BOUNDARY');
  const restrictions=[];
  if (step===1) restrictions.push(`DO $guard$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_class WHERE relnamespace='public'::regnamespace)
       OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace)
       OR EXISTS (SELECT 1 FROM pg_type WHERE typnamespace='public'::regnamespace)
    THEN RAISE EXCEPTION 'ARGON_TARGET_NOT_EMPTY'; END IF;
    END $guard$;`);
  const guard=restrictions.splice(0).join('\n');
  const tables=Array.from(source.matchAll(/^CREATE TABLE IF NOT EXISTS (public\.[a-z_0-9]+) \(/gmi),m=>m[1]);
  if (tables.length) restrictions.push('REVOKE ALL ON TABLE '+tables.join(', ')+' FROM PUBLIC, anon, authenticated;');
  if (step===1) restrictions.push('REVOKE ALL ON SEQUENCE public.orders_order_number_seq FROM PUBLIC, anon, authenticated;');
  if (step===2 || step===4) {
    // A 0006 trata apenas a assinatura de 16 parâmetros. Proteger também a de 13.
    const signature='public.create_order_transactional(uuid,text,jsonb,jsonb,text,jsonb,text,text,boolean,integer,text,jsonb,text'+
      (step===4?',text,text,text':'')+')';
    restrictions.push(`ALTER FUNCTION ${signature} SET search_path = public, pg_temp;
REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ${signature} TO service_role;`);
  }
  if (step===6) restrictions.push(`REVOKE ALL ON FUNCTION public.current_user_has_establishment_role(uuid,text[]) FROM anon;
REVOKE ALL ON public.v_public_storefront_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.v_public_storefront_settings TO anon, authenticated;`);
  // Levar os limites de transação ao executor. O MCP do Supabase inicia a sua própria transação.
  const body=source.replace(/^BEGIN;[ \t]*$/m,guard).replace(/^COMMIT;[ \t]*$/m,()=>restrictions.join('\n'));
  return {body,local:'BEGIN;\n'+body+'\nCOMMIT;'};
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const file=verifyMigrationsDirectory().migrations.find(m=>m.file===process.argv[2])?.file;
  if(!file) throw Error('NOT_A_RELEASE_MIGRATION');
  const sql=readFileSync(new URL('../supabase/migrations/'+file,import.meta.url),'utf8');
  process.stdout.write(controlledMigration(file,sql).body);
}
