-- =============================================================================
-- ARGON 4 — MISSÃO 02: FLUXO REAL DE PEDIDOS, SEGURANÇA FINANCEIRA,
-- IDEMPOTÊNCIA ESTRITA, ISOLAMENTO E OUTBOX PERSISTENTE DE WHATSAPP
-- Migration Incremental: 0004_argon4_transactional_orders_hardening.sql
-- =============================================================================
-- Objetivo:
--   1. Tornar zip_code opcional em public.customer_addresses (compatível com Missão 05).
--   2. Adicionar colunas de segurança em public.orders:
--      - idempotency_payload_hash (impede reuso de chave com payload diferente)
--      - customer_scope_hash (impede colisão ou vazamento entre clientes distintos)
--      - access_token_hash (token criptográfico para consulta isolada do pedido)
--      - persistence_status ('received', 'persisted', 'failed')
--      - whatsapp_status ('not_configured', 'queued_outbox', 'sending', 'sent', 'delivered', 'read', 'failed')
--      - pricing_snapshot (snapshot auditável dos preços aplicados no servidor)
--   3. Adicionar constraints de limite de quantidade (1..50) e snapshot em public.order_items.
--   4. Criar tabela persistente public.whatsapp_outbox para processamento assíncrono confiável.
--   5. Substituir public.create_order_transactional corrigindo a vulnerabilidade de
--      manipulação de adicionais (nunca confiar em verified_addons_cents enviado pelo cliente;
--      consultar preços reais em public.product_addons e public.pizza_flavors).
-- =============================================================================

BEGIN;

-- 1. Compatibilizar endereço de entrega sem exigência de CEP
ALTER TABLE public.customer_addresses
  ALTER COLUMN zip_code SET DEFAULT '';

-- 2. Evoluir tabela public.orders com colunas de segurança, isolamento e ciclo de vida
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS idempotency_payload_hash TEXT,
  ADD COLUMN IF NOT EXISTS customer_scope_hash TEXT,
  ADD COLUMN IF NOT EXISTS access_token_hash TEXT,
  ADD COLUMN IF NOT EXISTS persistence_status TEXT NOT NULL DEFAULT 'persisted'
    CHECK (persistence_status IN ('received', 'persisted', 'failed')),
  ADD COLUMN IF NOT EXISTS whatsapp_status TEXT NOT NULL DEFAULT 'not_configured'
    CHECK (whatsapp_status IN ('not_configured', 'queued_outbox', 'sending', 'sent', 'delivered', 'read', 'failed')),
  ADD COLUMN IF NOT EXISTS pricing_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_status_check CHECK (
  status IN (
    'received',
    'persisted',
    'awaiting_processing',
    'awaiting_confirmation',
    'confirmed',
    'preparing',
    'ready',
    'out_for_delivery',
    'completed',
    'cancelled'
  )
);

CREATE INDEX IF NOT EXISTS idx_orders_idempotency_lookup
  ON public.orders(establishment_id, idempotency_key);

-- 3. Evoluir tabela public.order_items com limites estritos de quantidade e snapshot de preço
ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS item_index INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_half_and_half BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS unit_final_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (unit_final_price_cents >= 0),
  ADD COLUMN IF NOT EXISTS price_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.order_items DROP CONSTRAINT IF EXISTS chk_order_items_quantity_bounds;
ALTER TABLE public.order_items ADD CONSTRAINT chk_order_items_quantity_bounds
  CHECK (quantity >= 1 AND quantity <= 50);

-- 4. Criar tabela persistente de Outbox do WhatsApp
CREATE TABLE IF NOT EXISTS public.whatsapp_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  establishment_id UUID NOT NULL REFERENCES public.establishments(id) ON DELETE CASCADE,
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  deduplication_key TEXT NOT NULL UNIQUE,
  direction TEXT NOT NULL CHECK (direction IN ('to_merchant', 'to_customer')),
  stage TEXT NOT NULL,
  recipient_phone TEXT NOT NULL,
  message_body TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'not_configured'
    CHECK (status IN ('queued', 'not_configured', 'sending', 'sent', 'delivered', 'read', 'failed')),
  wa_message_id TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  next_retry_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_outbox_pending
  ON public.whatsapp_outbox(status, next_retry_at)
  WHERE status IN ('queued', 'failed');

ALTER TABLE public.whatsapp_outbox ENABLE ROW LEVEL SECURITY;

-- 5. Substituir public.create_order_transactional com recálculo 100% no banco
CREATE OR REPLACE FUNCTION public.create_order_transactional(
  p_establishment_id UUID,
  p_idempotency_key TEXT,
  p_customer JSONB,
  p_address JSONB,
  p_fulfillment_type TEXT,
  p_items JSONB,
  p_coupon_code TEXT,
  p_payment_method TEXT,
  p_cash_needs_change BOOLEAN,
  p_cash_change_for_cents INTEGER,
  p_customer_notes TEXT,
  p_attribution JSONB,
  p_event_id TEXT,
  p_idempotency_payload_hash TEXT DEFAULT NULL,
  p_customer_scope_hash TEXT DEFAULT NULL,
  p_access_token_hash TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_existing_order RECORD;
  v_settings RECORD;
  v_establishment RECORD;
  v_customer_id UUID;
  v_address_id UUID := NULL;
  v_order_id UUID;
  v_public_code TEXT;
  v_subtotal_cents INTEGER := 0;
  v_discount_cents INTEGER := 0;
  v_delivery_fee_cents INTEGER := 0;
  v_total_cents INTEGER := 0;
  v_coupon RECORD;
  v_coupon_id UUID := NULL;
  v_item JSONB;
  v_item_idx INTEGER := 0;
  v_qty INTEGER;
  v_product RECORD;
  v_size_code TEXT;
  v_size_record RECORD;
  v_flavor_id_text TEXT;
  v_flavor_record RECORD;
  v_flavor_count INTEGER;
  v_flavor_max_cents INTEGER;
  v_flavor_sum_cents INTEGER;
  v_flavor_price_cents INTEGER;
  v_resolved_flavors JSONB;
  v_dough_record RECORD;
  v_crust_record RECORD;
  v_addon_id_text TEXT;
  v_addon_record RECORD;
  v_resolved_addons JSONB;
  v_unit_price_cents INTEGER;
  v_addons_price_cents INTEGER;
  v_unit_final_price_cents INTEGER;
  v_line_total_cents INTEGER;
  v_estimated_minutes INTEGER;
  v_clean_phone TEXT;
  v_computed_scope_hash TEXT;
  v_computed_payload_hash TEXT;
  v_wa_initial_status TEXT;
BEGIN
  IF p_idempotency_key IS NULL OR length(trim(p_idempotency_key)) < 8 OR length(trim(p_idempotency_key)) > 128 THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(p_establishment_id::text || ':' || trim(p_idempotency_key)));

  v_clean_phone := regexp_replace(COALESCE(p_customer->>'phone', ''), '\D', '', 'g');
  v_computed_scope_hash := COALESCE(
    p_customer_scope_hash,
    encode(digest(p_establishment_id::text || ':' || v_clean_phone, 'sha256'), 'hex')
  );
  v_computed_payload_hash := COALESCE(
    p_idempotency_payload_hash,
    encode(digest(
      COALESCE(p_fulfillment_type, '') || '|' ||
      COALESCE(p_payment_method, '') || '|' ||
      COALESCE(p_coupon_code, '') || '|' ||
      COALESCE(p_address::text, '') || '|' ||
      COALESCE(p_items::text, ''),
      'sha256'
    ), 'hex')
  );

  -- 1. Verificar Idempotência com proteção contra colisão entre clientes e conflito de payload
  SELECT id, public_code, total_cents, status, persistence_status, whatsapp_status, payment_status,
         idempotency_payload_hash, customer_scope_hash
    INTO v_existing_order
    FROM public.orders
   WHERE establishment_id = p_establishment_id
     AND idempotency_key = trim(p_idempotency_key)
   LIMIT 1;

  IF FOUND THEN
    IF v_existing_order.customer_scope_hash IS NOT NULL
       AND v_existing_order.customer_scope_hash <> v_computed_scope_hash THEN
      RAISE EXCEPTION 'IDEMPOTENCY_CROSS_CUSTOMER_CONFLICT';
    END IF;

    IF v_existing_order.idempotency_payload_hash IS NOT NULL
       AND v_existing_order.idempotency_payload_hash <> v_computed_payload_hash THEN
      RAISE EXCEPTION 'IDEMPOTENCY_PAYLOAD_CONFLICT';
    END IF;

    RETURN jsonb_build_object(
      'idempotent_replay', true,
      'persisted', true,
      'order_id', v_existing_order.id,
      'public_code', v_existing_order.public_code,
      'total_cents', v_existing_order.total_cents,
      'status', v_existing_order.status,
      'persistence_status', v_existing_order.persistence_status,
      'whatsapp_status', v_existing_order.whatsapp_status,
      'payment_status', v_existing_order.payment_status
    );
  END IF;

  -- 2. Carregar Estabelecimento e Configurações Autorizadas
  SELECT * INTO v_establishment FROM public.establishments WHERE id = p_establishment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ESTABLISHMENT_NOT_FOUND';
  END IF;

  SELECT * INTO v_settings FROM public.store_settings WHERE establishment_id = p_establishment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STORE_SETTINGS_NOT_FOUND';
  END IF;

  -- 3. Validar Dados do Cliente
  IF p_customer IS NULL OR array_length(regexp_split_to_array(trim(COALESCE(p_customer->>'full_name', '')), '\s+'), 1) < 2 THEN
    RAISE EXCEPTION 'CUSTOMER_NAME_REQUIRED';
  END IF;

  IF length(v_clean_phone) < 10 OR length(v_clean_phone) > 11 THEN
    RAISE EXCEPTION 'CUSTOMER_PHONE_INVALID';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ORDER_ITEMS';
  END IF;

  IF jsonb_array_length(p_items) > 30 THEN
    RAISE EXCEPTION 'MAX_ORDER_ITEMS_EXCEEDED';
  END IF;

  -- 4. Upsert do Cliente
  INSERT INTO public.customers (
    establishment_id, full_name, phone, whatsapp_opt_in, lgpd_marketing_consent, lgpd_consent_at
  ) VALUES (
    p_establishment_id,
    trim(p_customer->>'full_name'),
    v_clean_phone,
    COALESCE((p_customer->>'whatsapp_opt_in')::boolean, true),
    COALESCE((p_customer->>'lgpd_consent')::boolean, false),
    CASE WHEN COALESCE((p_customer->>'lgpd_consent')::boolean, false) THEN now() ELSE NULL END
  )
  ON CONFLICT (establishment_id, phone)
  DO UPDATE SET
    full_name = EXCLUDED.full_name,
    whatsapp_opt_in = EXCLUDED.whatsapp_opt_in,
    updated_at = now()
  RETURNING id INTO v_customer_id;

  -- 5. Validar Modalidade Entrega vs Retirada e Taxa Autorizada por Bairro
  IF p_fulfillment_type = 'delivery' THEN
    IF NOT v_establishment.allow_delivery THEN
      RAISE EXCEPTION 'DELIVERY_DISABLED';
    END IF;

    IF p_address IS NULL
       OR COALESCE(trim(p_address->>'neighborhood'), '') = ''
       OR COALESCE(trim(p_address->>'street'), '') = ''
       OR COALESCE(trim(p_address->>'street_number'), '') = '' THEN
      RAISE EXCEPTION 'DELIVERY_ADDRESS_REQUIRED';
    END IF;

    SELECT (elem->>'fee_cents')::integer,
           COALESCE((elem->>'est_minutes')::integer, v_establishment.estimated_delivery_max)
      INTO v_delivery_fee_cents, v_estimated_minutes
      FROM jsonb_array_elements(v_settings.delivery_zones) AS elem
     WHERE COALESCE((elem->>'active')::boolean, true) = true
       AND lower(trim(elem->>'neighborhood')) = lower(trim(p_address->>'neighborhood'))
     LIMIT 1;

    IF NOT FOUND OR v_delivery_fee_cents IS NULL OR v_delivery_fee_cents < 0 THEN
      RAISE EXCEPTION 'UNAUTHORIZED_DELIVERY_NEIGHBORHOOD';
    END IF;

    INSERT INTO public.customer_addresses (
      customer_id, zip_code, street, street_number, complement, neighborhood, reference_point
    ) VALUES (
      v_customer_id,
      COALESCE(trim(p_address->>'zip_code'), ''),
      trim(p_address->>'street'),
      trim(p_address->>'street_number'),
      COALESCE(trim(p_address->>'complement'), ''),
      trim(p_address->>'neighborhood'),
      COALESCE(trim(p_address->>'reference_point'), '')
    ) RETURNING id INTO v_address_id;

  ELSIF p_fulfillment_type = 'pickup' THEN
    IF NOT v_establishment.allow_pickup THEN
      RAISE EXCEPTION 'PICKUP_DISABLED';
    END IF;
    v_delivery_fee_cents := 0;
    v_estimated_minutes := v_establishment.estimated_pickup_min;
  ELSE
    RAISE EXCEPTION 'INVALID_FULFILLMENT_TYPE';
  END IF;

  -- 6. Gerar código público único do pedido
  v_public_code := 'PZ-' || upper(substring(replace(gen_random_uuid()::text, '-', ''), 1, 6));
  v_wa_initial_status := CASE WHEN v_settings.whatsapp_cloud_enabled THEN 'queued_outbox' ELSE 'not_configured' END;

  -- 7. Criar cabeçalho do Pedido dentro da transação
  INSERT INTO public.orders (
    establishment_id, public_code, idempotency_key, idempotency_payload_hash,
    customer_scope_hash, access_token_hash, customer_id, address_id,
    fulfillment_type, status, persistence_status, whatsapp_status,
    subtotal_cents, discount_cents, delivery_fee_cents, total_cents,
    payment_method, payment_status, cash_needs_change, cash_change_for_cents,
    customer_notes, delivery_snapshot, estimated_minutes
  ) VALUES (
    p_establishment_id, v_public_code, trim(p_idempotency_key), v_computed_payload_hash,
    v_computed_scope_hash, p_access_token_hash, v_customer_id, v_address_id,
    p_fulfillment_type, 'awaiting_confirmation', 'persisted', v_wa_initial_status,
    0, 0, v_delivery_fee_cents, 0,
    p_payment_method,
    CASE WHEN p_payment_method = 'pix' THEN 'awaiting_pix' ELSE 'pending' END,
    COALESCE(p_cash_needs_change, false), p_cash_change_for_cents,
    COALESCE(trim(p_customer_notes), ''),
    CASE WHEN p_fulfillment_type = 'delivery' THEN p_address ELSE NULL END,
    v_estimated_minutes
  ) RETURNING id INTO v_order_id;

  -- 8. Validar e Inserir cada Item consultando exclusivamente preços do banco de dados
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_item_idx := v_item_idx + 1;

    IF (v_item->>'quantity') IS NULL OR (v_item->>'quantity') !~ '^\d+$' THEN
      RAISE EXCEPTION 'INVALID_ITEM_QUANTITY';
    END IF;
    v_qty := (v_item->>'quantity')::integer;
    IF v_qty < 1 OR v_qty > 50 THEN
      RAISE EXCEPTION 'INVALID_ITEM_QUANTITY';
    END IF;

    SELECT * INTO v_product
      FROM public.products
     WHERE id = (v_item->>'product_id')::uuid
       AND establishment_id = p_establishment_id
       AND is_deleted = false
       AND is_available = true;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRODUCT_NOT_FOUND_OR_UNAVAILABLE';
    END IF;

    v_unit_price_cents := COALESCE(v_product.promotional_price_cents, v_product.base_price_cents);
    v_addons_price_cents := 0;
    v_resolved_flavors := '[]'::jsonb;
    v_resolved_addons := '[]'::jsonb;
    v_dough_record := NULL;
    v_crust_record := NULL;
    v_flavor_count := 0;

    IF v_product.is_pizza THEN
      v_size_code := COALESCE(NULLIF(trim(v_item->>'pizza_size_code'), ''), 'grande');
      SELECT * INTO v_size_record
        FROM public.pizza_sizes
       WHERE establishment_id = p_establishment_id
         AND code = v_size_code
         AND is_active = true
       LIMIT 1;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'INVALID_PIZZA_SIZE';
      END IF;

      IF v_item->'selected_flavor_ids' IS NULL
         OR jsonb_typeof(v_item->'selected_flavor_ids') <> 'array'
         OR jsonb_array_length(v_item->'selected_flavor_ids') < 1 THEN
        RAISE EXCEPTION 'FLAVOR_REQUIRED';
      END IF;

      v_flavor_count := jsonb_array_length(v_item->'selected_flavor_ids');
      IF (NOT v_product.allow_half_and_half AND v_flavor_count > 1)
         OR v_flavor_count > LEAST(2, v_size_record.max_flavors) THEN
        RAISE EXCEPTION 'MAX_FLAVORS_EXCEEDED';
      END IF;

      v_flavor_max_cents := 0;
      v_flavor_sum_cents := 0;

      FOR v_flavor_id_text IN SELECT jsonb_array_elements_text(v_item->'selected_flavor_ids')
      LOOP
        SELECT * INTO v_flavor_record
          FROM public.pizza_flavors
         WHERE id = v_flavor_id_text::uuid
           AND establishment_id = p_establishment_id
           AND is_available = true;

        IF NOT FOUND THEN
          RAISE EXCEPTION 'FLAVOR_UNAVAILABLE';
        END IF;

        v_flavor_price_cents := COALESCE((v_flavor_record.prices_by_size_cents->>v_size_code)::integer, v_unit_price_cents);
        IF v_flavor_price_cents > v_flavor_max_cents THEN
          v_flavor_max_cents := v_flavor_price_cents;
        END IF;
        v_flavor_sum_cents := v_flavor_sum_cents + v_flavor_price_cents;

        v_resolved_flavors := v_resolved_flavors || jsonb_build_array(
          jsonb_build_object(
            'id', v_flavor_record.id,
            'name', v_flavor_record.name,
            'fraction', '1/' || v_flavor_count::text,
            'size_price_cents', v_flavor_price_cents
          )
        );
      END LOOP;

      IF v_flavor_count = 1 THEN
        v_unit_price_cents := v_flavor_max_cents;
      ELSE
        IF v_settings.half_pizza_pricing_rule = 'highest_price' THEN
          v_unit_price_cents := v_flavor_max_cents;
        ELSE
          v_unit_price_cents := round(v_flavor_sum_cents::numeric / v_flavor_count::numeric)::integer;
        END IF;
      END IF;

      IF v_item->>'selected_crust_id' IS NOT NULL AND trim(v_item->>'selected_crust_id') <> '' THEN
        SELECT * INTO v_crust_record
          FROM public.product_addons
         WHERE id = (v_item->>'selected_crust_id')::uuid
           AND establishment_id = p_establishment_id
           AND addon_group = 'crust'
           AND is_available = true;

        IF NOT FOUND THEN
          RAISE EXCEPTION 'INVALID_CRUST_OPTION';
        END IF;
        v_addons_price_cents := v_addons_price_cents + v_crust_record.price_cents;
      END IF;

      IF v_item->>'selected_dough_id' IS NOT NULL AND trim(v_item->>'selected_dough_id') <> '' THEN
        SELECT * INTO v_dough_record
          FROM public.product_addons
         WHERE id = (v_item->>'selected_dough_id')::uuid
           AND establishment_id = p_establishment_id
           AND addon_group = 'dough'
           AND is_available = true;

        IF NOT FOUND THEN
          RAISE EXCEPTION 'INVALID_DOUGH_OPTION';
        END IF;
        v_addons_price_cents := v_addons_price_cents + v_dough_record.price_cents;
      END IF;
    END IF;

    IF v_item->'selected_addon_ids' IS NOT NULL AND jsonb_typeof(v_item->'selected_addon_ids') = 'array' THEN
      FOR v_addon_id_text IN SELECT jsonb_array_elements_text(v_item->'selected_addon_ids')
      LOOP
        SELECT * INTO v_addon_record
          FROM public.product_addons
         WHERE id = v_addon_id_text::uuid
           AND establishment_id = p_establishment_id
           AND addon_group = 'extra_ingredient'
           AND is_available = true;

        IF NOT FOUND THEN
          RAISE EXCEPTION 'INVALID_EXTRA_ADDON';
        END IF;

        v_addons_price_cents := v_addons_price_cents + v_addon_record.price_cents;
        v_resolved_addons := v_resolved_addons || jsonb_build_array(
          jsonb_build_object(
            'id', v_addon_record.id,
            'name', v_addon_record.name,
            'price_cents', v_addon_record.price_cents
          )
        );
      END LOOP;
    END IF;

    v_unit_final_price_cents := v_unit_price_cents + v_addons_price_cents;
    v_line_total_cents := v_unit_final_price_cents * v_qty;
    v_subtotal_cents := v_subtotal_cents + v_line_total_cents;

    INSERT INTO public.order_items (
      order_id, item_index, product_id, product_name, quantity,
      pizza_size_code, pizza_size_name, is_half_and_half, pricing_rule_applied,
      selected_flavors, selected_dough, selected_crust, selected_addons,
      item_notes, unit_price_cents, addons_price_cents, unit_final_price_cents,
      line_total_cents, price_snapshot
    ) VALUES (
      v_order_id, v_item_idx, v_product.id, v_product.name, v_qty,
      CASE WHEN v_product.is_pizza THEN v_size_record.code ELSE NULL END,
      CASE WHEN v_product.is_pizza THEN v_size_record.name ELSE NULL END,
      COALESCE(v_flavor_count > 1, false),
      CASE WHEN NOT v_product.is_pizza THEN 'standard'
           WHEN v_flavor_count = 1 THEN 'single'
           ELSE v_settings.half_pizza_pricing_rule END,
      v_resolved_flavors,
      CASE WHEN v_dough_record IS NOT NULL THEN jsonb_build_object('id', v_dough_record.id, 'name', v_dough_record.name, 'price_cents', v_dough_record.price_cents) ELSE NULL END,
      CASE WHEN v_crust_record IS NOT NULL THEN jsonb_build_object('id', v_crust_record.id, 'name', v_crust_record.name, 'price_cents', v_crust_record.price_cents) ELSE NULL END,
      v_resolved_addons,
      COALESCE(trim(v_item->>'item_notes'), ''),
      v_unit_price_cents, v_addons_price_cents, v_unit_final_price_cents,
      v_line_total_cents,
      jsonb_build_object(
        'catalog_base_price_cents', v_product.base_price_cents,
        'catalog_promo_price_cents', v_product.promotional_price_cents,
        'verified_unit_price_cents', v_unit_price_cents,
        'verified_addons_price_cents', v_addons_price_cents,
        'verified_unit_final_price_cents', v_unit_final_price_cents
      )
    );
  END LOOP;

  -- 9. Validar Pedido Mínimo para Entrega
  IF p_fulfillment_type = 'delivery' AND v_subtotal_cents < v_establishment.min_order_cents THEN
    RAISE EXCEPTION 'MIN_ORDER_NOT_MET:%', v_establishment.min_order_cents;
  END IF;

  -- 10. Verificar Frete Grátis automático por valor mínimo da loja
  IF p_fulfillment_type = 'delivery' AND v_establishment.free_delivery_threshold_cents IS NOT NULL
     AND v_subtotal_cents >= v_establishment.free_delivery_threshold_cents THEN
    v_delivery_fee_cents := 0;
  END IF;

  -- 11. Validar Cupom de Desconto no Servidor
  IF p_coupon_code IS NOT NULL AND trim(p_coupon_code) <> '' THEN
    SELECT * INTO v_coupon
      FROM public.coupons
     WHERE establishment_id = p_establishment_id
       AND upper(code) = upper(trim(p_coupon_code))
       AND is_active = true
     FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'INVALID_COUPON_CODE';
    END IF;

    IF v_coupon.expires_at IS NOT NULL AND v_coupon.expires_at < now() THEN
      RAISE EXCEPTION 'COUPON_EXPIRED';
    END IF;

    IF v_coupon.usage_limit IS NOT NULL AND v_coupon.used_count >= v_coupon.usage_limit THEN
      RAISE EXCEPTION 'COUPON_USAGE_LIMIT_REACHED';
    END IF;

    IF v_subtotal_cents < v_coupon.min_order_cents THEN
      RAISE EXCEPTION 'COUPON_MIN_ORDER_NOT_MET';
    END IF;

    v_coupon_id := v_coupon.id;
    IF v_coupon.discount_type = 'percentage' THEN
      v_discount_cents := round((v_subtotal_cents * v_coupon.discount_value) / 100.0);
      IF v_coupon.max_discount_cents IS NOT NULL AND v_discount_cents > v_coupon.max_discount_cents THEN
        v_discount_cents := v_coupon.max_discount_cents;
      END IF;
    ELSIF v_coupon.discount_type = 'fixed_cents' THEN
      v_discount_cents := LEAST(v_coupon.discount_value, v_subtotal_cents);
    ELSIF v_coupon.discount_type = 'free_delivery' THEN
      v_delivery_fee_cents := 0;
      v_discount_cents := 0;
    END IF;

    UPDATE public.coupons SET used_count = used_count + 1 WHERE id = v_coupon.id;
  END IF;

  v_total_cents := GREATEST(v_subtotal_cents - v_discount_cents, 0) + v_delivery_fee_cents;

  -- 12. Validar Forma de Pagamento e Troco
  IF p_payment_method NOT IN ('pix', 'card_on_delivery', 'cash') THEN
    RAISE EXCEPTION 'INVALID_PAYMENT_METHOD';
  END IF;
  IF p_payment_method = 'cash' AND COALESCE(p_cash_needs_change, false) THEN
    IF p_cash_change_for_cents IS NULL OR p_cash_change_for_cents < v_total_cents THEN
      RAISE EXCEPTION 'INVALID_CASH_CHANGE_AMOUNT';
    END IF;
  END IF;

  -- 13. Atualizar totais e snapshot auditável no Pedido
  UPDATE public.orders
     SET subtotal_cents = v_subtotal_cents,
         discount_cents = v_discount_cents,
         delivery_fee_cents = v_delivery_fee_cents,
         total_cents = v_total_cents,
         coupon_id = v_coupon_id,
         coupon_code = CASE WHEN v_coupon_id IS NOT NULL THEN upper(trim(p_coupon_code)) ELSE NULL END,
         pricing_snapshot = jsonb_build_object(
           'half_pizza_pricing_rule', v_settings.half_pizza_pricing_rule,
           'subtotal_cents', v_subtotal_cents,
           'discount_cents', v_discount_cents,
           'delivery_fee_cents', v_delivery_fee_cents,
           'total_cents', v_total_cents,
           'verified_at', now()
         )
   WHERE id = v_order_id;

  -- 14. Registrar Pagamento e Histórico Inicial de Estados (received -> persisted)
  INSERT INTO public.payments (
    order_id, payment_method, status, amount_cents, pix_key_used, change_for_cents, change_amount_cents
  ) VALUES (
    v_order_id, p_payment_method,
    CASE WHEN p_payment_method = 'pix' THEN 'awaiting_pix' ELSE 'pending' END,
    v_total_cents,
    CASE WHEN p_payment_method = 'pix' THEN v_settings.pix_key ELSE NULL END,
    p_cash_change_for_cents,
    CASE WHEN p_cash_needs_change AND p_cash_change_for_cents > v_total_cents
         THEN p_cash_change_for_cents - v_total_cents ELSE 0 END
  );

  INSERT INTO public.order_status_history (
    order_id, previous_status, new_status, changed_by, notes, whatsapp_notification_triggered
  ) VALUES
    (v_order_id, NULL, 'received', 'checkout_backend', 'Pedido recebido e validado pelo servidor', false),
    (v_order_id, 'received', 'persisted', 'database_transaction', 'Pedido e itens gravados atomicamente no banco de dados', false);

  -- 15. Registrar Outbox Persistente do WhatsApp
  INSERT INTO public.whatsapp_outbox (
    establishment_id, order_id, deduplication_key, direction, stage, recipient_phone, message_body, status
  ) VALUES (
    p_establishment_id,
    v_order_id,
    'order:' || v_order_id::text || ':stage:merchant_order_received',
    'to_merchant',
    'merchant_order_received',
    COALESCE(v_settings.whatsapp_merchant_recipient_phone, v_establishment.whatsapp),
    'Novo pedido #' || v_public_code || ' persistido no banco.',
    CASE WHEN v_settings.whatsapp_cloud_enabled THEN 'queued' ELSE 'not_configured' END
  );

  RETURN jsonb_build_object(
    'idempotent_replay', false,
    'persisted', true,
    'order_id', v_order_id,
    'public_code', v_public_code,
    'subtotal_cents', v_subtotal_cents,
    'discount_cents', v_discount_cents,
    'delivery_fee_cents', v_delivery_fee_cents,
    'total_cents', v_total_cents,
    'status', 'awaiting_confirmation',
    'persistence_status', 'persisted',
    'whatsapp_status', v_wa_initial_status,
    'payment_status', CASE WHEN p_payment_method = 'pix' THEN 'awaiting_pix' ELSE 'pending' END,
    'estimated_minutes', v_estimated_minutes
  );
END;
$$;

COMMIT;

-- =============================================================================
-- ESTRATÉGIA DE ROLLBACK DOCUMENTADA (Não destrutiva):
--   BEGIN;
--   DROP TABLE IF EXISTS public.whatsapp_outbox;
--   ALTER TABLE public.order_items DROP CONSTRAINT IF EXISTS chk_order_items_quantity_bounds;
--   COMMIT;
-- =============================================================================
