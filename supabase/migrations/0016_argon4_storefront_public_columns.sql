-- A view da 0006 tornou-se security_invoker na 0007. Ela requer privilégios
-- por coluna e uma política SELECT para anon. Não autorizar SELECT da tabela.
BEGIN;
GRANT SELECT (establishment_id, pix_enabled, cash_enabled, card_on_delivery_enabled,
  accepted_card_brands, half_pizza_pricing_rule, delivery_zones, require_lgpd_consent)
  ON public.store_settings TO anon;

DROP POLICY IF EXISTS rls_public_storefront_columns ON public.store_settings;
CREATE POLICY rls_public_storefront_columns ON public.store_settings
  FOR SELECT TO anon USING (true);

-- Se o ambiente já concedeu algo mais amplo a anon, bloquear a instalação.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.store_settings'::regclass
      AND a.attnum > 0 AND NOT a.attisdropped
      AND a.attname NOT IN ('establishment_id','pix_enabled','cash_enabled','card_on_delivery_enabled',
        'accepted_card_brands','half_pizza_pricing_rule','delivery_zones','require_lgpd_consent')
      AND has_column_privilege('anon', a.attrelid, a.attnum, 'SELECT')
  ) THEN
    RAISE EXCEPTION 'EXCESSIVE_STORE_SETTINGS_PRIVILEGE';
  END IF;
END $$;
COMMIT;
