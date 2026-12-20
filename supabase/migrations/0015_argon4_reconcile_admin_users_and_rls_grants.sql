-- =============================================================================
-- ARGON 4 — NEON MISSÃO 25.1 (AUD-25-01 / AUD-25-03)
-- MIGRATION 0015: RECONCILIAÇÃO DEFINITIVA DE public.admin_users, PAPÉIS RLS E GRANTS MÍNIMOS
-- =============================================================================
-- Pré-requisitos: Migrations 0001–0014 aplicadas em sequência.
-- Objetivo:
--   1. Reconciliar o schema de public.admin_users (criado com UUID/full_name na 0001
--      e ignorado silenciosamente pelo CREATE TABLE IF NOT EXISTS da 0012), preservando
--      UUID em id/establishment_id, adicionando display_name, password_salt, updated_at
--      e external_id via ALTER TABLE explícito e seguro para bancos novos ou existentes.
--   2. Reconciliar a constraint de role em public.admin_users e a função
--      public.current_user_has_establishment_role para aceitar tanto os papéis RLS
--      canônicos ('owner', 'manager', 'kitchen', 'operator') quanto os papéis da camada
--      de aplicação ('platform_owner', 'establishment_admin', 'kitchen_operator').
--   3. Separar explicitamente privilégios de tabelas estritamente backend-only (zero
--      grants para anon/authenticated/PUBLIC) de tabelas acessíveis por authenticated
--      sob RLS (zero grants para anon/PUBLIC e apenas grants mínimos para authenticated).
-- =============================================================================

BEGIN;

-- 1. Reconciliar colunas de public.admin_users via ALTER TABLE explícito (preservando UUID e dados existentes)
ALTER TABLE public.admin_users
  ADD COLUMN IF NOT EXISTS display_name TEXT,
  ADD COLUMN IF NOT EXISTS password_salt TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS external_id TEXT;

UPDATE public.admin_users
   SET display_name = COALESCE(NULLIF(btrim(display_name), ''), full_name, email)
 WHERE display_name IS NULL OR btrim(display_name) = '';

ALTER TABLE public.admin_users
  ALTER COLUMN display_name SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_users_external_id
  ON public.admin_users (external_id)
  WHERE external_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_admin_users_est_email
  ON public.admin_users (establishment_id, email);

-- 2. Reconciliar CHECK constraint de role em public.admin_users (compatível com 0001/0006 e 0012/app)
DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'admin_users'
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) ILIKE '%role%'
  LOOP
    EXECUTE format('ALTER TABLE public.admin_users DROP CONSTRAINT %I', v_con.conname);
  END LOOP;
END $$;

ALTER TABLE public.admin_users
  ADD CONSTRAINT chk_admin_users_role
  CHECK (
    role IN (
      'owner',
      'manager',
      'kitchen',
      'operator',
      'platform_owner',
      'establishment_admin',
      'kitchen_operator'
    )
  );

-- 3. Atualizar função auxiliar RLS com mapeamento consistente entre papéis de aplicação e papéis canônicos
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
       AND (
         au.role = ANY(p_allowed_roles)
         OR (
           CASE au.role
             WHEN 'platform_owner' THEN 'owner'
             WHEN 'establishment_admin' THEN 'owner'
             WHEN 'kitchen_operator' THEN 'kitchen'
             ELSE au.role
           END
         ) = ANY(p_allowed_roles)
       )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.current_user_has_establishment_role(UUID, TEXT[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.current_user_has_establishment_role(UUID, TEXT[]) TO authenticated, service_role;

-- 4. Garantir postura de privilégios exata e consistente (compatível com Supabase e PostgreSQL puro)
-- 4.1 Tabelas estritamente backend-only: ZERO privilégios para anon, authenticated e PUBLIC
REVOKE ALL ON TABLE
  public.revoked_admin_sessions,
  public.distributed_rate_limits,
  public.push_subscriptions,
  public.order_notification_events,
  public.webhook_events_dedup
FROM PUBLIC, anon, authenticated;

-- 4.2 Tabelas acessíveis por authenticated sob RLS: ZERO privilégios para anon e PUBLIC;
-- limpar grants amplos padrão e conceder apenas privilégios mínimos alinhados às policies da 0006
REVOKE ALL ON TABLE
  public.orders,
  public.order_items,
  public.payments,
  public.customers,
  public.customer_addresses,
  public.whatsapp_outbox,
  public.operation_audit_logs,
  public.store_settings,
  public.admin_users,
  public.coupons
FROM PUBLIC, anon, authenticated;

GRANT SELECT, UPDATE ON TABLE public.orders TO authenticated;
GRANT SELECT ON TABLE public.order_items TO authenticated;
GRANT SELECT, UPDATE ON TABLE public.payments TO authenticated;
GRANT SELECT ON TABLE public.customers TO authenticated;
GRANT SELECT ON TABLE public.customer_addresses TO authenticated;
GRANT SELECT ON TABLE public.whatsapp_outbox TO authenticated;
GRANT SELECT ON TABLE public.operation_audit_logs TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.store_settings TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.admin_users TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.coupons TO authenticated;

COMMIT;
