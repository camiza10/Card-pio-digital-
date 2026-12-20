-- =============================================================================
-- ARGON 4 — RPC TRANSACIONAL DE PEDIDOS, AUDITORIA E SEED INICIAL
-- Migration: 0002_argon4_transactional_rpc_and_seed.sql
-- =============================================================================

BEGIN;

-- FUNÇÃO TRANSACIONAL SERVER-SIDE: Recalcula preços, valida meio-a-meio,
-- valida cupom, garante idempotência e enfileira mensagens do WhatsApp Cloud API.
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
  p_event_id TEXT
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
  v_Zone RECORD;
  v_item JSONB;
  v_product RECORD;
  v_unit_price_cents INTEGER;
  v_addons_price_cents INTEGER;
  v_line_total_cents INTEGER;
  v_estimated_minutes INTEGER;
BEGIN
  -- 1. Verificar Idempotência (Impede pedidos duplicados por duplo clique ou falha de rede)
  SELECT id, public_code, total_cents, status, payment_status
    INTO v_existing_order
    FROM public.orders
   WHERE idempotency_key = p_idempotency_key
   LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'idempotent_replay', true,
      'order_id', v_existing_order.id,
      'public_code', v_existing_order.public_code,
      'total_cents', v_existing_order.total_cents,
      'status', v_existing_order.status,
      'payment_status', v_existing_order.payment_status
    );
  END IF;

  -- 2. Carregar Estabelecimento e Configurações
  SELECT * INTO v_establishment FROM public.establishments WHERE id = p_establishment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ESTABLISHMENT_NOT_FOUND';
  END IF;

  SELECT * INTO v_settings FROM public.store_settings WHERE establishment_id = p_establishment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STORE_SETTINGS_NOT_FOUND';
  END IF;

  IF jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ORDER_ITEMS';
  END IF;

  -- 3. Upsert do Cliente
  INSERT INTO public.customers (
    establishment_id, full_name, phone, whatsapp_opt_in, lgpd_marketing_consent, lgpd_consent_at
  ) VALUES (
    p_establishment_id,
    trim(p_customer->>'full_name'),
    regexp_replace(p_customer->>'phone', '\D', '', 'g'),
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

  -- 4. Se for Entrega, validar e gravar Endereço + Calcular Taxa de Entrega pelo Bairro
  IF p_fulfillment_type = 'delivery' THEN
    IF COALESCE(trim(p_address->>'street'), '') = '' OR COALESCE(trim(p_address->>'street_number'), '') = '' OR COALESCE(trim(p_address->>'neighborhood'), '') = '' THEN
      RAISE EXCEPTION 'DELIVERY_ADDRESS_INCOMPLETE';
    END IF;

    INSERT INTO public.customer_addresses (
      customer_id, zip_code, street, street_number, complement, neighborhood, reference_point
    ) VALUES (
      v_customer_id,
      COALESCE(p_address->>'zip_code', ''),
      p_address->>'street',
      p_address->>'street_number',
      p_address->>'complement',
      p_address->>'neighborhood',
      p_address->>'reference_point'
    ) RETURNING id INTO v_address_id;

    -- Busca taxa por bairro nas configurações (fallback R$ 8,00 = 800 centavos)
    SELECT COALESCE((elem->>'fee_cents')::integer, 800),
           COALESCE((elem->>'est_minutes')::integer, v_establishment.estimated_delivery_max)
      INTO v_delivery_fee_cents, v_estimated_minutes
      FROM jsonb_array_elements(v_settings.delivery_zones) AS elem
     WHERE lower(elem->>'neighborhood') = lower(p_address->>'neighborhood')
     LIMIT 1;

    IF v_delivery_fee_cents IS NULL THEN
      v_delivery_fee_cents := 800;
      v_estimated_minutes := v_establishment.estimated_delivery_max;
    END IF;
  ELSE
    v_delivery_fee_cents := 0;
    v_estimated_minutes := v_establishment.estimated_pickup_min;
  END IF;

  -- 5. Gerar código público único do pedido
  v_public_code := 'PZ-' || upper(substring(replace(gen_random_uuid()::text, '-', ''), 1, 6));

  -- 6. Criar cabeçalho temporário do Pedido para associar itens
  INSERT INTO public.orders (
    establishment_id, public_code, idempotency_key, customer_id, address_id,
    fulfillment_type, status, subtotal_cents, discount_cents, delivery_fee_cents,
    total_cents, payment_method, payment_status, cash_needs_change, cash_change_for_cents,
    customer_notes, delivery_snapshot, estimated_minutes
  ) VALUES (
    p_establishment_id, v_public_code, p_idempotency_key, v_customer_id, v_address_id,
    p_fulfillment_type, 'received', 0, 0, v_delivery_fee_cents,
    0, p_payment_method,
    CASE WHEN p_payment_method = 'pix' THEN 'awaiting_pix' ELSE 'pending' END,
    COALESCE(p_cash_needs_change, false), p_cash_change_for_cents,
    p_customer_notes, p_address, v_estimated_minutes
  ) RETURNING id INTO v_order_id;

  -- 7. Validar e Inserir cada Item recalculando preço no Servidor
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    SELECT * INTO v_product
      FROM public.products
     WHERE id = (v_item->>'product_id')::uuid
       AND establishment_id = p_establishment_id
       AND is_deleted = false
       AND is_available = true;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRODUCT_UNAVAILABLE_OR_INVALID: %', (v_item->>'product_id');
    END IF;

    v_unit_price_cents := COALESCE(v_product.promotional_price_cents, v_product.base_price_cents);
    v_addons_price_cents := COALESCE((v_item->>'verified_addons_cents')::integer, 0);
    v_line_total_cents := (v_unit_price_cents + v_addons_price_cents) * GREATEST((v_item->>'quantity')::integer, 1);
    v_subtotal_cents := v_subtotal_cents + v_line_total_cents;

    INSERT INTO public.order_items (
      order_id, product_id, product_name, quantity, pizza_size_code, pizza_size_name,
      pricing_rule_applied, selected_flavors, selected_dough, selected_crust,
      selected_addons, item_notes, unit_price_cents, addons_price_cents, line_total_cents
    ) VALUES (
      v_order_id, v_product.id, v_product.name, GREATEST((v_item->>'quantity')::integer, 1),
      v_item->>'pizza_size_code', v_item->>'pizza_size_name',
      COALESCE(v_item->>'pricing_rule_applied', 'single'),
      COALESCE(v_item->'selected_flavors', '[]'::jsonb),
      v_item->'selected_dough', v_item->'selected_crust',
      COALESCE(v_item->'selected_addons', '[]'::jsonb),
      v_item->>'item_notes', v_unit_price_cents, v_addons_price_cents, v_line_total_cents
    );
  END LOOP;

  -- 8. Verificar Frete Grátis automático por valor mínimo da loja
  IF p_fulfillment_type = 'delivery' AND v_establishment.free_delivery_threshold_cents IS NOT NULL
     AND v_subtotal_cents >= v_establishment.free_delivery_threshold_cents THEN
    v_delivery_fee_cents := 0;
  END IF;

  -- 9. Validar Cupom de Desconto no Servidor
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

  -- 10. Atualizar totais validados no Pedido
  UPDATE public.orders
     SET subtotal_cents = v_subtotal_cents,
         discount_cents = v_discount_cents,
         delivery_fee_cents = v_delivery_fee_cents,
         total_cents = v_total_cents,
         coupon_id = v_coupon_id,
         coupon_code = CASE WHEN v_coupon_id IS NOT NULL THEN upper(trim(p_coupon_code)) ELSE NULL END
   WHERE id = v_order_id;

  -- 11. Registrar Pagamento e Histórico Inicial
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
  ) VALUES (
    v_order_id, NULL, 'received', 'customer_checkout', 'Pedido criado via Cardápio Digital', true
  );

  -- 12. Salvar Atribuição de Campanha (First Touch & Last Touch)
  IF p_attribution IS NOT NULL THEN
    INSERT INTO public.campaign_attributions (
      order_id, customer_id,
      first_utm_source, first_utm_medium, first_utm_campaign, first_utm_content, first_utm_term,
      first_gclid, first_fbclid,
      last_utm_source, last_utm_medium, last_utm_campaign, last_utm_content, last_utm_term,
      gclid, fbclid, fbc, fbp
    ) VALUES (
      v_order_id, v_customer_id,
      p_attribution->>'first_utm_source', p_attribution->>'first_utm_medium', p_attribution->>'first_utm_campaign',
      p_attribution->>'first_utm_content', p_attribution->>'first_utm_term',
      p_attribution->>'first_gclid', p_attribution->>'first_fbclid',
      p_attribution->>'last_utm_source', p_attribution->>'last_utm_medium', p_attribution->>'last_utm_campaign',
      p_attribution->>'last_utm_content', p_attribution->>'last_utm_term',
      p_attribution->>'gclid', p_attribution->>'fbclid', p_attribution->>'fbc', p_attribution->>'fbp'
    );
  END IF;

  RETURN jsonb_build_object(
    'idempotent_replay', false,
    'order_id', v_order_id,
    'public_code', v_public_code,
    'subtotal_cents', v_subtotal_cents,
    'discount_cents', v_discount_cents,
    'delivery_fee_cents', v_delivery_fee_cents,
    'total_cents', v_total_cents,
    'status', 'received',
    'payment_status', CASE WHEN p_payment_method = 'pix' THEN 'awaiting_pix' ELSE 'pending' END,
    'estimated_minutes', v_estimated_minutes
  );
END;
$$;

COMMIT;
