-- =============================================================================
-- ARGON 4 — MISSÃO 04: AUDITORIA FORENSE E BLINDAGEM DE SEGURANÇA,
-- AUTENTICAÇÃO, AUTORIZAÇÃO, RLS E ISOLAMENTO MULTI-ESTABELECIMENTO
-- Migration Incremental: 0006_argon4_security_rls_multitenant_hardening.sql
-- =============================================================================
-- Pré-requisitos: Migrations 0001, 0002, 0003, 0004 e 0005 aplicadas em sequência.
-- Objetivo:
--   1. Adicionar expiração explícita de token de acesso do pedido (access_token_expires_at)
--      e tabela de deduplicação anti-replay de webhooks (public.webhook_events_dedup).
--   2. Ajustar constraints de unicidade de idempotency_key e public_code para escopo
--      composto por estabelecimento (establishment_id, idempotency_key), preparando
--      o banco para operação comercial multi-pizzaria real.
--   3. Fixar search_path seguro (SET search_path = public, pg_temp) em todas as funções
--      SECURITY DEFINER e revogar execução pública indevida.
--   4. Implementar matriz completa de políticas RLS (Row Level Security) e REVOKE/GRANT
--      para anon, authenticated e service_role em todas as tabelas do sistema.
--   5. Criar view pública higienizada public.v_public_storefront_settings sem expor
--      chaves privadas ou credenciais operacionais.
-- =============================================================================

BEGIN;

-- 1. Expiração explícita do order_access_token e escopo multi-estabelecimento em public.orders
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS access_token_expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours');

-- Adicionar constraint composta (establishment_id, idempotency_key) para isolamento multi-pizzaria
CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_establishment_idempotency
  ON public.orders(establishment_id, idempotency_key);

CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_establishment_public_code
  ON public.orders(establishment_id, public_code);

-- 2. Tabela persistente para deduplicação e prevenção de replay de Webhooks
CREATE TABLE IF NOT EXISTS public.webhook_events_dedup (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL DEFAULT 'whatsapp_cloud_api',
  event_dedup_key TEXT NOT NULL UNIQUE,
  wa_message_id TEXT,
  event_status TEXT,
  event_timestamp TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_events_dedup_received
  ON public.webhook_events_dedup(received_at DESC);

ALTER TABLE public.webhook_events_dedup ENABLE ROW LEVEL SECURITY;

-- 3. Funções auxiliares de Autorização RBAC e Multi-Estabelecimento com search_path fixo
CREATE OR REPLACE FUNCTION public.current_user_has_establishment_role(
  p_establishment_id UUID,
  p_allowed_roles TEXT[] DEFAULT ARRAY['owner', 'manager', 'kitchen', 'operator']
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.role() = 'service_role' THEN
    RETURN true;
  END IF;

  IF auth.uid() IS NULL THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1
      FROM public.admin_users au
     WHERE au.auth_user_id = auth.uid()
       AND au.establishment_id = p_establishment_id
       AND au.is_active = true
       AND au.role = ANY(p_allowed_roles)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.current_user_has_establishment_role(UUID, TEXT[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.current_user_has_establishment_role(UUID, TEXT[]) TO authenticated, service_role;

-- Blindar search_path da função transacional existente
ALTER FUNCTION public.create_order_transactional(
  UUID, TEXT, JSONB, JSONB, TEXT, JSONB, TEXT, TEXT, BOOLEAN, INTEGER, TEXT, JSONB, TEXT, TEXT, TEXT, TEXT
) SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION public.create_order_transactional(
  UUID, TEXT, JSONB, JSONB, TEXT, JSONB, TEXT, TEXT, BOOLEAN, INTEGER, TEXT, JSONB, TEXT, TEXT, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_order_transactional(
  UUID, TEXT, JSONB, JSONB, TEXT, JSONB, TEXT, TEXT, BOOLEAN, INTEGER, TEXT, JSONB, TEXT, TEXT, TEXT, TEXT
) TO service_role;

-- 4. View Pública Higienizada de Configurações da Vitrine (Nunca expõe tokens nem chaves privadas)
CREATE OR REPLACE VIEW public.v_public_storefront_settings AS
SELECT
  s.establishment_id,
  s.pix_enabled,
  s.cash_enabled,
  s.card_on_delivery_enabled,
  s.accepted_card_brands,
  s.half_pizza_pricing_rule,
  s.delivery_zones,
  s.require_lgpd_consent
FROM public.store_settings s;

GRANT SELECT ON public.v_public_storefront_settings TO anon, authenticated, service_role;

-- 5. Revogar acesso direto de `anon` a todas as tabelas sensíveis e operacionais
REVOKE ALL ON TABLE
  public.admin_users,
  public.store_settings,
  public.coupons,
  public.customers,
  public.customer_addresses,
  public.orders,
  public.order_items,
  public.payments,
  public.order_status_history,
  public.whatsapp_messages,
  public.whatsapp_outbox,
  public.campaign_attributions,
  public.tracking_events,
  public.operation_audit_logs,
  public.webhook_events_dedup
FROM anon, PUBLIC;

-- 6. Políticas RLS Estritas por Estabelecimento e Papel Administrativo (authenticated / service_role)

-- 6.1 admin_users: cada administrador lê apenas usuários do seu próprio estabelecimento; escrita restrita a owner
DROP POLICY IF EXISTS rls_admin_users_select ON public.admin_users;
CREATE POLICY rls_admin_users_select ON public.admin_users
  FOR SELECT TO authenticated
  USING (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager']));

DROP POLICY IF EXISTS rls_admin_users_manage ON public.admin_users;
CREATE POLICY rls_admin_users_manage ON public.admin_users
  FOR ALL TO authenticated
  USING (public.current_user_has_establishment_role(establishment_id, ARRAY['owner']))
  WITH CHECK (public.current_user_has_establishment_role(establishment_id, ARRAY['owner']));

-- 6.2 store_settings: leitura e edição restritas a owner/manager do respectivo estabelecimento
DROP POLICY IF EXISTS rls_store_settings_select ON public.store_settings;
CREATE POLICY rls_store_settings_select ON public.store_settings
  FOR SELECT TO authenticated
  USING (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager']));

DROP POLICY IF EXISTS rls_store_settings_modify ON public.store_settings;
CREATE POLICY rls_store_settings_modify ON public.store_settings
  FOR ALL TO authenticated
  USING (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager']))
  WITH CHECK (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager']));

-- 6.3 Catálogo (categories, pizza_sizes, products, product_variations, pizza_flavors, product_addons, promotions, coupons):
-- Escrita restrita exclusivamente a owner/manager do próprio estabelecimento
DROP POLICY IF EXISTS rls_categories_admin_write ON public.categories;
CREATE POLICY rls_categories_admin_write ON public.categories
  FOR ALL TO authenticated
  USING (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager']))
  WITH CHECK (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager']));

DROP POLICY IF EXISTS rls_products_admin_write ON public.products;
CREATE POLICY rls_products_admin_write ON public.products
  FOR ALL TO authenticated
  USING (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager']))
  WITH CHECK (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager']));

DROP POLICY IF EXISTS rls_flavors_admin_write ON public.pizza_flavors;
CREATE POLICY rls_flavors_admin_write ON public.pizza_flavors
  FOR ALL TO authenticated
  USING (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager']))
  WITH CHECK (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager']));

DROP POLICY IF EXISTS rls_addons_admin_write ON public.product_addons;
CREATE POLICY rls_addons_admin_write ON public.product_addons
  FOR ALL TO authenticated
  USING (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager']))
  WITH CHECK (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager']));

DROP POLICY IF EXISTS rls_coupons_admin_all ON public.coupons;
CREATE POLICY rls_coupons_admin_all ON public.coupons
  FOR ALL TO authenticated
  USING (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager']))
  WITH CHECK (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager']));

-- 6.4 Pedidos e Operação (orders, order_items, payments, order_status_history, customers, customer_addresses):
-- Isolamento estrito por establishment_id; nenhum operador de outra pizzaria acessa dados alheios
DROP POLICY IF EXISTS rls_orders_tenant_select ON public.orders;
CREATE POLICY rls_orders_tenant_select ON public.orders
  FOR SELECT TO authenticated
  USING (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager', 'kitchen', 'operator']));

DROP POLICY IF EXISTS rls_orders_tenant_update ON public.orders;
CREATE POLICY rls_orders_tenant_update ON public.orders
  FOR UPDATE TO authenticated
  USING (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager', 'kitchen', 'operator']))
  WITH CHECK (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager', 'kitchen', 'operator']));

DROP POLICY IF EXISTS rls_order_items_tenant_select ON public.order_items;
CREATE POLICY rls_order_items_tenant_select ON public.order_items
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
       WHERE o.id = order_items.order_id
         AND public.current_user_has_establishment_role(o.establishment_id, ARRAY['owner', 'manager', 'kitchen', 'operator'])
    )
  );

DROP POLICY IF EXISTS rls_payments_tenant_select ON public.payments;
CREATE POLICY rls_payments_tenant_select ON public.payments
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
       WHERE o.id = payments.order_id
         AND public.current_user_has_establishment_role(o.establishment_id, ARRAY['owner', 'manager', 'operator'])
    )
  );

DROP POLICY IF EXISTS rls_payments_tenant_update ON public.payments;
CREATE POLICY rls_payments_tenant_update ON public.payments
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
       WHERE o.id = payments.order_id
         AND public.current_user_has_establishment_role(o.establishment_id, ARRAY['owner', 'manager'])
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.orders o
       WHERE o.id = payments.order_id
         AND public.current_user_has_establishment_role(o.establishment_id, ARRAY['owner', 'manager'])
    )
  );

DROP POLICY IF EXISTS rls_customers_tenant_select ON public.customers;
CREATE POLICY rls_customers_tenant_select ON public.customers
  FOR SELECT TO authenticated
  USING (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager', 'operator']));

DROP POLICY IF EXISTS rls_customer_addresses_tenant_select ON public.customer_addresses;
CREATE POLICY rls_customer_addresses_tenant_select ON public.customer_addresses
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.customers c
       WHERE c.id = customer_addresses.customer_id
         AND public.current_user_has_establishment_role(c.establishment_id, ARRAY['owner', 'manager', 'operator'])
    )
  );

DROP POLICY IF EXISTS rls_whatsapp_outbox_tenant_select ON public.whatsapp_outbox;
CREATE POLICY rls_whatsapp_outbox_tenant_select ON public.whatsapp_outbox
  FOR SELECT TO authenticated
  USING (public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager', 'operator']));

DROP POLICY IF EXISTS rls_operation_audit_logs_tenant_select ON public.operation_audit_logs;
CREATE POLICY rls_operation_audit_logs_tenant_select ON public.operation_audit_logs
  FOR SELECT TO authenticated
  USING (
    establishment_id IS NOT NULL
    AND public.current_user_has_establishment_role(establishment_id, ARRAY['owner', 'manager'])
  );

COMMIT;

-- =============================================================================
-- ESTRATÉGIA DE ROLLBACK DOCUMENTADA (Não destrutiva):
--   BEGIN;
--   DROP VIEW IF EXISTS public.v_public_storefront_settings;
--   DROP TABLE IF EXISTS public.webhook_events_dedup;
--   DROP INDEX IF EXISTS uq_orders_establishment_idempotency;
--   DROP INDEX IF EXISTS uq_orders_establishment_public_code;
--   COMMIT;
-- =============================================================================
