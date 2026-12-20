-- =============================================================================
-- ARGON 4 — MISSÃO 16.4: RATE LIMIT DISTRIBUÍDO COMPARTILHADO ENTRE INSTÂNCIAS
-- Migration Incremental: 0011_argon4_distributed_rate_limits.sql
-- =============================================================================
-- Pré-requisitos: Migrations 0001 a 0010 aplicadas em sequência.
-- Objetivo:
--   1. Criar tabela `public.distributed_rate_limits` para contabilização atômica
--      de buckets de rate limit e brute force entre múltiplas réplicas Node.js.
--   2. Garantir RLS habilitado e revogação total de acesso para anon/authenticated.
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.distributed_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL CHECK (count >= 0),
  reset_at_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_distributed_rate_limits_reset
  ON public.distributed_rate_limits(reset_at_ms);

ALTER TABLE public.distributed_rate_limits ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.distributed_rate_limits FROM anon, authenticated, PUBLIC;

COMMIT;

-- =============================================================================
-- ESTRATÉGIA DE ROLLBACK DOCUMENTADA (Não destrutiva):
--   BEGIN;
--   DROP INDEX IF EXISTS idx_distributed_rate_limits_reset;
--   COMMIT;
-- =============================================================================
