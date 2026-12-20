-- =============================================================================
-- ARGON 4 — NEON MISSÃO 17.1
-- MIGRATION 0012: CREDENCIAIS ADMINISTRATIVAS, INSCRIÇÕES WEB PUSH E FILA PERSISTENTE DE NOTIFICAÇÕES
-- =============================================================================
BEGIN;

-- 1. Usuários administrativos com hash scrypt + salt (nunca senha em texto plano)
CREATE TABLE IF NOT EXISTS public.admin_users (
  id TEXT PRIMARY KEY,
  establishment_id TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('platform_owner', 'establishment_admin', 'kitchen_operator')),
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_admin_users_est_email
  ON public.admin_users (establishment_id, email);

-- 2. Inscrições Web Push (VAPID) dos dispositivos autorizados da pizzaria
CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  id TEXT PRIMARY KEY,
  establishment_id TEXT NOT NULL,
  admin_user_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_success_at TIMESTAMPTZ,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_est_active
  ON public.push_subscriptions (establishment_id, is_active);

-- 3. Fila persistente de eventos de notificação de pedidos (deduplicação, retentativas e pós-restart)
CREATE TABLE IF NOT EXISTS public.order_notification_events (
  id TEXT PRIMARY KEY,
  establishment_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  public_code TEXT NOT NULL,
  event_type TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('sse', 'web_push')),
  target_subscription_id TEXT,
  dedup_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'dispatched', 'failed', 'expired_subscription')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  last_error TEXT,
  next_retry_at TIMESTAMPTZ,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  dispatched_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_order_notif_events_status_retry
  ON public.order_notification_events (status, next_retry_at, created_at);

CREATE INDEX IF NOT EXISTS idx_order_notif_events_order
  ON public.order_notification_events (establishment_id, order_id);

-- Segurança RLS Fail-Closed: bloquear qualquer acesso direto de anon/authenticated/PUBLIC
ALTER TABLE public.admin_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_notification_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.admin_users FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.push_subscriptions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.order_notification_events FROM PUBLIC, anon, authenticated;

COMMIT;
