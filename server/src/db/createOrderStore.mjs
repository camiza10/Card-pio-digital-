/**
 * ARGON 4 — INTERFACE COMUM DE PERSISTÊNCIA (FÁBRICA DE ORDER STORE — Missão 05)
 *
 * Seleciona explicitamente o driver de banco de dados via configuração de ambiente:
 * - DATABASE_DRIVER=sqlite   -> Desenvolvimento e testes locais (SqliteOrderStore ACID)
 * - DATABASE_DRIVER=postgres -> Homologação e produção (PostgresOrderStore com pg.Pool)
 *
 * REGRA CRÍTICA (Fail-Closed):
 * Nunca realizar fallback silencioso de PostgreSQL para SQLite quando
 * DATABASE_DRIVER=postgres estiver selecionado.
 */
import os from 'node:os';
import path from 'node:path';
import { SqliteOrderStore } from './sqliteOrderStore.mjs';
import { PostgresOrderStore } from './postgresOrderStore.mjs';

export function resolveDatabaseDriver(explicitDriver = null) {
  const raw = String(explicitDriver || process.env.DATABASE_DRIVER || 'sqlite').trim().toLowerCase();
  if (raw === 'sqlite' || raw === 'sqlite3') {
    return 'sqlite';
  }
  if (raw === 'postgres' || raw === 'postgresql') {
    return 'postgres';
  }
  throw new Error(`INVALID_DATABASE_DRIVER: Driver "${raw}" não suportado. Utilize "sqlite" ou "postgres".`);
}

export function createOrderStore(options = {}) {
  if (options.orderStore) {
    return options.orderStore;
  }

  const driver = resolveDatabaseDriver(options.databaseDriver);

  if (driver === 'postgres') {
    // Sem fallback silencioso: se DATABASE_URL estiver ausente ou inválida, lança erro explícito imediatamente
    return new PostgresOrderStore({
      connectionString: options.databaseUrl ?? process.env.DATABASE_URL,
      max: options.pgPoolMax,
      connectionTimeoutMillis: options.pgConnectionTimeoutMs,
      idleTimeoutMillis: options.pgIdleTimeoutMs,
      statement_timeout: options.pgStatementTimeoutMs,
      query_timeout: options.pgQueryTimeoutMs,
      ssl: options.pgSsl,
      pgModule: options.pgModule,
      pool: options.pgPool
    });
  }

  const dbPath =
    options.dbPath ||
    process.env.ARGON4_SQLITE_PATH ||
    path.join(os.tmpdir(), `argon4-isolated-${process.pid}-${Date.now()}.sqlite`);

  return new SqliteOrderStore(dbPath);
}
