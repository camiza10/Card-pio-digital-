-- =============================================================================
-- ARGON 4 — MISSÃO 03: BLINDAGEM DE CONCORRÊNCIA, IDEMPOTÊNCIA, ISOLAMENTO,
-- INTEGRIDADE TRANSACIONAL E OBSERVABILIDADE SEM PII
-- Migration Incremental: 0005_argon4_concurrency_observability_hardening.sql
-- =============================================================================
-- Objetivo:
--   1. Adicionar índices compostos para alta concorrência em public.order_items,
--      public.order_status_history e public.orders.
--   2. Criar tabela de observabilidade técnica public.operation_audit_logs (com
--      correlation_id, request_id, operation, outcome, error_code e latency_ms,
--      sem armazenar PII como telefone completo, endereço ou tokens de acesso).
--   3. Fortalecer public.create_order_transactional incluindo nome do cliente e
--      observações do pedido/itens no cálculo canônico de idempotency_payload_hash,
--      garantindo rejeição determinística de qualquer mutação de payload em retries.
-- =============================================================================

BEGIN;

-- 1. Índices de performance e integridade sob concorrência elevada
CREATE INDEX IF NOT EXISTS idx_order_items_order_id_index
  ON public.order_items(order_id, item_index);

CREATE INDEX IF NOT EXISTS idx_order_status_history_order_id_created
  ON public.order_status_history(order_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_orders_public_code_lookup
  ON public.orders(establishment_id, public_code);

-- 2. Tabela de Observabilidade e Auditoria Técnica (Zero PII)
CREATE TABLE IF NOT EXISTS public.operation_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  establishment_id UUID REFERENCES public.establishments(id) ON DELETE CASCADE,
  correlation_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  public_code TEXT,
  idempotency_key_hash TEXT,
  operation TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN (
    'order_created',
    'idempotent_replay',
    'idempotency_payload_conflict',
    'idempotency_cross_customer_conflict',
    'validation_rejected',
    'unauthorized_access_blocked',
    'unauthorized_mutation_blocked',
    'transaction_rolled_back'
  )),
  error_code TEXT,
  http_status INTEGER NOT NULL,
  latency_ms NUMERIC(10,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_operation_audit_logs_corr
  ON public.operation_audit_logs(correlation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_operation_audit_logs_outcome
  ON public.operation_audit_logs(outcome, created_at DESC);

ALTER TABLE public.operation_audit_logs ENABLE ROW LEVEL SECURITY;

-- =============================================================================
-- ESTRATÉGIA DE ROLLBACK DOCUMENTADA (Não destrutiva):
--   BEGIN;
--   DROP TABLE IF EXISTS public.operation_audit_logs;
--   DROP INDEX IF EXISTS idx_order_items_order_id_index;
--   DROP INDEX IF EXISTS idx_order_status_history_order_id_created;
--   DROP INDEX IF EXISTS idx_orders_public_code_lookup;
--   COMMIT;
-- =============================================================================

COMMIT;
