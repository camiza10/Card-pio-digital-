-- =============================================================================
-- ARGON 4 — MISSÃO 16.1.1: PERSISTÊNCIA DE SESSÕES ADMINISTRATIVAS REVOGADAS
-- Migration Incremental: 0010_argon4_revoked_sessions_persistence.sql
-- =============================================================================
-- Pré-requisitos: Migrations 0001 a 0009 aplicadas em sequência.
-- Objetivo:
--   1. Criar tabela `public.revoked_admin_sessions` para armazenar de forma
--      persistente os identificadores `jti` de sessões administrativas revogadas
--      até o seu timestamp natural de expiração (`expires_at`).
--   2. Garantir que a evicção de entradas antigas da cache em memória do
--      servidor Node.js (`maxRevokedSessionEntries`) nunca permita que um token
--      ainda válido e previamente revogado volte a ser aceito (Risco A).
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.revoked_admin_sessions (
  jti TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_revoked_admin_sessions_expires_at
  ON public.revoked_admin_sessions(expires_at);

ALTER TABLE public.revoked_admin_sessions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.revoked_admin_sessions FROM anon, authenticated, PUBLIC;

COMMIT;

-- =============================================================================
-- ESTRATÉGIA DE ROLLBACK DOCUMENTADA (Não destrutiva):
--   BEGIN;
--   DROP INDEX IF EXISTS idx_revoked_admin_sessions_expires_at;
--   COMMIT;
-- =============================================================================
