-- =============================================================================
-- ARGON 4 — NEON MISSÃO 17.2
-- MIGRATION 0013: REIVINDICAÇÃO ATÔMICA (LEASE/PROCESSING) PARA WORKER WEB PUSH
-- =============================================================================
BEGIN;

ALTER TABLE public.order_notification_events
  ADD COLUMN IF NOT EXISTS claimed_by TEXT,
  ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ;

-- Expandir constraint de status de forma idempotente para suportar estado 'processing'
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  SELECT c.conname
    INTO v_conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
   WHERE n.nspname = 'public'
     AND t.relname = 'order_notification_events'
     AND c.contype = 'c'
     AND pg_get_constraintdef(c.oid) LIKE '%expired_subscription%'
   LIMIT 1;

  IF v_conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.order_notification_events DROP CONSTRAINT %I', v_conname);
  END IF;
END $$;

ALTER TABLE public.order_notification_events
  ADD CONSTRAINT chk_order_notification_events_status
  CHECK (status IN ('pending', 'processing', 'dispatched', 'failed', 'expired_subscription'));

CREATE INDEX IF NOT EXISTS idx_order_notif_events_claimable
  ON public.order_notification_events (channel, status, next_retry_at, lease_expires_at, created_at);

COMMIT;
