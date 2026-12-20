-- =============================================================================
-- ARGON 4 — MISSÃO 02: REORGANIZAÇÃO COMPLETA DAS CATEGORIAS DO CARDÁPIO
-- Migration Incremental: 0003_argon4_category_reorganization.sql
-- Objetivo:
--   1. Definir exclusivamente as 5 categorias principais ativas na ordem oficial:
--      (1) Pizzas Tradicionais, (2) Pizzas Doces, (3) Brotos, (4) Combos, (5) Bebidas.
--   2. Transferir pizzas salgadas de "Pizzas Especiais Forno a Lenha" para "Pizzas Tradicionais".
--   3. Desativar categorias antigas ("pizzas-especiais", "porcoes-entradas", "sobremesas")
--      da navegação pública sem excluir produtos nem quebrar integridade referencial.
--   4. Preservar integralmente sobremesas individuais e entradas/cornicciones no banco.
-- =============================================================================

BEGIN;

-- 1. Adicionar coluna opcional de auditoria para registrar a categoria de origem / status de acervo
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS previous_category_slug TEXT,
  ADD COLUMN IF NOT EXISTS catalog_preservation_note TEXT;

-- 2. Garantir a existência da categoria "Brotos" (sort_order = 3)
INSERT INTO public.categories (establishment_id, slug, name, description, category_type, sort_order, is_active)
SELECT
  id,
  'brotos',
  'Brotos',
  'Pizzas individuais de 25cm (4 fatias) assadas no forno a lenha com fermentação natural 48h',
  'pizza_savory',
  3,
  true
FROM public.establishments
ON CONFLICT (establishment_id, slug)
DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  sort_order = 3,
  is_active = true;

-- 3. Atualizar nomes e ordem exata das 5 categorias principais ativas:
--    1. Pizzas Tradicionais
--    2. Pizzas Doces
--    3. Brotos
--    4. Combos
--    5. Bebidas
UPDATE public.categories
   SET name = 'Pizzas Tradicionais',
       description = 'Pizzas salgadas clássicas e especiais assadas no forno a lenha com ingredientes selecionados',
       sort_order = 1,
       is_active = true
 WHERE slug = 'pizzas-tradicionais';

UPDATE public.categories
   SET name = 'Pizzas Doces',
       description = 'Pizzas doces artesanais com chocolate belga legítimo e frutas frescas',
       sort_order = 2,
       is_active = true
 WHERE slug = 'pizzas-doces';

UPDATE public.categories
   SET name = 'Brotos',
       sort_order = 3,
       is_active = true
 WHERE slug = 'brotos';

UPDATE public.categories
   SET name = 'Combos',
       description = 'Combos promocionais e combinações de pizzas com bebidas',
       sort_order = 4,
       is_active = true
 WHERE slug = 'combos';

UPDATE public.categories
   SET name = 'Bebidas',
       description = 'Refrigerantes, sucos, águas e cervejas geladas',
       sort_order = 5,
       is_active = true
 WHERE slug = 'bebidas';

-- 4. Transferir produtos salgados de "Pizzas Especiais Forno a Lenha" ('pizzas-especiais')
--    para "Pizzas Tradicionais" ('pizzas-tradicionais'), preservando todos os seus dados
UPDATE public.products p
   SET category_id = c_trad.id,
       previous_category_slug = 'pizzas-especiais',
       catalog_preservation_note = 'Transferido de Pizzas Especiais Forno a Lenha para Pizzas Tradicionais na Missão 02',
       updated_at = now()
  FROM public.categories c_esp,
       public.categories c_trad
 WHERE p.category_id = c_esp.id
   AND c_esp.slug = 'pizzas-especiais'
   AND c_trad.slug = 'pizzas-tradicionais'
   AND c_esp.establishment_id = c_trad.establishment_id;

-- 5. Marcar produtos de "Sobremesas Individuais" e "Entradas & Cornicciones" como preservados
--    no acervo (sem excluí-los e sem forçá-los artificialmente nas 5 categorias)
UPDATE public.products p
   SET previous_category_slug = c_old.slug,
       catalog_preservation_note = CASE
         WHEN c_old.slug = 'sobremesas' THEN 'Sobremesa individual preservada integralmente no banco (sem categoria de sobremesas na navegação principal)'
         WHEN c_old.slug = 'porcoes-entradas' THEN 'Entrada/Corniccione preservado integralmente no banco (não é pizza tradicional nem broto)'
         ELSE 'Preservado na Missão 02'
       END,
       updated_at = now()
  FROM public.categories c_old
 WHERE p.category_id = c_old.id
   AND c_old.slug IN ('sobremesas', 'porcoes-entradas');

-- 6. Desativar as categorias antigas para que nunca apareçam na navegação principal
UPDATE public.categories
   SET is_active = false
 WHERE slug IN ('pizzas-especiais', 'porcoes-entradas', 'sobremesas');

COMMIT;
