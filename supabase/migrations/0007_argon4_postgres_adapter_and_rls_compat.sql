-- =============================================================================
-- ARGON 4 — MISSÃO 05: COMPATIBILIDADE DO ADAPTADOR POSTGRESQL/SUPABASE,
-- EVOLUÇÃO NÃO-DESTRUTIVA DE SCHEMA E HARDENING DE VIEWS RLS
-- Migration Incremental: 0007_argon4_postgres_adapter_and_rls_compat.sql
-- =============================================================================
-- Pré-requisitos: Migrations 0001 a 0006 aplicadas em sequência.
-- Objetivo:
--   1. Alinhar colunas operacionais em public.orders e public.order_items
--      para persistência direta pelo adaptador PostgresOrderStore (Node.js pg).
--   2. Configurar security_invoker = true na view pública
--      public.v_public_storefront_settings (PostgreSQL 15+ / Supabase).
--   3. Garantir existência de índices para consultas de idempotência e
--      rastreabilidade sem alterar migrations históricas.
-- =============================================================================

BEGIN;

-- 1. Alinhar colunas de rastreabilidade, pagamento e snapshot em public.orders
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS cash_change_amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (cash_change_amount_cents >= 0),
  ADD COLUMN IF NOT EXISTS pix_details JSONB,
  ADD COLUMN IF NOT EXISTS purchase_event_id TEXT,
  ADD COLUMN IF NOT EXISTS correlation_id TEXT,
  ADD COLUMN IF NOT EXISTS request_id TEXT;

-- 2. Alinhar colunas de identificação e sabores em public.order_items
ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS cart_item_id TEXT,
  ADD COLUMN IF NOT EXISTS is_pizza BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS selected_flavor_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 3. Garantir colunas de identificação e slug em public.establishments e public.products
CREATE INDEX IF NOT EXISTS idx_establishments_slug
  ON public.establishments(slug);

CREATE INDEX IF NOT EXISTS idx_orders_correlation_id
  ON public.orders(correlation_id)
  WHERE correlation_id IS NOT NULL;

-- 4. Configurar security_invoker na view pública higienizada (compatível com PostgreSQL 15+)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_views
     WHERE schemaname = 'public'
       AND viewname = 'v_public_storefront_settings'
  ) THEN
    EXECUTE 'ALTER VIEW public.v_public_storefront_settings SET (security_invoker = true)';
  END IF;
END
$$;

COMMIT;

-- =============================================================================
-- ESTRATÉGIA DE ROLLBACK DOCUMENTADA (Não destrutiva):
--   BEGIN;
--   DROP INDEX IF EXISTS idx_orders_correlation_id;
--   DROP INDEX IF EXISTS idx_establishments_slug;
--   COMMIT;
-- =============================================================================
