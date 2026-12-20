/**
 * [LEGADO — NÃO UTILIZAR DIRETAMENTE]
 * Este arquivo foi substituído pelo fluxo oficial unificado de homologação PostgreSQL:
 *   npm run homolog:pg   (-> scripts/run-postgres-homologation.mjs)
 *
 * Mantido apenas como encaminhador seguro para evitar uso acidental de rotina obsoleta.
 */
console.warn('[DEPRECATED] scripts/homologate-staging-pg.mjs é legado. Utilize o comando oficial único: npm run homolog:pg (scripts/run-postgres-homologation.mjs).');
await import('./run-postgres-homologation.mjs');
