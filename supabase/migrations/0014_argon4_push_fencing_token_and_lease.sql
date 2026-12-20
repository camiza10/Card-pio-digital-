-- =============================================================================
-- ARGON 4 — NEON MISSÃO 20
-- MIGRATION 0014: FENCING TOKEN E IDENTIDADE EXCLUSIVA DE CLAIM (LEASE) NO WORKER WEB PUSH
-- =============================================================================
BEGIN;

ALTER TABLE public.order_notification_events
  ADD COLUMN IF NOT EXISTS claim_token TEXT,
  ADD COLUMN IF NOT EXISTS fencing_token BIGINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_order_notif_events_fencing
  ON public.order_notification_events (id, claim_token, fencing_token);

COMMIT;
