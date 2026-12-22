import { cpSync, readFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { Script } from 'node:vm';
import { resolve } from 'node:path';

// O projeto usa ESM diretamente no Node e JavaScript inline no navegador.
const target = resolve('dist');
mkdirSync(target, { recursive: true });
const files = ['api', 'server/src', 'public', 'supabase/migrations', 'scripts', 'package.json', 'package-lock.json'];
for (const file of files) cpSync(file, resolve(target, file), {recursive:true});
const { supabaseTls } = await import(new URL('../dist/server/src/db/supabaseTls.mjs',import.meta.url).href);
supabaseTls();
console.log('SUPABASE_CA_DIST_OK');
const html = readFileSync(resolve(target,'public/index.html'),'utf8');
for (const [,source] of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) new Script(source);
const images = readdirSync(resolve(target,'public/images'));
if (images.length < 6 || !existsSync(resolve(target, 'server/src/start.mjs'))) throw Error('BUILD_INCOMPLETE');
console.log('Distribuição criada em dist. Scripts inline validados. Fotos:',images.length);
