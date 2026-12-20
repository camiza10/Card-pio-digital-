-- =============================================================================
-- ARGON 4 — MISSÃO 06: FINALIZAÇÃO DO CARDÁPIO DIGITAL DE UMA ÚNICA PIZZARIA
-- PERSISTÊNCIA COMPLETA DE CATÁLOGO, CONFIGURAÇÕES E INTEGRIDADE HISTÓRICA
-- Migration Incremental: 0008_argon4_single_pizzeria_catalog_persistence.sql
-- =============================================================================
-- Pré-requisitos: Migrations 0001 a 0007 aplicadas em sequência.
-- Objetivo:
--   1. Garantir colunas complementares em public.products (default_flavor_id,
--      fixed_size_code) e timestamps updated_at em categorias, tamanhos,
--      sabores e adicionais para administração persistente completa.
--   2. Garantir índices de ordenação para categorias, sabores e adicionais.
--   3. Preservar integridade referencial de pedidos históricos: produtos
--      vinculados a order_items utilizam soft delete (is_deleted = true).
-- =============================================================================

BEGIN;

-- 1. Colunas operacionais de produto para pizzas de sabor padrão e brotos
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS default_flavor_id TEXT,
  ADD COLUMN IF NOT EXISTS fixed_size_code TEXT;

-- 2. Timestamps de auditoria administrativa nas tabelas do catálogo
ALTER TABLE public.categories
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE public.pizza_sizes
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE public.pizza_flavors
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE public.product_addons
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- 3. Índices de ordenação para carregamento do cardápio público e administrativo
CREATE INDEX IF NOT EXISTS idx_categories_est_sort
  ON public.categories(establishment_id, sort_order)
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_pizza_flavors_est_sort
  ON public.pizza_flavors(establishment_id, sort_order)
  WHERE is_available = true;

CREATE INDEX IF NOT EXISTS idx_product_addons_est_group_sort
  ON public.product_addons(establishment_id, addon_group, sort_order)
  WHERE is_available = true;

COMMIT;

-- =============================================================================
-- ESTRATÉGIA DE ROLLBACK DOCUMENTADA (Não destrutiva):
--   BEGIN;
--   DROP INDEX IF EXISTS idx_categories_est_sort;
--   DROP INDEX IF EXISTS idx_pizza_flavors_est_sort;
--   DROP INDEX IF EXISTS idx_product_addons_est_group_sort;
--   COMMIT;
-- =============================================================================
