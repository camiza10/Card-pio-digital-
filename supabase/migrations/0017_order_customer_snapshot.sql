-- O contato compartilhado por telefone pode mudar a cada compra.
-- Pedidos anteriores ficam sem consentimento presumido. Não copiar dados atuais para o passado.
BEGIN;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS customer_snapshot jsonb;
COMMENT ON COLUMN public.orders.customer_snapshot IS
  'Nome e escolhas registradas na compra. NULL representa pedidos antigos sem prova de consentimento.';
COMMIT;
