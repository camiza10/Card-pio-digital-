-- =============================================================================
-- ARGON 4 — SISTEMA DE CARDÁPIO DIGITAL E PEDIDOS ONLINE PARA PIZZARIA
-- Migration: 0001_argon4_pizzeria_schema.sql
-- Banco de Dados: PostgreSQL 15+ / Supabase (RLS + Transactional RPC)
-- =============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. ESTABELECIMENTO (Multi-tenant / Storefront Identity)
CREATE TABLE IF NOT EXISTS public.establishments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  logo_url TEXT,
  hero_image_url TEXT,
  phone TEXT NOT NULL,
  whatsapp TEXT NOT NULL,
  address_street TEXT NOT NULL,
  address_number TEXT NOT NULL,
  address_neighborhood TEXT NOT NULL,
  address_city TEXT NOT NULL DEFAULT 'Ubatuba',
  address_state TEXT NOT NULL DEFAULT 'SP',
  address_zip TEXT NOT NULL,
  is_open_override BOOLEAN,
  opening_hours JSONB NOT NULL DEFAULT '[]'::jsonb,
  operating_days INTEGER[] NOT NULL DEFAULT '{0,1,2,3,4,5,6}',
  estimated_delivery_min INTEGER NOT NULL DEFAULT 35,
  estimated_delivery_max INTEGER NOT NULL DEFAULT 50,
  estimated_pickup_min INTEGER NOT NULL DEFAULT 20,
  min_order_cents INTEGER NOT NULL DEFAULT 3500,
  free_delivery_threshold_cents INTEGER DEFAULT 12000,
  allow_pickup BOOLEAN NOT NULL DEFAULT true,
  allow_delivery BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. USUÁRIOS ADMINISTRATIVOS (RBAC: owner, manager, kitchen, operator)
CREATE TABLE IF NOT EXISTS public.admin_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  establishment_id UUID NOT NULL REFERENCES public.establishments(id) ON DELETE CASCADE,
  auth_user_id UUID UNIQUE,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'kitchen', 'operator')),
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. CONFIGURAÇÕES DO ESTABELECIMENTO (Pix, Pagamentos, WhatsApp Cloud API, Marketing IDs, Taxas por Bairro)
CREATE TABLE IF NOT EXISTS public.store_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  establishment_id UUID NOT NULL UNIQUE REFERENCES public.establishments(id) ON DELETE CASCADE,
  -- Configurações Pix (Direto para a pizzaria, sem intermediário obrigatório)
  pix_enabled BOOLEAN NOT NULL DEFAULT true,
  pix_key TEXT NOT NULL,
  pix_key_type TEXT NOT NULL CHECK (pix_key_type IN ('cnpj', 'cpf', 'email', 'phone', 'evp')),
  pix_holder_name TEXT NOT NULL,
  pix_bank_name TEXT,
  -- Formas de Pagamento na Entrega/Retirada
  cash_enabled BOOLEAN NOT NULL DEFAULT true,
  card_on_delivery_enabled BOOLEAN NOT NULL DEFAULT true,
  accepted_card_brands TEXT[] NOT NULL DEFAULT '{Visa,Mastercard,Elo,VR,Alelo}',
  -- Regra de cobrança de Pizzas Meio-a-Meio ('highest_price' ou 'average')
  half_pizza_pricing_rule TEXT NOT NULL DEFAULT 'highest_price' CHECK (half_pizza_pricing_rule IN ('highest_price', 'average')),
  -- Taxas de entrega por bairro (JSONB array: [{ neighborhood, fee_cents, est_minutes, active }])
  delivery_zones JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Integração Oficial WhatsApp Cloud API
  whatsapp_cloud_enabled BOOLEAN NOT NULL DEFAULT false,
  whatsapp_phone_number_id TEXT,
  whatsapp_business_account_id TEXT,
  whatsapp_merchant_recipient_phone TEXT,
  whatsapp_auto_notify_stages JSONB NOT NULL DEFAULT '{"received":true,"confirmed":true,"preparing":true,"out_for_delivery":true,"ready_for_pickup":true,"completed":true}'::jsonb,
  -- Rastreamento e Marketing Digital
  ga4_measurement_id TEXT,
  gtm_container_id TEXT,
  google_ads_conversion_id TEXT,
  google_ads_conversion_label TEXT,
  meta_pixel_id TEXT,
  meta_capi_enabled BOOLEAN NOT NULL DEFAULT false,
  require_lgpd_consent BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 4. CATEGORIAS DO CARDÁPIO
CREATE TABLE IF NOT EXISTS public.categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  establishment_id UUID NOT NULL REFERENCES public.establishments(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  category_type TEXT NOT NULL DEFAULT 'standard' CHECK (category_type IN ('pizza_savory', 'pizza_sweet', 'combo', 'beverage', 'dessert', 'portion', 'standard')),
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (establishment_id, slug)
);

-- 5. TAMANHOS DE PIZZA (Pequena/Broto, Média, Grande, Família)
CREATE TABLE IF NOT EXISTS public.pizza_sizes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  establishment_id UUID NOT NULL REFERENCES public.establishments(id) ON DELETE CASCADE,
  code TEXT NOT NULL, -- 'broto', 'media', 'grande', 'familia'
  name TEXT NOT NULL,
  slices INTEGER NOT NULL,
  max_flavors INTEGER NOT NULL DEFAULT 2 CHECK (max_flavors BETWEEN 1 AND 4),
  base_multiplier NUMERIC(5,2) NOT NULL DEFAULT 1.00,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (establishment_id, code)
);

-- 6. PRODUTOS DO CARDÁPIO
CREATE TABLE IF NOT EXISTS public.products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  establishment_id UUID NOT NULL REFERENCES public.establishments(id) ON DELETE CASCADE,
  category_id UUID NOT NULL REFERENCES public.categories(id) ON DELETE RESTRICT,
  sku TEXT,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  image_url TEXT,
  is_pizza BOOLEAN NOT NULL DEFAULT false,
  allow_half_and_half BOOLEAN NOT NULL DEFAULT false,
  base_price_cents INTEGER NOT NULL CHECK (base_price_cents >= 0),
  promotional_price_cents INTEGER CHECK (promotional_price_cents IS NULL OR promotional_price_cents >= 0),
  promo_badge_text TEXT,
  portion_label TEXT,
  prep_time_minutes INTEGER DEFAULT 25,
  is_featured BOOLEAN NOT NULL DEFAULT false,
  is_available BOOLEAN NOT NULL DEFAULT true,
  is_deleted BOOLEAN NOT NULL DEFAULT false,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 7. VARIAÇÕES DE PREÇO POR TAMANHO / PRODUTO
CREATE TABLE IF NOT EXISTS public.product_variations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  pizza_size_id UUID REFERENCES public.pizza_sizes(id) ON DELETE CASCADE,
  name TEXT NOT NULL, -- ex: 'Broto (4 fatias)', 'Média (6 fatias)', 'Grande (8 fatias)', 'Família (12 fatias)'
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  promotional_price_cents INTEGER CHECK (promotional_price_cents IS NULL OR promotional_price_cents >= 0),
  is_available BOOLEAN NOT NULL DEFAULT true,
  sort_order INTEGER NOT NULL DEFAULT 0
);

-- 8. SABORES DE PIZZA (Para combinação 1/1, 1/2, 1/3, 1/4)
CREATE TABLE IF NOT EXISTS public.pizza_flavors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  establishment_id UUID NOT NULL REFERENCES public.establishments(id) ON DELETE CASCADE,
  product_id UUID REFERENCES public.products(id) ON DELETE SET NULL,
  flavor_category TEXT NOT NULL DEFAULT 'tradicional' CHECK (flavor_category IN ('tradicional', 'especial', 'doce')),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  image_url TEXT,
  prices_by_size_cents JSONB NOT NULL DEFAULT '{}'::jsonb, -- ex: {"broto":3990,"media":5490,"grande":6890,"familia":8490}
  is_available BOOLEAN NOT NULL DEFAULT true,
  sort_order INTEGER NOT NULL DEFAULT 0
);

-- 9. MASSAS E BORDAS RECHEADAS / ADICIONAIS
CREATE TABLE IF NOT EXISTS public.product_addons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  establishment_id UUID NOT NULL REFERENCES public.establishments(id) ON DELETE CASCADE,
  addon_group TEXT NOT NULL CHECK (addon_group IN ('dough', 'crust', 'extra_ingredient', 'beverage_upsell')),
  name TEXT NOT NULL,
  description TEXT,
  price_cents INTEGER NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  is_required BOOLEAN NOT NULL DEFAULT false,
  max_quantity INTEGER NOT NULL DEFAULT 1,
  is_available BOOLEAN NOT NULL DEFAULT true,
  sort_order INTEGER NOT NULL DEFAULT 0
);

-- 10. CARROSSEL PROMOCIONAL E OFERTAS DESTACADAS
CREATE TABLE IF NOT EXISTS public.promotions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  establishment_id UUID NOT NULL REFERENCES public.establishments(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL,
  badge_text TEXT NOT NULL,
  promo_type TEXT NOT NULL CHECK (promo_type IN ('combo', 'free_delivery', 'coupon', 'limited_time', 'special_offer')),
  image_url TEXT,
  original_price_cents INTEGER,
  promo_price_cents INTEGER,
  target_product_id UUID REFERENCES public.products(id) ON DELETE SET NULL,
  target_category_slug TEXT,
  coupon_code TEXT,
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT true,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 11. CUPONS DE DESCONTO (Validação Estrita no Servidor)
CREATE TABLE IF NOT EXISTS public.coupons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  establishment_id UUID NOT NULL REFERENCES public.establishments(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  description TEXT NOT NULL,
  discount_type TEXT NOT NULL CHECK (discount_type IN ('percentage', 'fixed_cents', 'free_delivery')),
  discount_value INTEGER NOT NULL CHECK (discount_value >= 0),
  min_order_cents INTEGER NOT NULL DEFAULT 0,
  max_discount_cents INTEGER,
  usage_limit INTEGER,
  used_count INTEGER NOT NULL DEFAULT 0,
  starts_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (establishment_id, code)
);

-- 12. CLIENTES (Guest Checkout sem exigir senha, identificado por WhatsApp/Telefone)
CREATE TABLE IF NOT EXISTS public.customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  establishment_id UUID NOT NULL REFERENCES public.establishments(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  whatsapp_opt_in BOOLEAN NOT NULL DEFAULT true,
  lgpd_marketing_consent BOOLEAN NOT NULL DEFAULT false,
  lgpd_consent_at TIMESTAMPTZ,
  total_orders INTEGER NOT NULL DEFAULT 0,
  total_spent_cents INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (establishment_id, phone)
);

-- 13. ENDEREÇOS DOS CLIENTES
CREATE TABLE IF NOT EXISTS public.customer_addresses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  zip_code TEXT NOT NULL,
  street TEXT NOT NULL,
  street_number TEXT NOT NULL,
  complement TEXT,
  neighborhood TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT 'Ubatuba',
  state TEXT NOT NULL DEFAULT 'SP',
  reference_point TEXT,
  is_default BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 14. PEDIDOS (Com Chave de Idempotência para impedir duplo clique / duplicidade)
CREATE TABLE IF NOT EXISTS public.orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  establishment_id UUID NOT NULL REFERENCES public.establishments(id) ON DELETE CASCADE,
  order_number SERIAL,
  public_code TEXT NOT NULL UNIQUE, -- ex: 'PZ-9042'
  idempotency_key TEXT NOT NULL UNIQUE,
  customer_id UUID NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  address_id UUID REFERENCES public.customer_addresses(id) ON DELETE SET NULL,
  fulfillment_type TEXT NOT NULL CHECK (fulfillment_type IN ('delivery', 'pickup')),
  status TEXT NOT NULL DEFAULT 'received' CHECK (
    status IN (
      'received',
      'awaiting_confirmation',
      'confirmed',
      'preparing',
      'ready',
      'out_for_delivery',
      'completed',
      'cancelled'
    )
  ),
  subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0),
  discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  delivery_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee_cents >= 0),
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  coupon_id UUID REFERENCES public.coupons(id) ON DELETE SET NULL,
  coupon_code TEXT,
  payment_method TEXT NOT NULL CHECK (payment_method IN ('pix', 'card_on_delivery', 'cash')),
  payment_status TEXT NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('pending', 'awaiting_pix', 'confirmed', 'refunded')),
  cash_needs_change BOOLEAN NOT NULL DEFAULT false,
  cash_change_for_cents INTEGER,
  customer_notes TEXT,
  delivery_snapshot JSONB,
  estimated_minutes INTEGER NOT NULL DEFAULT 45,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 15. ITENS DO PEDIDO (Com personalizações, tamanhos, sabores meio-a-meio, massa, borda e adicionais)
CREATE TABLE IF NOT EXISTS public.order_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  product_name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  pizza_size_code TEXT,
  pizza_size_name TEXT,
  pricing_rule_applied TEXT, -- 'single', 'highest_price', 'average'
  selected_flavors JSONB NOT NULL DEFAULT '[]'::jsonb,
  selected_dough JSONB,
  selected_crust JSONB,
  selected_addons JSONB NOT NULL DEFAULT '[]'::jsonb,
  item_notes TEXT,
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  addons_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (addons_price_cents >= 0),
  line_total_cents INTEGER NOT NULL CHECK (line_total_cents >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 16. PAGAMENTOS (Registro e confirmação manual de Pix/Dinheiro/Cartão no painel)
CREATE TABLE IF NOT EXISTS public.payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL UNIQUE REFERENCES public.orders(id) ON DELETE CASCADE,
  payment_method TEXT NOT NULL CHECK (payment_method IN ('pix', 'card_on_delivery', 'cash')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'awaiting_pix', 'confirmed', 'cancelled')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  pix_key_used TEXT,
  pix_copy_paste_payload TEXT,
  confirmed_by_admin_id UUID REFERENCES public.admin_users(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ,
  change_for_cents INTEGER,
  change_amount_cents INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 17. HISTÓRICO DE STATUS DO PEDIDO (Auditoria completa de transições)
CREATE TABLE IF NOT EXISTS public.order_status_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  previous_status TEXT,
  new_status TEXT NOT NULL,
  changed_by TEXT NOT NULL DEFAULT 'system',
  notes TEXT,
  whatsapp_notification_triggered BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 18. MENSAGENS WHATSAPP CLOUD API (Fila, Status, Webhooks, Retentativas e Deduplicação C-09)
CREATE TABLE IF NOT EXISTS public.whatsapp_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  deduplication_key TEXT NOT NULL UNIQUE, -- ex: 'order:<id>:stage:confirmed' ou 'order:<id>:merchant_alert'
  direction TEXT NOT NULL CHECK (direction IN ('to_merchant', 'to_customer')),
  stage TEXT NOT NULL CHECK (
    stage IN (
      'merchant_order_received',
      'customer_order_received',
      'customer_order_confirmed',
      'customer_order_preparing',
      'customer_order_out_for_delivery',
      'customer_order_ready_for_pickup',
      'customer_order_completed'
    )
  ),
  recipient_phone TEXT NOT NULL,
  template_name TEXT,
  message_body TEXT NOT NULL,
  wa_message_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'delivered', 'read', 'failed', 'not_configured')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_retry_at TIMESTAMPTZ,
  last_error TEXT,
  fencing_token BIGINT NOT NULL DEFAULT 0,
  sent_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 19. DADOS DE ATRIBUIÇÃO DE CAMPANHAS (First-Touch & Last-Touch UTM / GCLID / FBCLID / FBP / FBC)
CREATE TABLE IF NOT EXISTS public.campaign_attributions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL UNIQUE REFERENCES public.orders(id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  -- First Touch
  first_utm_source TEXT,
  first_utm_medium TEXT,
  first_utm_campaign TEXT,
  first_utm_content TEXT,
  first_utm_term TEXT,
  first_gclid TEXT,
  first_fbclid TEXT,
  first_landing_url TEXT,
  first_referrer TEXT,
  first_touch_at TIMESTAMPTZ,
  -- Last Touch
  last_utm_source TEXT,
  last_utm_medium TEXT,
  last_utm_campaign TEXT,
  last_utm_content TEXT,
  last_utm_term TEXT,
  gclid TEXT,
  fbclid TEXT,
  fbc TEXT,
  fbp TEXT,
  user_agent TEXT,
  client_ip_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 20. EVENTOS DE RASTREAMENTO (GA4, GTM, Google Ads, Meta Pixel & Conversions API com event_id único)
CREATE TABLE IF NOT EXISTS public.tracking_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  establishment_id UUID NOT NULL REFERENCES public.establishments(id) ON DELETE CASCADE,
  order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  event_id TEXT NOT NULL UNIQUE, -- Garante deduplicação Browser Pixel <-> Server CAPI e GA4 purchase
  event_name TEXT NOT NULL,
  ga4_event_name TEXT,
  meta_event_name TEXT,
  currency TEXT NOT NULL DEFAULT 'BRL',
  value_cents INTEGER NOT NULL DEFAULT 0,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  consent_granted BOOLEAN NOT NULL DEFAULT false,
  browser_dispatched BOOLEAN NOT NULL DEFAULT false,
  server_capi_dispatched BOOLEAN NOT NULL DEFAULT false,
  server_capi_status TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ÍNDICES DE PERFORMANCE E INTEGRIDADE
CREATE INDEX IF NOT EXISTS idx_products_category_sort ON public.products(category_id, sort_order) WHERE is_deleted = false;
CREATE INDEX IF NOT EXISTS idx_orders_establishment_status ON public.orders(establishment_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_retry ON public.whatsapp_messages(status, next_retry_at) WHERE status IN ('queued', 'failed');
CREATE INDEX IF NOT EXISTS idx_campaign_attributions_utm ON public.campaign_attributions(last_utm_source, last_utm_campaign);

-- ROW LEVEL SECURITY (RLS)
ALTER TABLE public.establishments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.store_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pizza_sizes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_variations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pizza_flavors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.product_addons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promotions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coupons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.campaign_attributions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tracking_events ENABLE ROW LEVEL SECURITY;

-- Políticas de Leitura Pública apenas para Catálogo Ativo (Cardápio Público)
CREATE POLICY public_read_establishments ON public.establishments FOR SELECT USING (true);
CREATE POLICY public_read_categories ON public.categories FOR SELECT USING (is_active = true);
CREATE POLICY public_read_pizza_sizes ON public.pizza_sizes FOR SELECT USING (is_active = true);
CREATE POLICY public_read_products ON public.products FOR SELECT USING (is_deleted = false);
CREATE POLICY public_read_variations ON public.product_variations FOR SELECT USING (is_available = true);
CREATE POLICY public_read_flavors ON public.pizza_flavors FOR SELECT USING (is_available = true);
CREATE POLICY public_read_addons ON public.product_addons FOR SELECT USING (is_available = true);
CREATE POLICY public_read_promotions ON public.promotions FOR SELECT USING (is_active = true);

COMMIT;
