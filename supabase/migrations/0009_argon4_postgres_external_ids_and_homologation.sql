-- =============================================================================
-- ARGON 4 — MISSÃO 09: COMPATIBILIDADE UUID/EXTERNAL_ID E HOMOLOGAÇÃO POSTGRESQL
-- Migration Incremental: 0009_argon4_postgres_external_ids_and_homologation.sql
-- =============================================================================
-- Pré-requisitos: Migrations 0001 a 0008 aplicadas em sequência.
-- Objetivo:
--   1. Adicionar coluna não-destrutiva `external_id TEXT` nas tabelas de catálogo
--      e cupons para preservar os identificadores legíveis da aplicação
--      (ex: 'est-forno-nobre-01', 'cat-*', 'prod-*', 'flav-*', 'crust-*', 'cup-*')
--      mantendo as chaves primárias e estrangeiras UUID nativas da Migration 0001.
--   2. Criar índices únicos parciais em `external_id` para lookup rápido e
--      idempotência no seed/upsert pelo adaptador PostgresOrderStore.
-- =============================================================================

BEGIN;

ALTER TABLE public.establishments
  ADD COLUMN IF NOT EXISTS external_id TEXT;

ALTER TABLE public.categories
  ADD COLUMN IF NOT EXISTS external_id TEXT;

ALTER TABLE public.pizza_sizes
  ADD COLUMN IF NOT EXISTS external_id TEXT;

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS external_id TEXT;

ALTER TABLE public.pizza_flavors
  ADD COLUMN IF NOT EXISTS external_id TEXT;

ALTER TABLE public.product_addons
  ADD COLUMN IF NOT EXISTS external_id TEXT;

ALTER TABLE public.coupons
  ADD COLUMN IF NOT EXISTS external_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_establishments_external_id
  ON public.establishments(external_id)
  WHERE external_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_external_id
  ON public.categories(external_id)
  WHERE external_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_pizza_sizes_external_id
  ON public.pizza_sizes(external_id)
  WHERE external_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_products_external_id
  ON public.products(external_id)
  WHERE external_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_pizza_flavors_external_id
  ON public.pizza_flavors(external_id)
  WHERE external_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_product_addons_external_id
  ON public.product_addons(external_id)
  WHERE external_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_coupons_external_id
  ON public.coupons(external_id)
  WHERE external_id IS NOT NULL;

COMMIT;

-- =============================================================================
-- ESTRATÉGIA DE ROLLBACK DOCUMENTADA (Não destrutiva):
--   BEGIN;
--   DROP INDEX IF EXISTS idx_establishments_external_id;
--   DROP INDEX IF EXISTS idx_categories_external_id;
--   DROP INDEX IF EXISTS idx_pizza_sizes_external_id;
--   DROP INDEX IF EXISTS idx_products_external_id;
--   DROP INDEX IF EXISTS idx_pizza_flavors_external_id;
--   DROP INDEX IF EXISTS idx_product_addons_external_id;
--   DROP INDEX IF EXISTS idx_coupons_external_id;
--   COMMIT;
-- =============================================================================
