import { decideWhatsApp } from './whatsappPolicy.mjs';
/**
 * ARGON 4 — MOTOR TRANSACIONAL DE CARDÁPIO DIGITAL, CHECKOUT, WHATSAPP CLOUD API E RASTREAMENTO
 * Módulo Isomórfico (Node.js Backend + Testes Automatizados + Runtime)
 */
import crypto from 'node:crypto';
import {toPgUuid} from '../db/postgresOrderStore.mjs';
import os from 'node:os';
import path from 'node:path';
import { createOrderStore, resolveDatabaseDriver } from '../db/createOrderStore.mjs';

let _isolatedTestDbCounter = 0;
function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input), 'utf8').digest('hex');
}

export function constantTimeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function formatBRL(cents) {
  const val = (Number(cents || 0) / 100).toFixed(2).replace('.', ',');
  return `R$ ${val}`;
}

export {generatePixPayload} from './storeRules.mjs';
import {daysFromLabel, generatePixPayload, pixKey, storeIsOpen, validateHours} from './storeRules.mjs';

export function verifyWhatsAppWebhookSignature(rawBody, signatureHeader, appSecret) {
  if (!rawBody || !signatureHeader || !appSecret) return false;
  if (!signatureHeader.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody, 'utf8').digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(signatureHeader), Buffer.from(expected));
  } catch {
    return false;
  }
}

export function createInitialSeedState() {
  const seed = {
    establishment: {
      id: 'est-forno-nobre-01',
      slug: 'forno-nobre-pizzaria',
      name: 'Forno Nobre Pizzaria Napoletana & Grill',
      logo_url: 'brand-crest',
      hero_image_url: '/images/opt_hero_pizza.jpg',
      phone: '(12) 3832-9040',
      whatsapp: '5512997409040',
      address_street: 'Av. Iperoig',
      address_number: '540',
      address_neighborhood: 'Centro',
      address_city: 'Ubatuba',
      address_state: 'SP',
      address_zip: '11680-000',
      is_open_override: process.env.NODE_ENV === 'production' ? null : true,
      opening_hours: 'Ter a Dom • 18h00 às 23h45',
      operating_days: [0, 2, 3, 4, 5, 6],
      estimated_delivery_min: 35,
      estimated_delivery_max: 50,
      estimated_pickup_min: 20,
      min_order_cents: 3500,
      free_delivery_threshold_cents: 13000,
      allow_pickup: true,
      allow_delivery: true
    },
    settings: {
      pix_enabled: process.env.NODE_ENV !== 'production',
      pix_key: process.env.NODE_ENV==='production' ? '' : '48.921.340/0001-89',
      pix_key_type: 'cnpj',
      pix_holder_name: 'FORNO NOBRE PIZZARIA LTDA',
      pix_bank_name: 'Banco Itaú Unibanco S.A.',
      cash_enabled: true,
      card_on_delivery_enabled: true,
      accepted_card_brands: ['Visa', 'Mastercard', 'Elo', 'Hipercard', 'Alelo Refeição', 'VR'],
      half_pizza_pricing_rule: 'highest_price', // 'highest_price' ou 'average'
      delivery_zones: [
        { neighborhood: 'Centro', fee_cents: 600, est_minutes: 35, active: true },
        { neighborhood: 'Itaguá', fee_cents: 800, est_minutes: 40, active: true },
        { neighborhood: 'Praia Grande', fee_cents: 1000, est_minutes: 45, active: true },
        { neighborhood: 'Tenório', fee_cents: 900, est_minutes: 45, active: true },
        { neighborhood: 'Perequê-Açu', fee_cents: 800, est_minutes: 40, active: true },
        { neighborhood: 'Toninhas', fee_cents: 1200, est_minutes: 50, active: true },
        { neighborhood: 'Estufa II', fee_cents: 700, est_minutes: 35, active: true }
      ],
      whatsapp_cloud_enabled: false,
      whatsapp_phone_number_id: '',
      whatsapp_business_account_id: '',
      whatsapp_access_token_configured: false,
      whatsapp_merchant_recipient_phone: '5512997409040',
      whatsapp_auto_notify_stages: {
        received: true,
        confirmed: true,
        preparing: true,
        out_for_delivery: true,
        ready_for_pickup: true,
        completed: true
      },
      ga4_measurement_id: 'G-FN9040PIZZA',
      gtm_container_id: 'GTM-K8L9040',
      google_ads_conversion_id: 'AW-114904088',
      google_ads_conversion_label: 'bX9_CPOk890YELj798o',
      meta_pixel_id: '892341098234112',
      meta_capi_enabled: process.env.NODE_ENV !== 'production',
      require_lgpd_consent: true
    },
    pizza_sizes: [
      { code: 'broto', name: 'Broto (25cm)', slices: 4, max_flavors: 1, sort_order: 1, is_active: true },
      { code: 'media', name: 'Média (30cm)', slices: 6, max_flavors: 2, sort_order: 2, is_active: true },
      { code: 'grande', name: 'Grande (35cm)', slices: 8, max_flavors: 2, sort_order: 3, is_active: true },
      { code: 'familia', name: 'Família (40cm)', slices: 12, max_flavors: 3, sort_order: 4, is_active: true }
    ],
    categories: [
      { id: 'cat-tradicionais', slug: 'pizzas-tradicionais', name: 'Pizzas Tradicionais', description: 'Pizzas salgadas clássicas e especiais assadas no forno a lenha com ingredientes selecionados', category_type: 'pizza_savory', sort_order: 1, is_active: true },
      { id: 'cat-doces', slug: 'pizzas-doces', name: 'Pizzas Doces', description: 'Chocolate belga legítimo, frutas frescas e cremes especiais', category_type: 'pizza_sweet', sort_order: 2, is_active: true },
      { id: 'cat-brotos', slug: 'brotos', name: 'Brotos', description: 'Pizzas individuais de 25cm (4 fatias) assadas na hora no forno a lenha', category_type: 'pizza_savory', sort_order: 3, is_active: true },
      { id: 'cat-combos', slug: 'combos', name: 'Combos', description: 'Combos promocionais e combinações de pizzas com bebidas', category_type: 'combo', sort_order: 4, is_active: true },
      { id: 'cat-bebidas', slug: 'bebidas', name: 'Bebidas', description: 'Refrigerantes, sucos naturais, águas e cervejas geladas', category_type: 'beverage', sort_order: 5, is_active: true },
      { id: 'cat-especiais', slug: 'pizzas-especiais', name: 'Pizzas Especiais Forno a Lenha (Histórico)', description: 'Categoria substituída na Missão 02 (produtos transferidos para Pizzas Tradicionais)', category_type: 'pizza_savory', sort_order: 98, is_active: false },
      { id: 'cat-porcoes', slug: 'porcoes-entradas', name: 'Entradas & Cornicciones (Acervo Preservado)', description: 'Produtos preservados sem exibição na navegação principal', category_type: 'portion', sort_order: 99, is_active: false },
      { id: 'cat-sobremesas', slug: 'sobremesas', name: 'Sobremesas Individuais (Acervo Preservado)', description: 'Produtos preservados sem exibição na navegação principal', category_type: 'dessert', sort_order: 100, is_active: false }
    ],
    promotions: [
      {
        id: 'promo-combo-familia',
        title: 'Combo Noite Perfeita: Grande + Broto Doce + Refri 2L',
        subtitle: '1 Pizza Grande (até 2 sabores) + 1 Broto Chocolate c/ Morango + Coca-Cola 2L gelada.',
        badge_text: 'ECONOMIZE R$ 26',
        promo_type: 'combo',
        image_url: '/images/opt_combo_familia.jpg',
        original_price_cents: 13590,
        promo_price_cents: 10990,
        target_product_id: 'prod-combo-familia',
        target_category_slug: 'combos',
        coupon_code: null,
        is_active: true,
        sort_order: 1
      },
      {
        id: 'promo-cupom-bemvindo',
        title: 'Primeira Compra: 10% OFF no Pedido',
        subtitle: 'Aplique o cupom BEMVINDO10 no carrinho e ganhe 10% de desconto imediato.',
        badge_text: 'CUPOM ATIVO',
        promo_type: 'coupon',
        image_url: '/images/opt_hero_pizza.jpg',
        original_price_cents: null,
        promo_price_cents: null,
        target_product_id: null,
        target_category_slug: 'pizzas-especiais',
        coupon_code: 'BEMVINDO10',
        is_active: true,
        sort_order: 2
      },
      {
        id: 'promo-frete-gratis',
        title: 'Entrega Grátis em Ubatuba',
        subtitle: 'Pedidos acima de R$ 130,00 ou usando o cupom FRETEGRATIS acima de R$ 60,00.',
        badge_text: 'TAXA GRÁTIS',
        promo_type: 'free_delivery',
        image_url: '/images/opt_margherita.jpg',
        original_price_cents: null,
        promo_price_cents: null,
        target_product_id: null,
        target_category_slug: 'pizzas-tradicionais',
        coupon_code: 'FRETEGRATIS',
        is_active: true,
        sort_order: 3
      }
    ],
    products: [
      {
        id: 'prod-combo-familia',
        category_id: 'cat-combos',
        sku: 'CMB-01',
        name: 'Combo Família: Pizza Grande + Broto Doce + Coca-Cola 2L',
        description: 'Escolha 1 Pizza Grande Salgada (inteira ou meio a meio com 8 fatias) + 1 Pizza Broto de Chocolate Belga com Morangos + 1 Refrigerante 2 Litros.',
        image_url: '/images/opt_combo_familia.jpg',
        is_pizza: true,
        allow_half_and_half: true,
        fixed_size_code: 'grande',
        base_price_cents: 13590,
        promotional_price_cents: 10990,
        promo_badge_text: 'MAIS VENDIDO',
        portion_label: 'Serve 4 a 5 pessoas',
        prep_time_minutes: 35,
        is_featured: true,
        is_available: true,
        is_deleted: false,
        sort_order: 1,
        prices_by_size_cents: { broto: 10990, media: 10990, grande: 10990, familia: 12490 }
      },
      {
        id: 'prod-pepperoni-burrata',
        category_id: 'cat-tradicionais',
        previous_category_id: 'cat-especiais',
        sku: 'PZE-01',
        name: 'Pepperoni Artisanal & Burrata Fresca',
        description: 'Molho de tomates italianos San Marzano, mussarela fior di latte, pepperoni curado crocante, burrata inteira cremosa ao centro, azeite trufado e manjericão fresco.',
        image_url: '/images/opt_hero_pizza.jpg',
        is_pizza: true,
        allow_half_and_half: true,
        base_price_cents: 7990,
        promotional_price_cents: 7290,
        promo_badge_text: 'CHEF SPECIAL',
        portion_label: '8 fatias (Grande)',
        prep_time_minutes: 30,
        is_featured: true,
        is_available: true,
        is_deleted: false,
        sort_order: 1,
        prices_by_size_cents: { broto: 4890, media: 6290, grande: 7290, familia: 8990 }
      },
      {
        id: 'prod-margherita-verace',
        category_id: 'cat-tradicionais',
        previous_category_id: 'cat-especiais',
        sku: 'PZE-02',
        name: 'Margherita Verace DOP',
        description: 'Receita autêntica napolitana com molho de tomate pelati, mussarela de búfala fresca em lascas, folhas de manjericão gigante, parmesão maturado 24 meses e fio de azeite extravirgem.',
        image_url: '/images/opt_margherita.jpg',
        is_pizza: true,
        allow_half_and_half: true,
        base_price_cents: 6890,
        promotional_price_cents: 6290,
        promo_badge_text: 'VEGETARIANA',
        portion_label: '8 fatias (Grande)',
        prep_time_minutes: 25,
        is_featured: true,
        is_available: true,
        is_deleted: false,
        sort_order: 2,
        prices_by_size_cents: { broto: 4290, media: 5490, grande: 6290, familia: 7890 }
      },
      {
        id: 'prod-calabresa-artesanal',
        category_id: 'cat-tradicionais',
        sku: 'PZT-01',
        name: 'Calabresa Artesanal Acebolada',
        description: 'Mussarela especial derretida, linguiça calabresa artesanal defumada fatiada fina, cebola roxa caramelizada no forno a lenha, azeitonas pretas Azapa e orégano chileno.',
        image_url: '/images/opt_calabresa.jpg',
        is_pizza: true,
        allow_half_and_half: true,
        base_price_cents: 6290,
        promotional_price_cents: 5690,
        promo_badge_text: 'OFERTA DO DIA',
        portion_label: '8 fatias (Grande)',
        prep_time_minutes: 25,
        is_featured: true,
        is_available: true,
        is_deleted: false,
        sort_order: 1,
        prices_by_size_cents: { broto: 3890, media: 4890, grande: 5690, familia: 7190 }
      },
      {
        id: 'prod-frango-catupiry',
        category_id: 'cat-tradicionais',
        sku: 'PZT-02',
        name: 'Frango com Catupiry Original Gratinado',
        description: 'Peito de frango desfiado temperado com ervas naturais, milho doce selecionado, generosa espiral de Catupiry Original gratinado no forno a lenha e orégano.',
        image_url: '/images/opt_frango_catupiry.jpg',
        is_pizza: true,
        allow_half_and_half: true,
        base_price_cents: 6490,
        promotional_price_cents: null,
        promo_badge_text: 'CLÁSSICA',
        portion_label: '8 fatias (Grande)',
        prep_time_minutes: 25,
        is_featured: false,
        is_available: true,
        is_deleted: false,
        sort_order: 2,
        prices_by_size_cents: { broto: 4190, media: 5390, grande: 6490, familia: 7990 }
      },
      {
        id: 'prod-choc-morango',
        category_id: 'cat-doces',
        sku: 'PZD-01',
        name: 'Chocolate Belga com Morangos Frescos',
        description: 'Massa leve assada na hora coberta com ganache cremosa de chocolate meio amargo belga Callebaut, morangos frescos selecionados e raspas de chocolate nobre.',
        image_url: '/images/opt_choc_morango.jpg',
        is_pizza: true,
        allow_half_and_half: true,
        base_price_cents: 5890,
        promotional_price_cents: 5290,
        promo_badge_text: 'SOBREMESA #1',
        portion_label: '6 a 8 fatias',
        prep_time_minutes: 20,
        is_featured: true,
        is_available: true,
        is_deleted: false,
        sort_order: 1,
        prices_by_size_cents: { broto: 3990, media: 4690, grande: 5290, familia: 6690 }
      },
      {
        id: 'prod-broto-calabresa',
        default_flavor_id: 'flav-calabresa-artesanal',
        category_id: 'cat-brotos',
        sku: 'BTO-01',
        name: 'Broto Calabresa Artesanal Acebolada (25cm)',
        description: 'Pizza individual (4 fatias) com mussarela especial, calabresa artesanal defumada, cebola roxa caramelizada, azeitonas pretas e orégano.',
        image_url: '/images/opt_calabresa.jpg',
        is_pizza: true,
        allow_half_and_half: false,
        fixed_size_code: 'broto',
        base_price_cents: 3890,
        promotional_price_cents: null,
        promo_badge_text: 'BROTO INDIVIDUAL',
        portion_label: 'Individual (25cm • 4 fatias)',
        prep_time_minutes: 20,
        is_featured: false,
        is_available: true,
        is_deleted: false,
        sort_order: 1,
        prices_by_size_cents: { broto: 3890, media: 4890, grande: 5690, familia: 7190 }
      },
      {
        id: 'prod-broto-margherita',
        default_flavor_id: 'flav-margherita-verace',
        category_id: 'cat-brotos',
        sku: 'BTO-02',
        name: 'Broto Margherita Verace DOP (25cm)',
        description: 'Pizza individual (4 fatias) com molho San Marzano, mussarela de búfala fresca, manjericão gigante, parmesão 24m e azeite extravirgem.',
        image_url: '/images/opt_margherita.jpg',
        is_pizza: true,
        allow_half_and_half: false,
        fixed_size_code: 'broto',
        base_price_cents: 4290,
        promotional_price_cents: null,
        promo_badge_text: 'VEGETARIANA',
        portion_label: 'Individual (25cm • 4 fatias)',
        prep_time_minutes: 20,
        is_featured: false,
        is_available: true,
        is_deleted: false,
        sort_order: 2,
        prices_by_size_cents: { broto: 4290, media: 5490, grande: 6290, familia: 7890 }
      },
      {
        id: 'prod-broto-frango-catupiry',
        default_flavor_id: 'flav-frango-catupiry',
        category_id: 'cat-brotos',
        sku: 'BTO-03',
        name: 'Broto Frango com Catupiry Original (25cm)',
        description: 'Pizza individual (4 fatias) com peito de frango desfiado temperado, milho doce e espiral de Catupiry Original gratinado no forno a lenha.',
        image_url: '/images/opt_frango_catupiry.jpg',
        is_pizza: true,
        allow_half_and_half: false,
        fixed_size_code: 'broto',
        base_price_cents: 4190,
        promotional_price_cents: null,
        promo_badge_text: 'CLÁSSICA',
        portion_label: 'Individual (25cm • 4 fatias)',
        prep_time_minutes: 20,
        is_featured: false,
        is_available: true,
        is_deleted: false,
        sort_order: 3,
        prices_by_size_cents: { broto: 4190, media: 5390, grande: 6490, familia: 7990 }
      },
      {
        id: 'prod-broto-choc-morango',
        default_flavor_id: 'flav-choc-morango',
        category_id: 'cat-brotos',
        sku: 'BTO-04',
        name: 'Broto Doce Chocolate Belga com Morangos (25cm)',
        description: 'Pizza broto individual (4 fatias) coberta com ganache de chocolate belga Callebaut, morangos frescos e raspas de chocolate nobre.',
        image_url: '/images/opt_choc_morango.jpg',
        is_pizza: true,
        allow_half_and_half: false,
        fixed_size_code: 'broto',
        base_price_cents: 3990,
        promotional_price_cents: null,
        promo_badge_text: 'BROTO DOCE',
        portion_label: 'Individual (25cm • 4 fatias)',
        prep_time_minutes: 18,
        is_featured: false,
        is_available: true,
        is_deleted: false,
        sort_order: 4,
        prices_by_size_cents: { broto: 3990, media: 4690, grande: 5290, familia: 6690 }
      },
      {
        id: 'prod-corniccione-parmesao',
        category_id: 'cat-porcoes',
        sku: 'POR-01',
        name: 'Corniccione ao Alho Negro, Alecrim & Parmesão',
        description: 'Massa fina de longa fermentação assada no forno a lenha com azeite extravirgem, flor de sal, alecrim fresco e lascas de parmesão.',
        image_url: '/images/opt_margherita.jpg',
        is_pizza: false,
        allow_half_and_half: false,
        base_price_cents: 3290,
        promotional_price_cents: 2790,
        promo_badge_text: 'ENTRADA',
        portion_label: 'Serve 2 a 3 pessoas',
        prep_time_minutes: 15,
        is_featured: false,
        is_available: true,
        is_deleted: false,
        sort_order: 1
      },
      {
        id: 'prod-coca-2l',
        category_id: 'cat-bebidas',
        sku: 'BEB-01',
        name: 'Coca-Cola Original 2 Litros (Garrafa Gelada)',
        description: 'Garrafa de 2 litros estupidamente gelada, ideal para acompanhar pizzas grandes e combos.',
        image_url: null,
        is_pizza: false,
        allow_half_and_half: false,
        base_price_cents: 1690,
        promotional_price_cents: null,
        promo_badge_text: null,
        portion_label: '2 Litros',
        prep_time_minutes: 5,
        is_featured: false,
        is_available: true,
        is_deleted: false,
        sort_order: 1
      },
      {
        id: 'prod-heineken-longneck',
        category_id: 'cat-bebidas',
        sku: 'BEB-02',
        name: 'Cerveja Heineken Puro Malte Long Neck 330ml',
        description: 'Garrafa long neck 330ml gelada.',
        image_url: null,
        is_pizza: false,
        allow_half_and_half: false,
        base_price_cents: 1190,
        promotional_price_cents: 990,
        promo_badge_text: 'GELADA',
        portion_label: '330ml',
        prep_time_minutes: 5,
        is_featured: false,
        is_available: true,
        is_deleted: false,
        sort_order: 2
      },
      {
        id: 'prod-tiramisu-artesanal',
        category_id: 'cat-sobremesas',
        sku: 'SOB-01',
        name: 'Tiramisù Clássico Italiano no Pote (220g)',
        description: 'Biscoito savoiardi embebido em café espresso italiano, creme legítimo de mascarpone e cacau alcalino polvilhado.',
        image_url: '/images/opt_choc_morango.jpg',
        is_pizza: false,
        allow_half_and_half: false,
        base_price_cents: 2490,
        promotional_price_cents: null,
        promo_badge_text: 'RECEITA ITALIANA',
        portion_label: 'Individual 220g',
        prep_time_minutes: 5,
        is_featured: false,
        is_available: true,
        is_deleted: false,
        sort_order: 1
      }
    ],
    pizza_flavors: [
      {
        id: 'flav-pepperoni-burrata',
        product_id: 'prod-pepperoni-burrata',
        flavor_category: 'especial',
        name: 'Pepperoni Artisanal & Burrata',
        description: 'Mussarela fior di latte, pepperoni crocante, burrata cremosa e manjericão.',
        prices_by_size_cents: { broto: 4890, media: 6290, grande: 7290, familia: 8990 },
        is_available: true
      },
      {
        id: 'flav-margherita-verace',
        product_id: 'prod-margherita-verace',
        flavor_category: 'especial',
        name: 'Margherita Verace DOP',
        description: 'Molho San Marzano, mussarela de búfala, manjericão fresco e parmesão 24m.',
        prices_by_size_cents: { broto: 4290, media: 5490, grande: 6290, familia: 7890 },
        is_available: true
      },
      {
        id: 'flav-calabresa-artesanal',
        product_id: 'prod-calabresa-artesanal',
        flavor_category: 'tradicional',
        name: 'Calabresa Artesanal Acebolada',
        description: 'Mussarela, calabresa defumada fatiada, cebola roxa e azeitonas pretas.',
        prices_by_size_cents: { broto: 3890, media: 4890, grande: 5690, familia: 7190 },
        is_available: true
      },
      {
        id: 'flav-frango-catupiry',
        product_id: 'prod-frango-catupiry',
        flavor_category: 'tradicional',
        name: 'Frango com Catupiry Original',
        description: 'Frango desfiado temperado, milho doce e Catupiry Original gratinado.',
        prices_by_size_cents: { broto: 4190, media: 5390, grande: 6490, familia: 7990 },
        is_available: true
      },
      {
        id: 'flav-quatro-queijos',
        product_id: 'prod-margherita-verace',
        flavor_category: 'especial',
        name: 'Quatro Queijos com Mel Trufado',
        description: 'Mussarela, Catupiry Original, gorgonzola selecionada, parmesão e fio de mel trufado.',
        prices_by_size_cents: { broto: 4590, media: 5890, grande: 6890, familia: 8490 },
        is_available: true
      },
      {
        id: 'flav-portuguesa-nobre',
        product_id: 'prod-calabresa-artesanal',
        flavor_category: 'tradicional',
        name: 'Portuguesa Forno Nobre',
        description: 'Presunto Royale, mussarela, ovos caipiras, cebola roxa, ervilhas frescas, palmito e azeitonas.',
        prices_by_size_cents: { broto: 4190, media: 5390, grande: 6390, familia: 7890 },
        is_available: true
      },
      {
        id: 'flav-choc-morango',
        product_id: 'prod-choc-morango',
        flavor_category: 'doce',
        name: 'Chocolate Belga c/ Morangos',
        description: 'Ganache de chocolate belga Callebaut, morangos frescos e raspas nobres.',
        prices_by_size_cents: { broto: 3990, media: 4690, grande: 5290, familia: 6690 },
        is_available: true
      }
    ],
    product_addons: [
      // Massas (Obrigatório para Pizzas)
      { id: 'dough-tradicional', addon_group: 'dough', name: 'Massa Tradicional Napoletana (Fermentação 48h)', price_cents: 0, is_required: true, is_available: true },
      { id: 'dough-fina', addon_group: 'dough', name: 'Massa Fina e Crocante', price_cents: 0, is_required: true, is_available: true },
      { id: 'dough-integral', addon_group: 'dough', name: 'Massa 100% Integral Artesanal', price_cents: 500, is_required: true, is_available: true },
      // Bordas Recheadas (Obrigatório escolher 1 opção, incluindo sem borda)
      { id: 'crust-none', addon_group: 'crust', name: 'Borda Tradicional Assada no Forno a Lenha (Sem recheio)', price_cents: 0, is_required: true, is_available: true },
      { id: 'crust-catupiry', addon_group: 'crust', name: 'Borda Recheada com Catupiry® Original', price_cents: 1290, is_required: true, is_available: true },
      { id: 'crust-cheddar', addon_group: 'crust', name: 'Borda Recheada com Cheddar Inglês Cremoso', price_cents: 1290, is_required: true, is_available: true },
      { id: 'crust-cream-cheese', addon_group: 'crust', name: 'Borda Recheada com Cream Cheese Philadelphia', price_cents: 1490, is_required: true, is_available: true },
      { id: 'crust-nutella', addon_group: 'crust', name: 'Borda Doce Recheada com Nutella®', price_cents: 1690, is_required: true, is_available: true },
      // Adicionais Extras (Opcionais)
      { id: 'extra-burrata', addon_group: 'extra_ingredient', name: '+ Burrata Cremosa Inteira Extra', price_cents: 1800, is_required: false, is_available: true },
      { id: 'extra-bacon', addon_group: 'extra_ingredient', name: '+ Bacon Artesanal Defumado em Cubos', price_cents: 890, is_required: false, is_available: true },
      { id: 'extra-catupiry', addon_group: 'extra_ingredient', name: '+ Cobertura Extra de Catupiry® Original', price_cents: 990, is_required: false, is_available: true },
      { id: 'extra-rucula-tomate', addon_group: 'extra_ingredient', name: '+ Rúcula Hidropônica & Tomate Seco', price_cents: 790, is_required: false, is_available: true }
    ],
    coupons: [
      {
        id: 'cup-bemvindo10',
        code: 'BEMVINDO10',
        description: '10% de desconto na primeira compra (sem valor mínimo)',
        discount_type: 'percentage',
        discount_value: 10,
        min_order_cents: 0,
        max_discount_cents: 3000,
        usage_limit: 500,
        used_count: 18,
        expires_at: '2027-12-31T23:59:59Z',
        is_active: true
      },
      {
        id: 'cup-pizza15',
        code: 'PIZZA15',
        description: 'R$ 15,00 OFF em pedidos acima de R$ 80,00',
        discount_type: 'fixed_cents',
        discount_value: 1500,
        min_order_cents: 8000,
        max_discount_cents: 1500,
        usage_limit: 200,
        used_count: 42,
        expires_at: '2027-12-31T23:59:59Z',
        is_active: true
      },
      {
        id: 'cup-fretegratis',
        code: 'FRETEGRATIS',
        description: 'Taxa de entrega grátis em pedidos acima de R$ 60,00',
        discount_type: 'free_delivery',
        discount_value: 0,
        min_order_cents: 6000,
        max_discount_cents: null,
        usage_limit: 300,
        used_count: 67,
        expires_at: '2027-12-31T23:59:59Z',
        is_active: true
      },
      {
        id: 'cup-expirado',
        code: 'EXPIRADO20',
        description: 'Cupom vencido para teste de segurança',
        discount_type: 'percentage',
        discount_value: 20,
        min_order_cents: 0,
        max_discount_cents: null,
        usage_limit: 100,
        used_count: 5,
        expires_at: '2025-01-01T00:00:00Z',
        is_active: true
      }
    ],
    orders: [],
    whatsapp_messages: [],
    tracking_events: [],
    campaign_attributions: []
  };
  for (const size of seed.pizza_sizes) size.id = 'size-' + size.code;
  if (process.env.NODE_ENV === 'production') {
    for (const name of ['gtm_container_id','ga4_measurement_id','google_ads_conversion_id','google_ads_conversion_label','meta_pixel_id']) {
      seed.settings[name] = '';
    }
  }
  linkMenu(seed);
  return seed;
}

// O sabor de uma pizza inteira é explícito. Sabores extras do mesmo produto não são padrões.
const defaultFlavors = {
  'prod-combo-familia': 'flav-pepperoni-burrata',
  'prod-pepperoni-burrata': 'flav-pepperoni-burrata',
  'prod-margherita-verace': 'flav-margherita-verace',
  'prod-calabresa-artesanal': 'flav-calabresa-artesanal',
  'prod-frango-catupiry': 'flav-frango-catupiry',
  'prod-choc-morango': 'flav-choc-morango'
};

function linkMenu(state) {
  for (const item of [...state.products,...(state.promotions || []),state.establishment]) {
    const field = item===state.establishment ? 'hero_image_url' : 'image_url';
    if (item[field]?.startsWith('user_uploaded_files/ttl=63d/tool_generated/opt_')) item[field]='/images/'+item[field].split('/').pop();
  }
  for (const p of state.products) {
    if (!p.is_pizza || p.is_deleted) continue;
    const own = 'own-' + p.id;
    p.default_flavor_id ||= defaultFlavors[p.id] || state.pizza_flavors.find(f=>f.product_id===p.id)?.id || own;
    // Compatibilidade com cadastros legados em duas etapas (prod-X e flav-X).
    if (p.default_flavor_id === own && p.id.startsWith('prod-')) {
      const companion = state.pizza_flavors.find(f => f.id === 'flav-' + p.id.slice(5) &&
        (!f.product_id || f.product_id === p.id));
      if (companion) {
        p.default_flavor_id = companion.id;
        state.pizza_flavors = state.pizza_flavors.filter(f => f.id !== own);
      }
    }
    const size = p.fixed_size_code || 'grande';
    const price = p.promotional_price_cents ?? p.base_price_cents;
    let flavor = state.pizza_flavors.find(f=>f.id===p.default_flavor_id);
    if (!flavor && p.default_flavor_id===own) {
      flavor = {id:own, establishment_id:p.establishment_id, product_id:p.id, prices_by_size_cents:{},
        flavor_category:p.category_id==='cat-doces'?'doce':'tradicional'};
      state.pizza_flavors.push(flavor);
    }
    if (!flavor || p.category_id==='cat-combos') continue;
    if (flavor.id===own) {
      Object.assign(flavor,{name:p.name,description:p.description,is_available:p.is_available});
      // O formulário de novos produtos oferece um preço único.
      for (const option of state.pizza_sizes) flavor.prices_by_size_cents[option.code] = price;
    }
    if (size==='grande') flavor.product_id=p.id;
    flavor.prices_by_size_cents[size]=price;
  }
  for (const promo of state.promotions || []) {
    if (promo.target_product_id) {
      const offer=state.products.find(p=>p.id===promo.target_product_id);
      if (offer) {
        promo.original_price_cents=offer.base_price_cents;
        promo.promo_price_cents=offer.promotional_price_cents ?? offer.base_price_cents;
      }
    }
    const enabled = state.settings.promotion_status?.[promo.id] ?? state.settings.promotion_status?.[toPgUuid(promo.id)];
    if (typeof enabled==='boolean') promo.is_active=enabled;
  }
}

const ephemeralKey = crypto.randomBytes(32);
function orderToken(est, key, payloadHash) {
  return crypto.createHmac('sha256', process.env.SESSION_SECRET || ephemeralKey)
    .update(JSON.stringify(['order-v1',est,key,payloadHash])).digest('hex');
}


/**
 * @typedef {Error & {outcomeClass?:string, isDefiniteHttpResponse?:boolean,
 *   isUncertainDelivery?:boolean, isDefiniteReject?:boolean, isUncertainOutcome?:boolean}} ProviderError
 * @typedef {ReturnType<typeof createInitialSeedState>} SeedState
 * @typedef {Omit<SeedState['products'][number], 'sku'|'prep_time_minutes'> & {sku?:string, prep_time_minutes?:number}} Product
 * @typedef {Omit<SeedState['pizza_flavors'][number], 'product_id'> & {product_id?:string}} Flavor
 */

export class Argon4PizzeriaEngine {
  constructor(initialState = createInitialSeedState(), options = {}) {
    /** @type {Omit<SeedState,'products'|'pizza_flavors'> & {products:Product[],pizza_flavors:Flavor[],audit_logs?:Record<string,unknown>[]}} */
    this.state = structuredClone(initialState);
    this.now = options.now || (()=>new Date());
    const defaultEstId = this.state.establishment.id;
    for (const coll of ['categories', 'pizza_sizes', 'promotions', 'products', 'pizza_flavors', 'product_addons', 'coupons']) {
      if (Array.isArray(this.state[coll])) {
        for (const item of this.state[coll]) {
          if (!item.establishment_id) item.establishment_id = defaultEstId;
        }
      }
    }
    this.tenants = new Map();
    this.tenants.set(defaultEstId, {
      establishment: this.state.establishment,
      settings: this.state.settings,
      categories: this.state.categories,
      pizza_sizes: this.state.pizza_sizes,
      promotions: this.state.promotions,
      products: this.state.products,
      pizza_flavors: this.state.pizza_flavors,
      product_addons: this.state.product_addons,
      coupons: this.state.coupons
    });
    this.orderAccessTokenTtlMs = Number(options.orderAccessTokenTtlMs || (Number(process.env.ORDER_ACCESS_TOKEN_TTL_HOURS || 24) * 3600 * 1000));
    this.whatsappTransport = options.whatsappTransport || null;
    this.capiTransport = options.capiTransport || null;
    this.whatsappApiBaseUrl = String(options.whatsappApiBaseUrl || process.env.WHATSAPP_API_BASE_URL || 'https://graph.facebook.com/v27.0').replace(/\/+$/, '');
    // Os ensaios de transporte legado usam exclusivamente um servidor HTTP em loopback.
    this.whatsappLoopback = process.env.NODE_ENV!=='production' && !!options.whatsappApiBaseUrl &&
      /^http:\/\/127\.0\.0\.1:\d+(?:\/v\d+\.\d)?$/.test(this.whatsappApiBaseUrl);
    this.whatsappAccessToken = String(options.whatsappAccessToken || process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
    this.whatsappTimeoutMs = Math.max(100, Number(options.whatsappTimeoutMs || process.env.WHATSAPP_TIMEOUT_MS || 8000));
    this.metaCapiBaseUrl = String(options.metaCapiBaseUrl || process.env.META_CAPI_BASE_URL || 'https://graph.facebook.com/v20.0').replace(/\/+$/, '');
    this.metaCapiAccessToken = String(options.metaCapiAccessToken || process.env.META_CAPI_ACCESS_TOKEN || '').trim();
    this.metaCapiTimeoutMs = Math.max(100, Number(options.metaCapiTimeoutMs || process.env.META_CAPI_TIMEOUT_MS || 8000));
    this.metaCapiTestEventCode = String(options.metaCapiTestEventCode || process.env.META_CAPI_TEST_EVENT_CODE || '').trim();
    this._txMutex = Promise.resolve();

    const driver = options.orderStore ? (options.orderStore.driver || 'custom') : resolveDatabaseDriver(options.databaseDriver);
    this.databaseDriver = driver;
    this.allowAutomaticSeed = options.allowAutomaticSeed !== false;
    this.dbPath =
      driver === 'sqlite'
        ? (options.dbPath ||
          process.env.ARGON4_SQLITE_PATH ||
          path.join(os.tmpdir(), `argon4-isolated-${process.pid}-${Date.now()}-${++_isolatedTestDbCounter}.sqlite`))
        : null;

    this.dbStore = createOrderStore({
      orderStore: options.orderStore,
      databaseDriver: options.databaseDriver,
      databaseUrl: options.databaseUrl,
      dbPath: this.dbPath,
      pgModule: options.pgModule,
      pgPool: options.pgPool
    });
    this.orderSequence = 9040;
    this.fencingCounter = 1000;
    this.reconciliationHistory = [];
    this.metrics = {
      orders_created: 0,
      idempotent_replays: 0,
      idempotency_payload_conflicts: 0,
      idempotency_cross_customer_conflicts: 0,
      validation_rejections: 0,
      unauthorized_access_blocks: 0,
      unauthorized_mutation_blocks: 0,
      transaction_rollbacks: 0,
      latencies_ms: []
    };
    if (this.databaseDriver === 'sqlite' && !options.skipInitialSync) {
      this._syncFromDatabaseSync();
    }
  }

  async init() {
    if (typeof this.dbStore.healthCheck === 'function') {
      await this.dbStore.healthCheck();
    }
    await this._syncFromDatabase();
    return this;
  }

  async close() {
    if (typeof this.dbStore.close === 'function') {
      await this.dbStore.close();
    }
  }

  _syncFromDatabaseSync() {
    const pending = this._pendingAuditLogs || [];
    this._pendingAuditLogs = [];
    let data = this.dbStore.loadAll(pending);
    if (data && typeof data.then !== 'function') {
      if (data.catalog_initialized === false && typeof this.dbStore.seedCatalogIfEmpty === 'function') {
        this.dbStore.seedCatalogIfEmpty({
          establishment: this.state.establishment,
          settings: this.state.settings,
          categories: this.state.categories,
          pizza_sizes: this.state.pizza_sizes,
          products: this.state.products,
          pizza_flavors: this.state.pizza_flavors,
          product_addons: this.state.product_addons,
          coupons: this.state.coupons,
          now_iso: new Date().toISOString()
        });
        data = this.dbStore.loadAll([]);
      }
      this._applyLoadedDatabaseState(data);
    }
  }

  async refreshCatalog() {
    if (this.databaseDriver !== 'postgres') return;
    const data = await this.dbStore.loadAll([], true);
    if (!data.catalog_initialized || !data.settings) throw Error('DATABASE_CATALOG_UNAVAILABLE');
    this._applyLoadedDatabaseState(data, true);
  }

  _applyLoadedDatabaseState(data, catalogOnly = false) {
    if (data.catalog_initialized) {
      if (data.establishment) this.state.establishment = data.establishment;
      if (data.settings) this.state.settings = data.settings;
      if (Array.isArray(data.categories)) this.state.categories = data.categories;
      if (Array.isArray(data.pizza_sizes)) this.state.pizza_sizes = data.pizza_sizes;
      if (Array.isArray(data.products)) this.state.products = data.products;
      if (Array.isArray(data.pizza_flavors)) this.state.pizza_flavors = data.pizza_flavors;
      if (Array.isArray(data.product_addons)) this.state.product_addons = data.product_addons;
      if (Array.isArray(data.coupons)) this.state.coupons = data.coupons;

      linkMenu(this.state);
      const defaultEstId = this.state.establishment.id;
      const defaultTenant = this.tenants.get(defaultEstId);
      if (defaultTenant) {
        defaultTenant.establishment = this.state.establishment;
        defaultTenant.settings = this.state.settings;
        defaultTenant.categories = this.state.categories;
        defaultTenant.pizza_sizes = this.state.pizza_sizes;
        defaultTenant.products = this.state.products;
        defaultTenant.pizza_flavors = this.state.pizza_flavors;
        defaultTenant.product_addons = this.state.product_addons;
        defaultTenant.coupons = this.state.coupons;
      }
    }
    if (catalogOnly) return;
    this.state.orders = data.orders || [];
    this.state.whatsapp_messages = data.whatsapp_messages || [];
    this.state.campaign_attributions = data.campaign_attributions || [];
    this.state.tracking_events = data.tracking_events || [];
    this.state.audit_logs = data.audit_logs || [];
    this._pendingAuditLogs = [];
    if (data.counters?.order_sequence) {
      this.orderSequence = data.counters.order_sequence;
    }
    if (data.counters?.fencing_counter) {
      this.fencingCounter = data.counters.fencing_counter;
    }
    if (!data.catalog_initialized && data.coupons_usage && Object.keys(data.coupons_usage).length > 0) {
      for (const c of this.state.coupons) {
        const baseUsed = c.id === 'cup-bemvindo10' ? 18 : c.id === 'cup-pizza15' ? 42 : c.id === 'cup-fretegratis' ? 67 : 5;
        c.used_count = baseUsed + (data.coupons_usage[c.id] || 0);
      }
    }
  }

  registerEstablishment(tenantBundle) {
    if (!tenantBundle?.establishment?.id) {
      throw new Error('INVALID_ESTABLISHMENT_CONFIG');
    }
    const estId = tenantBundle.establishment.id;
    const clone = structuredClone(tenantBundle);
    for (const coll of ['categories', 'pizza_sizes', 'promotions', 'products', 'pizza_flavors', 'product_addons', 'coupons']) {
      if (Array.isArray(clone[coll])) {
        for (const item of clone[coll]) {
          item.establishment_id = estId;
        }
      } else {
        clone[coll] = [];
      }
    }
    this.tenants.set(estId, clone);
    return clone;
  }

  isOpen(est = this.state.establishment) {
    return storeIsOpen(est,this.now());
  }

  getTenant(establishmentId = null) {
    const normalizedId =
      !establishmentId || establishmentId === 'est-forno-nobre-001'
        ? this.state.establishment.id
        : establishmentId;
    const tenant = this.tenants.get(normalizedId);
    if (!tenant) {
      throw new Error('ESTABLISHMENT_NOT_FOUND');
    }
    return tenant;
  }

  async _syncFromDatabase() {
    const pending = this._pendingAuditLogs || [];
    this._pendingAuditLogs = [];
    let data = await this.dbStore.loadAll(pending);
    if (data && data.catalog_initialized === false && typeof this.dbStore.seedCatalogIfEmpty === "function") {
      if (!this.allowAutomaticSeed) throw Error('ARGON_DB_CATALOG_REQUIRED');
      await this.dbStore.seedCatalogIfEmpty({
        establishment: this.state.establishment,
        settings: this.state.settings,
        promotions: this.state.promotions,
        categories: this.state.categories,
        pizza_sizes: this.state.pizza_sizes,
        products: this.state.products,
        pizza_flavors: this.state.pizza_flavors,
        product_addons: this.state.product_addons,
        coupons: this.state.coupons,
        now_iso: new Date().toISOString()
      });
      data = await this.dbStore.loadAll([]);
    }
    this._applyLoadedDatabaseState(data);
  }

  _sanitizeOrderForResponse(order) {
    if (!order) return null;
    const copy = structuredClone(order);
    delete copy.idempotency_key;
    delete copy.access_token_hash;
    delete copy.customer_scope_hash;
    delete copy.idempotency_payload_hash;
    delete copy.order_access_token;
    return copy;
  }

  _sanitizeOrderForCustomerLookup(order) {
    const copy = this._sanitizeOrderForResponse(order);
    if (!copy) return null;
    if (copy.customer && copy.customer.phone) {
      const digits = String(copy.customer.phone).replace(/\D/g, '');
      const last4 = digits.slice(-4);
      copy.customer.phone = last4 ? `(**) *****-${last4}` : '****';
    }
    if (copy.address) {
      copy.address = {
        neighborhood: copy.address.neighborhood || ''
      };
    }
    return copy;
  }

  _computeCanonicalOrderHashes({
    establishment_id,
    customerName,
    clientSession = null,
    customerPhone,
    fulfillment_type,
    payment_method,
    cash_needs_change,
    cash_change_for_cents,
    coupon_code,
    customer_notes,
    address,
    items
  }) {
    const cleanPhone = String(customerPhone || '').replace(/\D/g, '');
    const cleanName = String(customerName || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const estScope = String(establishment_id || this.state.establishment.id).trim();
    const scope = clientSession ? `${estScope}:${cleanPhone}:${clientSession}` : `${estScope}:${cleanPhone}`;
    const customerScopeHash = sha256Hex(scope);
    const canonicalPayload = {
      establishment_id: String(establishment_id || this.state.establishment.id).trim(),
      customer_name: cleanName,
      customer_phone: cleanPhone,
      fulfillment_type: String(fulfillment_type || 'delivery').trim(),
      payment_method: String(payment_method || 'pix').trim(),
      cash_needs_change: Boolean(cash_needs_change),
      cash_change_for_cents: cash_needs_change ? Number(cash_change_for_cents || 0) : null,
      coupon_code: coupon_code ? String(coupon_code).trim().toUpperCase() : null,
      customer_notes: String(customer_notes || '').trim(),
      address:
        fulfillment_type === 'delivery' && address
          ? {
              neighborhood: String(address.neighborhood || '').trim().toLowerCase(),
              street: String(address.street || '').trim().toLowerCase(),
              street_number: String(address.street_number || '').trim().toLowerCase(),
              complement: String(address.complement || '').trim().toLowerCase(),
              reference_point: String(address.reference_point || '').trim().toLowerCase()
            }
          : null,
      items: Array.isArray(items)
        ? items.map((it) => ({
            product_id: String(it?.product_id || ''),
            quantity: Number(it?.quantity),
            pizza_size_code: it?.pizza_size_code || null,
            selected_flavor_ids: Array.isArray(it?.selected_flavor_ids) ? [...it.selected_flavor_ids] : [],
            selected_dough_id: it?.selected_dough_id || 'dough-tradicional',
            selected_crust_id: it?.selected_crust_id || 'crust-none',
            selected_addon_ids: Array.isArray(it?.selected_addon_ids) ? [...it.selected_addon_ids].sort() : [],
            item_notes: String(it?.item_notes || '').trim()
          }))
        : []
    };
    const idempotencyPayloadHash = sha256Hex(JSON.stringify(canonicalPayload));
    return { cleanPhone, customerScopeHash, idempotencyPayloadHash };
  }

  /**
   * 1. CÁLCULO SERVER-SIDE DE ITEM (Impede manipulação de preços, quantidades e cross-tenant)
   */
  calculateVerifiedItemPrice(rawItem, targetEstablishmentId = null) {
    const tenant = this.getTenant(targetEstablishmentId);
    const activeEstId = tenant.establishment.id;
    if (!rawItem || typeof rawItem !== 'object' || !rawItem.product_id) {
      throw new Error('INVALID_ITEM_PAYLOAD');
    }

    if (
      rawItem.establishment_id &&
      String(rawItem.establishment_id).trim() !== activeEstId
    ) {
      throw new Error('CROSS_TENANT_ESTABLISHMENT_MISMATCH');
    }

    if (
      rawItem.quantity === undefined ||
      rawItem.quantity === null ||
      typeof rawItem.quantity === 'boolean' ||
      (typeof rawItem.quantity === 'string' && !/^\d+$/.test(rawItem.quantity.trim()))
    ) {
      throw new Error('INVALID_ITEM_QUANTITY');
    }
    const parsedQty = Number(rawItem.quantity);
    if (!Number.isFinite(parsedQty) || !Number.isInteger(parsedQty) || parsedQty < 1 || parsedQty > 50) {
      throw new Error('INVALID_ITEM_QUANTITY');
    }
    const quantity = parsedQty;
    for (const ids of [rawItem.selected_flavor_ids, rawItem.selected_addon_ids]) {
      if (ids != null && (!Array.isArray(ids) || ids.some(x=>typeof x !== 'string') || ids.length>50)) throw Error('INVALID_ITEM_PAYLOAD');
    }
    if (rawItem.item_notes != null && (typeof rawItem.item_notes!=='string')) throw Error('INVALID_ITEM_PAYLOAD');

    // Verificar se o produto existe em outro estabelecimento para detectar tentativa cross-tenant explícita
    const prodInTarget = tenant.products.find(
      (p) => p.id === rawItem.product_id && !p.is_deleted && p.is_available
    );
    if (!prodInTarget) {
      for (const [otherEstId, otherTenant] of this.tenants.entries()) {
        if (otherEstId !== activeEstId && otherTenant.products.some((p) => p.id === rawItem.product_id)) {
          throw new Error('CROSS_TENANT_ESTABLISHMENT_MISMATCH');
        }
      }
      throw new Error(`PRODUCT_UNAVAILABLE_OR_NOT_FOUND:${rawItem.product_id}`);
    }
    const product = prodInTarget;
    if (product.establishment_id && product.establishment_id !== activeEstId) {
      throw new Error('CROSS_TENANT_ESTABLISHMENT_MISMATCH');
    }
    const prodCategory = tenant.categories.find((c) => c.id === product.category_id);
    if (prodCategory && !prodCategory.is_active) {
      throw new Error(`PRODUCT_UNAVAILABLE_OR_NOT_FOUND:${rawItem.product_id}`);
    }

    let baseUnitCents = product.promotional_price_cents ?? product.base_price_cents;
    let sizeCode = rawItem.pizza_size_code || product.fixed_size_code || 'grande';
    let sizeObj = null;
    let resolvedFlavors = [];
    let pricingRuleApplied = 'single';

    if (product.is_pizza) {
      sizeObj = tenant.pizza_sizes.find((s) => s.code === sizeCode && s.is_active);
      if (!sizeObj) {
        throw new Error(`INVALID_PIZZA_SIZE:${sizeCode}`);
      }

      const flavorIds =
        Array.isArray(rawItem.selected_flavor_ids) && rawItem.selected_flavor_ids.length > 0
          ? rawItem.selected_flavor_ids
          : product.default_flavor_id
            ? [product.default_flavor_id]
            : [];

      if (flavorIds.length === 0) {
        throw new Error('PIZZA_FLAVOR_REQUIRED');
      }

      if (product.fixed_size_code && sizeCode !== product.fixed_size_code) throw Error('INVALID_PIZZA_SIZE');
      if (new Set(flavorIds).size !== flavorIds.length) throw Error('INVALID_FLAVOR_SELECTION');
      const maxAllowed = product.allow_half_and_half ? Math.min(2, sizeObj.max_flavors) : 1;
      if (flavorIds.length > maxAllowed) {
        throw new Error(`MAX_FLAVORS_EXCEEDED:${flavorIds.length}/${maxAllowed}`);
      }

      resolvedFlavors = flavorIds.map((fid) => {
        const flav = tenant.pizza_flavors.find((f) => f.id === fid && f.is_available);
        if (!flav) {
          for (const [otherEstId, otherTenant] of this.tenants.entries()) {
            if (otherEstId !== activeEstId && otherTenant.pizza_flavors.some((f) => f.id === fid)) {
              throw new Error('CROSS_TENANT_ESTABLISHMENT_MISMATCH');
            }
          }
        }
        if (!flav) {
          throw new Error(`FLAVOR_UNAVAILABLE:${fid}`);
        }
        const sizePrice = flav.prices_by_size_cents?.[sizeCode];
        if (typeof sizePrice !== 'number' || !Number.isFinite(sizePrice) || sizePrice < 0) {
          throw new Error(`FLAVOR_SIZE_PRICE_MISSING:${fid}:${sizeCode}`);
        }
        return {
          id: flav.id,
          name: flav.name,
          fraction: `1/${flavorIds.length}`,
          size_price_cents: sizePrice
        };
      });

      if (product.default_flavor_id && product.category_id !== 'cat-combos' && !flavorIds.includes(product.default_flavor_id)) {
        throw Error('INVALID_FLAVOR_SELECTION');
      }
      if (product.category_id === 'cat-combos' && sizeCode === 'grande') {
        baseUnitCents = product.promotional_price_cents ?? product.base_price_cents;
        pricingRuleApplied = 'combo_fixed';
      } else if (resolvedFlavors.length === 1) {
        baseUnitCents = resolvedFlavors[0].size_price_cents;
        pricingRuleApplied = 'single';
      } else {
        const rule = tenant.settings.half_pizza_pricing_rule || 'highest_price';
        pricingRuleApplied = rule;
        if (rule === 'highest_price') {
          baseUnitCents = Math.max(...resolvedFlavors.map((f) => f.size_price_cents));
        } else {
          const sum = resolvedFlavors.reduce((acc, f) => acc + f.size_price_cents, 0);
          baseUnitCents = Math.round(sum / resolvedFlavors.length);
        }
      }
    }

    let resolvedDough = null;
    let resolvedCrust = null;
    let addonsCents = 0;

    if (product.is_pizza) {
      const doughId = rawItem.selected_dough_id || 'dough-tradicional';
      const dough = tenant.product_addons.find(
        (a) => a.id === doughId && a.addon_group === 'dough' && a.is_available
      );
      if (!dough) throw new Error('REQUIRED_DOUGH_MISSING');
      resolvedDough = { id: dough.id, name: dough.name, price_cents: dough.price_cents };
      addonsCents += dough.price_cents;

      const crustId = rawItem.selected_crust_id || 'crust-none';
      const crust = tenant.product_addons.find(
        (a) => a.id === crustId && a.addon_group === 'crust' && a.is_available
      );
      if (!crust) throw new Error('REQUIRED_CRUST_MISSING');
      resolvedCrust = { id: crust.id, name: crust.name, price_cents: crust.price_cents };
      addonsCents += crust.price_cents;
    }

    const extraIds = Array.isArray(rawItem.selected_addon_ids) ? rawItem.selected_addon_ids : [];
    if (new Set(extraIds).size!==extraIds.length) throw Error('INVALID_ADDON_PAYLOAD');
    const resolvedAddons = extraIds.map((aid) => {
      const addon = tenant.product_addons.find(
        (a) => a.id === aid && a.addon_group === 'extra_ingredient' && a.is_available
      );
      if (!addon) {
        for (const [otherEstId, otherTenant] of this.tenants.entries()) {
          if (otherEstId !== activeEstId && otherTenant.product_addons.some((a) => a.id === aid)) {
            throw new Error('CROSS_TENANT_ESTABLISHMENT_MISMATCH');
          }
        }
      }
      if (!addon) throw new Error(`INVALID_ADDON:${aid}`);
      addonsCents += addon.price_cents;
      return { id: addon.id, name: addon.name, price_cents: addon.price_cents };
    });

    const singleUnitWithAddonsCents = baseUnitCents + addonsCents;
    const lineTotalCents = singleUnitWithAddonsCents * quantity;
    if (!Number.isSafeInteger(lineTotalCents) || lineTotalCents < 0 || lineTotalCents>2147483647) throw Error('INVALID_PRODUCT_PRICE');

    return {
      cart_item_id: rawItem.cart_item_id || ('ci-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7)),
      product_id: product.id,
      product_name: product.name,
      quantity,
      is_pizza: product.is_pizza,
      pizza_size_code: sizeObj ? sizeObj.code : null,
      pizza_size_name: sizeObj ? sizeObj.name : null,
      pricing_rule_applied: pricingRuleApplied,
      selected_flavor_ids: resolvedFlavors.map((f) => f.id),
      selected_flavors: resolvedFlavors,
      selected_dough: resolvedDough,
      selected_crust: resolvedCrust,
      selected_addons: resolvedAddons,
      item_notes: String(rawItem.item_notes || '').trim(),
      is_half_and_half: resolvedFlavors.length > 1,
      unit_price_cents: baseUnitCents,
      addons_price_cents: addonsCents,
      unit_final_price_cents: singleUnitWithAddonsCents,
      line_total_cents: lineTotalCents,
      price_snapshot: {
        catalog_base_price_cents: product.base_price_cents,
        catalog_promo_price_cents: product.promotional_price_cents,
        verified_unit_price_cents: baseUnitCents,
        verified_addons_price_cents: addonsCents,
        verified_unit_final_price_cents: singleUnitWithAddonsCents
      }
    };
  }

  /**
   * 2. VALIDAÇÃO SERVER-SIDE DE CUPOM, TAXA AUTORIZADA POR BAIRRO E CÁLCULO DE TOTAIS
   */
  calculateCartTotals({ items, fulfillmentType = 'delivery', neighborhood = 'Centro', couponCode = null, strictNeighborhood = false, targetEstablishmentId = null }) {
    const tenant = this.getTenant(targetEstablishmentId);
    const activeEstId = tenant.establishment.id;
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('CART_EMPTY');
    }
    if (items.length > 30) {
      throw new Error('MAX_ORDER_ITEMS_EXCEEDED');
    }
    if (!['delivery', 'pickup'].includes(fulfillmentType)) {
      throw new Error('INVALID_FULFILLMENT_TYPE');
    }

    const verifiedItems = items.map((item) => this.calculateVerifiedItemPrice(item, activeEstId));
    const subtotalCents = verifiedItems.reduce((acc, it) => acc + it.line_total_cents, 0);

    let deliveryFeeCents = 0;
    let estimatedMinutes = tenant.establishment.estimated_pickup_min;

    if (fulfillmentType === 'delivery') {
      const cleanNeighborhood = String(neighborhood || '').trim().toLowerCase();
      const zone = tenant.settings.delivery_zones.find(
        (z) => z.active && z.neighborhood.toLowerCase() === cleanNeighborhood
      );
      if (!zone && strictNeighborhood) {
        throw new Error('UNAUTHORIZED_DELIVERY_NEIGHBORHOOD');
      }
      deliveryFeeCents = zone ? zone.fee_cents : 900;
      estimatedMinutes = zone ? zone.est_minutes : tenant.establishment.estimated_delivery_max;

      const freeThreshold = tenant.establishment.free_delivery_threshold_cents;
      if (freeThreshold && subtotalCents >= freeThreshold) {
        deliveryFeeCents = 0;
      }
    }

    let discountCents = 0;
    let appliedCoupon = null;

    if (couponCode && String(couponCode).trim() !== '') {
      const normalized = String(couponCode).trim().toUpperCase();
      const coupon = tenant.coupons.find((c) => c.code.toUpperCase() === normalized && c.is_active);
      if (!coupon) {
        for (const [otherEstId, otherTenant] of this.tenants.entries()) {
          if (otherEstId !== activeEstId && otherTenant.coupons.some((c) => c.code.toUpperCase() === normalized)) {
            throw new Error('CROSS_TENANT_ESTABLISHMENT_MISMATCH');
          }
        }
      }
      if (!coupon) {
        throw new Error('INVALID_COUPON_CODE');
      }
      if (coupon.expires_at && new Date(coupon.expires_at).getTime() < Date.now()) {
        throw new Error('COUPON_EXPIRED');
      }
      if (coupon.usage_limit !== null && coupon.used_count >= coupon.usage_limit) {
        throw new Error('COUPON_USAGE_LIMIT_REACHED');
      }
      if (subtotalCents < coupon.min_order_cents) {
        throw new Error(`COUPON_MIN_ORDER_NOT_MET:${coupon.min_order_cents}`);
      }

      appliedCoupon = coupon;
      if (coupon.discount_type === 'percentage') {
        discountCents = Math.round((subtotalCents * coupon.discount_value) / 100);
        if (coupon.max_discount_cents !== null && discountCents > coupon.max_discount_cents) {
          discountCents = coupon.max_discount_cents;
        }
      } else if (coupon.discount_type === 'fixed_cents') {
        discountCents = Math.min(coupon.discount_value, subtotalCents);
      } else if (coupon.discount_type === 'free_delivery') {
        deliveryFeeCents = 0;
        discountCents = 0;
      }
    }

    const totalCents = Math.max(0, subtotalCents - discountCents) + deliveryFeeCents;
    if (![subtotalCents,discountCents,deliveryFeeCents,totalCents].every(v=>Number.isSafeInteger(v) && v>=0 && v<=2147483647)) throw Error('INVALID_CART_TOTAL');

    return {
      verifiedItems,
      subtotal_cents: subtotalCents,
      discount_cents: discountCents,
      delivery_fee_cents: deliveryFeeCents,
      total_cents: totalCents,
      estimated_minutes: estimatedMinutes,
      applied_coupon: appliedCoupon
        ? { id: appliedCoupon.id, code: appliedCoupon.code, discount_type: appliedCoupon.discount_type }
        : null
    };
  }

  /**
   * 3. CRIAÇÃO TRANSACIONAL PERSISTENTE DE PEDIDO (Com Mutex de Concorrência, Idempotência Estrita e SQLite ACID)
   */
  async _withTxMutex(fn) {
    /** @type {() => void} */
    let release;
    const waitPrev = this._txMutex;
    this._txMutex = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    await waitPrev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  _recoverAccess(order) {
    const candidate = orderToken(order.establishment_id,order.idempotency_key,order.idempotency_payload_hash);
    return sha256Hex(candidate)===order.access_token_hash ? candidate : undefined;
  }

  async createOrder(payload) {
    /** @type {() => void} */
    let release;
    const waitPrev = this._txMutex;
    this._txMutex = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    await waitPrev;
    const tStart = performance.now();
    try {
      const res = await this._createOrderSerialized(payload, tStart);
      this.metrics.latencies_ms.push(Number((performance.now() - tStart).toFixed(2)));
      return res;
    } catch (err) {
      this.metrics.latencies_ms.push(Number((performance.now() - tStart).toFixed(2)));
      throw err;
    } finally {
      release();
    }
  }

  async _createOrderSerialized(payload, tStart = performance.now()) {
    const {
      target_establishment_id = null,
      establishment_id = null,
      access_token_ttl_ms = null,
      idempotency_key,
      customer,
      address,
      fulfillment_type = 'delivery',
      items,
      coupon_code = null,
      payment_method = 'pix',
      cash_needs_change = false,
      cash_change_for_cents = null,
      customer_notes = '',
      attribution = null,
      lgpd_consent = false,
      event_id = null,
      correlation_id = null,
      request_id = null,
      _simulateMidTransactionFailure = false,
      _simulateForeignKeyViolation = false,
      _simulateNotificationOutboxFailure = false
    } = payload || {};

    const corrId = correlation_id || `corr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const reqId = request_id || `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    await this.refreshCatalog();
    const resolvedEstId = target_establishment_id ? String(target_establishment_id).trim() : this.state.establishment.id;
    let activeTenant;
    try {
      activeTenant = this.getTenant(resolvedEstId);
    } catch {
      this.metrics.validation_rejections += 1;
      throw new Error('CROSS_TENANT_ESTABLISHMENT_MISMATCH');
    }
    if (establishment_id && String(establishment_id).trim() !== activeTenant.establishment.id) {
      this.metrics.validation_rejections += 1;
      throw new Error('CROSS_TENANT_ESTABLISHMENT_MISMATCH');
    }

    const trimmedIdemKey = String(idempotency_key || '').trim();
    if (!trimmedIdemKey || trimmedIdemKey.length < 4 || trimmedIdemKey.length > 128) {
      this.metrics.validation_rejections += 1;
      throw new Error('IDEMPOTENCY_KEY_REQUIRED');
    }

    const idemKeyHash = sha256Hex(trimmedIdemKey);
    const { cleanPhone, customerScopeHash, idempotencyPayloadHash } = this._computeCanonicalOrderHashes({
      establishment_id: activeTenant.establishment.id,
      clientSession: payload.client_session_id,
      customerName: customer?.full_name,
      customerPhone: customer?.phone,
      fulfillment_type,
      payment_method,
      cash_needs_change,
      cash_change_for_cents,
      coupon_code,
      customer_notes,
      address,
      items
    });

    // 1. Verificar idempotência rápida em memória ou no banco SQLite
    const existingOrder = this.state.orders.find((o) => o.establishment_id === activeTenant.establishment.id && o.idempotency_key === trimmedIdemKey)
      || (this.databaseDriver==='postgres' && await this.dbStore.getOrderByIdempotencyKey(trimmedIdemKey,activeTenant.establishment.id));

    if (existingOrder) {
      if (existingOrder.customer_scope_hash !== customerScopeHash) {
        this.metrics.idempotency_cross_customer_conflicts += 1;
        (this._pendingAuditLogs = this._pendingAuditLogs || []).push({
          correlation_id: corrId,
          request_id: reqId,
          order_id: existingOrder.id,
          public_code: existingOrder.public_code,
          idempotency_key_hash: idemKeyHash,
          operation: 'create_order',
          outcome: 'idempotency_cross_customer_conflict',
          error_code: 'IDEMPOTENCY_CROSS_CUSTOMER_CONFLICT',
          http_status: 409,
          latency_ms: Number((performance.now() - tStart).toFixed(2)),
          created_at: new Date().toISOString()
        });
        throw new Error('IDEMPOTENCY_CROSS_CUSTOMER_CONFLICT');
      }
      if (existingOrder.idempotency_payload_hash !== idempotencyPayloadHash) {
        this.metrics.idempotency_payload_conflicts += 1;
        (this._pendingAuditLogs = this._pendingAuditLogs || []).push({
          correlation_id: corrId,
          request_id: reqId,
          order_id: existingOrder.id,
          public_code: existingOrder.public_code,
          idempotency_key_hash: idemKeyHash,
          operation: 'create_order',
          outcome: 'idempotency_payload_conflict',
          error_code: 'IDEMPOTENCY_PAYLOAD_CONFLICT',
          http_status: 409,
          latency_ms: Number((performance.now() - tStart).toFixed(2)),
          created_at: new Date().toISOString()
        });
        throw new Error('IDEMPOTENCY_PAYLOAD_CONFLICT');
      }
      this.metrics.idempotent_replays += 1;
      (this._pendingAuditLogs = this._pendingAuditLogs || []).push({
        correlation_id: corrId,
        request_id: reqId,
        order_id: existingOrder.id,
        public_code: existingOrder.public_code,
        idempotency_key_hash: idemKeyHash,
        operation: 'create_order',
        outcome: 'idempotent_replay',
        error_code: null,
        http_status: 200,
        latency_ms: Number((performance.now() - tStart).toFixed(2)),
        created_at: new Date().toISOString()
      });
      return {
        idempotent_replay: true,
        persisted: true,
        correlation_id: corrId,
        request_id: reqId,
        order_access_token: existingOrder.order_access_token || this._recoverAccess(existingOrder),
        order: this._sanitizeOrderForResponse(existingOrder)
      };
    }

    if (!this.isOpen(activeTenant.establishment)) throw Error('STORE_CLOSED');
    // 2. Validar Dados do Cliente
    const nameParts = String(customer?.full_name || '').trim().split(/\s+/).filter(Boolean);
    if (!customer || nameParts.length < 2) {
      this.metrics.validation_rejections += 1;
      throw new Error('CUSTOMER_NAME_REQUIRED');
    }
    if (cleanPhone.length < 10 || cleanPhone.length > 11) {
      this.metrics.validation_rejections += 1;
      throw new Error('CUSTOMER_PHONE_INVALID');
    }

    // 3. Validar Modalidade Entrega vs Retirada
    if (fulfillment_type === 'delivery') {
      if (!activeTenant.establishment.allow_delivery) {
        this.metrics.validation_rejections += 1;
        throw new Error('DELIVERY_DISABLED');
      }
      if (
        !address ||
        !String(address.neighborhood || '').trim() ||
        !String(address.street || '').trim() ||
        !String(address.street_number || '').trim()
      ) {
        this.metrics.validation_rejections += 1;
        throw new Error('DELIVERY_ADDRESS_REQUIRED');
      }
    } else if (fulfillment_type === 'pickup') {
      if (!activeTenant.establishment.allow_pickup) {
        this.metrics.validation_rejections += 1;
        throw new Error('PICKUP_DISABLED');
      }
    } else {
      this.metrics.validation_rejections += 1;
      throw new Error('INVALID_FULFILLMENT_TYPE');
    }

    if ((Array.isArray(items) && items.some(i => i?.item_notes?.length>1500)) ||
        typeof customer_notes!=='string' || customer_notes.length>1500 ||
        (payload.client_session_id!=null && !/^[a-zA-Z0-9_-]{8,128}$/.test(payload.client_session_id))) {
      throw Error('INVALID_ITEM_PAYLOAD');
    }
    // 4. Recalcular Preços, Taxas e Descontos no Servidor (Ignorando qualquer valor enviado pelo cliente)
    let totals;
    try {
      totals = this.calculateCartTotals({
        items,
        fulfillmentType: fulfillment_type,
        neighborhood: address?.neighborhood || 'Centro',
        couponCode: coupon_code,
        strictNeighborhood: fulfillment_type === 'delivery',
        targetEstablishmentId: activeTenant.establishment.id
      });
    } catch (err) {
      this.metrics.validation_rejections += 1;
      throw err;
    }

    if (fulfillment_type === 'delivery' && totals.subtotal_cents < activeTenant.establishment.min_order_cents) {
      this.metrics.validation_rejections += 1;
      throw new Error(`MIN_ORDER_NOT_MET:${this.state.establishment.min_order_cents}`);
    }

    // 5. Validar Forma de Pagamento
    if (!['pix', 'card_on_delivery', 'cash'].includes(payment_method)) {
      this.metrics.validation_rejections += 1;
      throw new Error('INVALID_PAYMENT_METHOD');
    }
    if (payload.expected_total_cents !== undefined && payload.expected_total_cents !== totals.total_cents) throw Error('CART_PRICE_CHANGED');
    if (payment_method==='card_on_delivery' && !activeTenant.settings.card_on_delivery_enabled) throw Error('CARD_PAYMENT_DISABLED');
    if (payment_method === 'pix' && !activeTenant.settings.pix_enabled) {
      this.metrics.validation_rejections += 1;
      throw new Error('PIX_PAYMENT_DISABLED');
    }
    if (payment_method === 'cash') {
      if (!activeTenant.settings.cash_enabled) {
        this.metrics.validation_rejections += 1;
        throw new Error('CASH_PAYMENT_DISABLED');
      }
      if (cash_needs_change) {
        const parsedChange = Number(cash_change_for_cents);
        if (!Number.isSafeInteger(parsedChange) || parsedChange>2147483647 || parsedChange < totals.total_cents) {
          this.metrics.validation_rejections += 1;
          throw new Error('INVALID_CASH_CHANGE_AMOUNT');
        }
      }
    }

    // 6. Gerar token criptográfico de acesso isolado do pedido e executar transação única no SQLite
    const orderAccessToken = orderToken(resolvedEstId,trimmedIdemKey,idempotencyPayloadHash);
    const accessTokenHash = sha256Hex(orderAccessToken);
    const nowIso = new Date().toISOString();
    const timestampMs = Date.now();
    const effectiveTtlMs = access_token_ttl_ms !== null ? Number(access_token_ttl_ms) : this.orderAccessTokenTtlMs;
    const accessTokenExpiresAt = new Date(timestampMs + effectiveTtlMs).toISOString();

    const isWaConfigured = this.whatsAppEnabled() &&
      Boolean(this.state.settings.whatsapp_cloud_enabled) &&
      Boolean(this.state.settings.whatsapp_phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID) &&
      (Boolean(this.whatsappAccessToken) || Boolean(this.whatsappTransport));

    const initialWaStatus = isWaConfigured ? 'queued_outbox' : 'not_configured';
    const useSinglePassWa = !isWaConfigured && !this.whatsappTransport;
    const useSinglePassTracking = !this.capiTransport;

    const paymentKey = payment_method==='pix' ? pixKey(activeTenant.settings.pix_key,activeTenant.settings.pix_key_type) : null;
    const pixCode =
      payment_method === 'pix'
        ? generatePixPayload({
            pixKey: paymentKey,
            holderName: activeTenant.settings.pix_holder_name,
            city: activeTenant.establishment.address_city,
            amountCents: totals.total_cents
          })
        : null;

    const customerObj = {
      full_name: String(customer.full_name).trim(),
      phone: cleanPhone,
      whatsapp_opt_in: customer.whatsapp_opt_in === true,
      lgpd_consent: Boolean(lgpd_consent)
    };
    const addressObj =
      fulfillment_type === 'delivery'
        ? {
            neighborhood: String(address.neighborhood).trim(),
            street: String(address.street).trim(),
            street_number: String(address.street_number).trim(),
            complement: String(address.complement || '').trim(),
            reference_point: String(address.reference_point || '').trim()
          }
        : null;

    const draftOrderForTemplate = {
      public_code: '__PUBLIC_CODE__',
      created_at: nowIso,
      fulfillment_type,
      payment_method,
      cash_needs_change: Boolean(cash_needs_change),
      cash_change_for_cents: cash_needs_change ? Number(cash_change_for_cents) : null,
      cash_change_amount_cents:
        cash_needs_change && Number(cash_change_for_cents) > totals.total_cents
          ? Number(cash_change_for_cents) - totals.total_cents
          : 0,
      subtotal_cents: totals.subtotal_cents,
      discount_cents: totals.discount_cents,
      delivery_fee_cents: totals.delivery_fee_cents,
      total_cents: totals.total_cents,
      coupon_code: totals.applied_coupon?.code || null,
      customer: customerObj,
      address: addressObj,
      items: totals.verifiedItems,
      customer_notes: String(customer_notes || '').trim(),
      estimated_minutes: totals.estimated_minutes
    };

    const initialWaMessages = useSinglePassWa
      ? [
          {
            id: `wamsg-${timestampMs}-m-${Math.random().toString(36).slice(2, 7)}`,
            direction: 'to_merchant',
            stage: 'merchant_order_received',
            recipient_phone: activeTenant.settings.whatsapp_merchant_recipient_phone || activeTenant.establishment.whatsapp,
            message_body_template: this.formatMerchantWhatsAppOrderMessage(draftOrderForTemplate),
            status: 'not_configured',
            last_error:
              'WHATSAPP_CLOUD_API_CREDENTIALS_NOT_CONFIGURED: Configure WHATSAPP_ACCESS_TOKEN e WHATSAPP_PHONE_NUMBER_ID para envio ativo.'
          },
          ...(customerObj.whatsapp_opt_in
            ? [
                {
                  id: `wamsg-${timestampMs}-c-${Math.random().toString(36).slice(2, 7)}`,
                  direction: 'to_customer',
                  stage: 'customer_order_received',
                  recipient_phone: cleanPhone,
                  message_body_template: this.formatCustomerStageMessage(draftOrderForTemplate, 'customer_order_received'),
                  status: 'not_configured',
                  last_error:
                    'WHATSAPP_CLOUD_API_CREDENTIALS_NOT_CONFIGURED: Configure WHATSAPP_ACCESS_TOKEN e WHATSAPP_PHONE_NUMBER_ID para envio ativo.'
                }
              ]
            : [])
        ]
      : null;

    if (initialWaMessages) {
      for (let i=initialWaMessages.length-1;i>=0;i--) if (!initialWaMessages[i].recipient_phone?.trim()) initialWaMessages.splice(i,1);
    }
    const requireConsent = this.state.settings.require_lgpd_consent;
    const canFireMarketingTags = !requireConsent || Boolean(lgpd_consent);
    const initialTrackingEvent = useSinglePassTracking
      ? {
          id: `trk-${timestampMs}-${Math.random().toString(36).slice(2, 6)}`,
          event_id: event_id || null,
          event_name: 'purchase',
          ga4_event_name: 'purchase',
          meta_event_name: 'Purchase',
          value_cents: totals.total_cents,
          consent_granted: Boolean(lgpd_consent),
          browser_dispatched: canFireMarketingTags,
          server_capi_dispatched: false,
          server_capi_status: canFireMarketingTags && this.state.settings.meta_capi_enabled ? 'ready_awaiting_meta_capi_token' : 'skipped_no_consent',
          payload: {
            value: Number((totals.total_cents / 100).toFixed(2)),
            currency: 'BRL',
            coupon: totals.applied_coupon?.code || null,
            shipping: Number((totals.delivery_fee_cents / 100).toFixed(2)),
            items: totals.verifiedItems.map((it) => ({
              item_id: it.product_id,
              item_name: it.product_name,
              quantity: it.quantity,
              price: Number(((it.unit_price_cents + it.addons_price_cents) / 100).toFixed(2))
            }))
          }
        }
      : null;

    let txResult;
    try {
      txResult = await this.dbStore.createOrderTransaction({
        establishment_id: activeTenant.establishment.id,
        idempotency_key: trimmedIdemKey,
        idempotency_key_hash: idemKeyHash,
        idempotency_payload_hash: idempotencyPayloadHash,
        customer_scope_hash: customerScopeHash,
        access_token_hash: accessTokenHash,
        order_access_token: orderAccessToken,
        access_token_expires_at: accessTokenExpiresAt,
        correlation_id: corrId,
        request_id: reqId,
        fulfillment_type,
        status: 'received',
        whatsapp_status: initialWaStatus,
        payment_method,
        payment_status: payment_method === 'pix' ? 'awaiting_pix' : 'pending',
        pix_details:
          payment_method === 'pix'
            ? {
                pix_key: paymentKey,
                pix_key_type: activeTenant.settings.pix_key_type,
                holder_name: activeTenant.settings.pix_holder_name,
                bank_name: activeTenant.settings.pix_bank_name,
                copy_paste_code: pixCode
              }
            : null,
        cash_needs_change: Boolean(cash_needs_change),
        cash_change_for_cents: cash_needs_change ? Number(cash_change_for_cents) : null,
        cash_change_amount_cents:
          cash_needs_change && Number(cash_change_for_cents) > totals.total_cents
            ? Number(cash_change_for_cents) - totals.total_cents
            : 0,
        subtotal_cents: totals.subtotal_cents,
        discount_cents: totals.discount_cents,
        delivery_fee_cents: totals.delivery_fee_cents,
        total_cents: totals.total_cents,
        coupon_code: totals.applied_coupon?.code || null,
        applied_coupon_id: totals.applied_coupon?.id || null,
        customer: customerObj,
        address: addressObj,
        items: totals.verifiedItems,
        customer_notes: String(customer_notes || '').trim(),
        pricing_snapshot: {
          half_pizza_pricing_rule: this.state.settings.half_pizza_pricing_rule,
          subtotal_cents: totals.subtotal_cents,
          discount_cents: totals.discount_cents,
          delivery_fee_cents: totals.delivery_fee_cents,
          total_cents: totals.total_cents,
          verified_at: nowIso
        },
        estimated_minutes: totals.estimated_minutes,
        status_history: [
          {
            previous_status: null,
            new_status: 'received',
            changed_by: 'checkout_backend',
            notes: 'Pedido recebido e validado pelo servidor',
            timestamp: nowIso
          },
          {
            previous_status: 'received',
            new_status: 'persisted',
            changed_by: 'database_transaction',
            notes: 'Pedido e itens gravados atomicamente no banco de dados',
            timestamp: nowIso
          }
        ],
        attribution: attribution && lgpd_consent === true && !attribution.simulated
          ? {
              first_utm_source: attribution.first_utm_source || attribution.utm_source || 'direct',
              first_utm_medium: attribution.first_utm_medium || attribution.utm_medium || 'none',
              first_utm_campaign: attribution.first_utm_campaign || attribution.utm_campaign || null,
              last_utm_source: attribution.last_utm_source || attribution.utm_source || 'direct',
              last_utm_medium: attribution.last_utm_medium || attribution.utm_medium || 'none',
              last_utm_campaign: attribution.last_utm_campaign || attribution.utm_campaign || null,
              last_utm_content: attribution.last_utm_content || attribution.utm_content || null,
              last_utm_term: attribution.last_utm_term || attribution.utm_term || null,
              gclid: attribution.gclid || null,
              fbclid: attribution.fbclid || null,
              fbc: attribution.fbc || null,
              fbp: attribution.fbp || null
            }
          : null,
        event_id,
        initial_tracking_event: initialTrackingEvent,
        initial_wa_messages: initialWaMessages,
        now_iso: nowIso,
        timestamp_ms: timestampMs,
        simulate_mid_tx_failure: Boolean(_simulateMidTransactionFailure),
        simulate_fk_violation: Boolean(_simulateForeignKeyViolation),
        simulate_notification_outbox_failure: Boolean(_simulateNotificationOutboxFailure),
        push_max_attempts: Math.max(1, Number(process.env.PUSH_MAX_ATTEMPTS ?? 3))
      });
    } catch (err) {
      this.metrics.transaction_rollbacks += 1;
      throw err;
    }

    if (txResult.idempotent_replay) {
      this.metrics.idempotent_replays += 1;
      return {
        idempotent_replay: true,
        persisted: true,
        correlation_id: corrId,
        request_id: reqId,
        order_access_token: txResult.order.order_access_token || this._recoverAccess(txResult.order),
        order: this._sanitizeOrderForResponse(txResult.order)
      };
    }

    const orderRecord = txResult.order;
    this.metrics.orders_created += 1;
    this.orderSequence = orderRecord.order_number;

    if (totals.applied_coupon) {
      const c = this.state.coupons.find((cp) => cp.id === totals.applied_coupon.id);
      if (c) c.used_count += 1;
    }

    this.state.orders.unshift(orderRecord);

    if (orderRecord.attribution) {
      this.state.campaign_attributions.push({
        order_id: orderRecord.id,
        public_code: orderRecord.public_code,
        ...orderRecord.attribution,
        created_at: nowIso
      });
    }

    // O commit é definitivo. Erros de terceiros não mudam a resposta da venda.
    try {
      if (useSinglePassTracking && initialTrackingEvent) {
        this.state.tracking_events.unshift({
          ...initialTrackingEvent,
          event_id: orderRecord.purchase_event_id,
          order_id: orderRecord.id,
          payload: { ...initialTrackingEvent.payload, transaction_id: orderRecord.public_code },
          created_at: nowIso
        });
      } else {
        await this.recordTrackingEvent({
          event_id: orderRecord.purchase_event_id,
          order_id: orderRecord.id,
          event_name: 'purchase',
          ga4_event_name: 'purchase',
          meta_event_name: 'Purchase',
          value_cents: orderRecord.total_cents,
          consent_granted: Boolean(lgpd_consent),
          payload: {
            transaction_id: orderRecord.public_code,
            value: Number((orderRecord.total_cents / 100).toFixed(2)),
            currency: 'BRL',
            coupon: orderRecord.coupon_code,
            shipping: Number((orderRecord.delivery_fee_cents / 100).toFixed(2)),
            items: orderRecord.items.map((it) => ({
              item_id: it.product_id,
              item_name: it.product_name,
              quantity: it.quantity,
              price: Number(((it.unit_price_cents + it.addons_price_cents) / 100).toFixed(2))
            }))
          }
        });
      }

      } catch { this.metrics.tracking_errors = (this.metrics.tracking_errors || 0)+1; }

      try {
      if (useSinglePassWa && initialWaMessages) {
        for (const m of initialWaMessages) {
          this.fencingCounter += 1;
          this.state.whatsapp_messages.unshift({
            id: m.id,
            order_id: orderRecord.id,
            public_code: orderRecord.public_code,
            deduplication_key: `order:${orderRecord.id}:stage:${m.stage}`,
            direction: m.direction,
            stage: m.stage,
            recipient_phone: m.recipient_phone,
            message_body: m.message_body_template.replace('__PUBLIC_CODE__', orderRecord.public_code),
            wa_message_id: null,
            status: m.status,
            attempt_count: 0,
            max_attempts: 3,
            next_retry_at: null,
            last_error: m.last_error,
            fencing_token: this.fencingCounter,
            sent_at: null,
            delivered_at: null,
            created_at: nowIso,
            updated_at: nowIso
          });
        }
      } else {
        await this.dispatchWhatsAppMessage({
          order: orderRecord,
          direction: 'to_merchant',
          stage: 'merchant_order_received',
          recipient_phone: activeTenant.settings.whatsapp_merchant_recipient_phone || activeTenant.establishment.whatsapp,
          message_body: this.formatMerchantWhatsAppOrderMessage(orderRecord)
        });

        if (orderRecord.customer.whatsapp_opt_in) {
          await this.dispatchWhatsAppMessage({
            order: orderRecord,
            direction: 'to_customer',
            stage: 'customer_order_received',
            recipient_phone: orderRecord.customer.phone,
            message_body: this.formatCustomerStageMessage(orderRecord, 'customer_order_received')
          });
        }
      }

    } catch { this.metrics.whatsapp_errors = (this.metrics.whatsapp_errors || 0)+1; }
    const freshOrder = this.state.orders.find((o) => o.id === orderRecord.id) || orderRecord;

    return {
      idempotent_replay: false,
      persisted: true,
      notification_outbox: txResult.notification_outbox || null,
      correlation_id: corrId,
      request_id: reqId,
      order_access_token: freshOrder.order_access_token,
      order: this._sanitizeOrderForResponse(freshOrder)
    };
  }

  /**
   * 4. CONSULTA ISOLADA DE PEDIDO (O(1) no Banco + Bloqueio e Auditoria de Acesso Cruzado)
   */
  async getOrderForCustomer({ orderIdOrPublicCode, accessToken, expectedEstablishmentId = null, correlationId = 'corr-get', requestId = 'req-get' }) {
    if (!orderIdOrPublicCode || !accessToken || typeof accessToken !== 'string') {
      this.metrics.unauthorized_access_blocks += 1;
      (this._pendingAuditLogs = this._pendingAuditLogs || []).push({
        correlation_id: correlationId,
        request_id: requestId,
        order_id: null,
        public_code: null,
        idempotency_key_hash: null,
        operation: 'get_order_customer',
        outcome: 'unauthorized_access_blocked',
        error_code: 'FORBIDDEN_ORDER_ACCESS',
        http_status: 403,
        latency_ms: 0,
        created_at: new Date().toISOString()
      });
      throw new Error('FORBIDDEN_ORDER_ACCESS');
    }

    const order = this.databaseDriver === 'postgres'
      ? await this.dbStore.getOrderByIdOrCode(orderIdOrPublicCode)
      : this.state.orders.find(o=>o.id===orderIdOrPublicCode || o.public_code===orderIdOrPublicCode)
        || await this.dbStore.getOrderByIdOrCode(orderIdOrPublicCode);

    if (!order) {
      this.metrics.unauthorized_access_blocks += 1;
      (this._pendingAuditLogs = this._pendingAuditLogs || []).push({
        correlation_id: correlationId,
        request_id: requestId,
        order_id: null,
        public_code: null,
        idempotency_key_hash: null,
        operation: 'get_order_customer',
        outcome: 'unauthorized_access_blocked',
        error_code: 'FORBIDDEN_ORDER_ACCESS',
        http_status: 403,
        latency_ms: 0,
        created_at: new Date().toISOString()
      });
      throw new Error('FORBIDDEN_ORDER_ACCESS');
    }

    if (expectedEstablishmentId && order.establishment_id !== expectedEstablishmentId) {
      this.metrics.unauthorized_access_blocks += 1;
      (this._pendingAuditLogs = this._pendingAuditLogs || []).push({
        correlation_id: correlationId,
        request_id: requestId,
        order_id: order.id,
        public_code: order.public_code,
        idempotency_key_hash: null,
        operation: 'get_order_customer_cross_tenant',
        outcome: 'unauthorized_access_blocked',
        error_code: 'FORBIDDEN_ORDER_ACCESS',
        http_status: 403,
        latency_ms: 0,
        created_at: new Date().toISOString()
      });
      throw new Error('FORBIDDEN_ORDER_ACCESS');
    }

    const providedHash = sha256Hex(accessToken.trim());
    if (!constantTimeStringEqual(providedHash, order.access_token_hash)) {
      this.metrics.unauthorized_access_blocks += 1;
      (this._pendingAuditLogs = this._pendingAuditLogs || []).push({
        correlation_id: correlationId,
        request_id: requestId,
        order_id: order.id,
        public_code: order.public_code,
        idempotency_key_hash: null,
        operation: 'get_order_customer',
        outcome: 'unauthorized_access_blocked',
        error_code: 'FORBIDDEN_ORDER_ACCESS',
        http_status: 403,
        latency_ms: 0,
        created_at: new Date().toISOString()
      });
      throw new Error('FORBIDDEN_ORDER_ACCESS');
    }

    if (order.access_token_expires_at && new Date(order.access_token_expires_at).getTime() <= Date.now()) {
      this.metrics.unauthorized_access_blocks += 1;
      (this._pendingAuditLogs = this._pendingAuditLogs || []).push({
        correlation_id: correlationId,
        request_id: requestId,
        order_id: order.id,
        public_code: order.public_code,
        idempotency_key_hash: null,
        operation: 'get_order_customer_expired_token',
        outcome: 'unauthorized_access_blocked',
        error_code: 'ORDER_ACCESS_TOKEN_EXPIRED',
        http_status: 403,
        latency_ms: 0,
        created_at: new Date().toISOString()
      });
      throw new Error('ORDER_ACCESS_TOKEN_EXPIRED');
    }

    return this._sanitizeOrderForCustomerLookup(order);
  }

  async getOrderForAdmin(orderIdOrPublicCode, adminEstablishmentId = '*') {
    const order = this.databaseDriver === 'postgres'
      ? await this.dbStore.getOrderByIdOrCode(orderIdOrPublicCode)
      : this.state.orders.find(o=>o.id===orderIdOrPublicCode || o.public_code===orderIdOrPublicCode)
        || await this.dbStore.getOrderByIdOrCode(orderIdOrPublicCode);
    if (!order) {
      throw new Error('ORDER_NOT_FOUND');
    }
    if (adminEstablishmentId && adminEstablishmentId !== '*' && order.establishment_id !== adminEstablishmentId) {
      this.metrics.unauthorized_access_blocks += 1;
      throw new Error('CROSS_ESTABLISHMENT_ADMIN_FORBIDDEN');
    }
    return this._sanitizeOrderForResponse(order);
  }

  recordBlockedMutation({ orderIdOrPublicCode, correlationId = 'corr-mut', requestId = 'req-mut' }) {
    this.metrics.unauthorized_mutation_blocks += 1;
    (this._pendingAuditLogs = this._pendingAuditLogs || []).push({
      correlation_id: correlationId,
      request_id: requestId,
      order_id: null,
      public_code: String(orderIdOrPublicCode || '').slice(0, 32),
      idempotency_key_hash: null,
      operation: 'modify_order_customer_attempt',
      outcome: 'unauthorized_mutation_blocked',
      error_code: 'FORBIDDEN_ORDER_MODIFICATION',
      http_status: 403,
      latency_ms: 0,
      created_at: new Date().toISOString()
    });
  }

  async getDatabaseIntegrityReport() {
    const pending = this._pendingAuditLogs || [];
    this._pendingAuditLogs = [];
    return await this.dbStore.getIntegrityReport(pending);
  }

  async getObservabilitySnapshot() {
    const sorted = [...this.metrics.latencies_ms].sort((a, b) => a - b);
    const pct = (p) => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]);
    return {
      metrics: {
        ...this.metrics,
        latency_p50_ms: pct(0.5),
        latency_p95_ms: pct(0.95),
        latency_p99_ms: pct(0.99),
        total_recorded_operations: sorted.length
      },
      db_integrity: await this.getDatabaseIntegrityReport()
    };
  }

  /**
   * 5. FORMATAÇÃO DA MENSAGEM WHATSAPP PARA A PIZZARIA
   */
  formatMerchantWhatsAppOrderMessage(order) {
    const itemsText = order.items
      .map((it, idx) => {
        const sizeLabel = it.pizza_size_name ? ` [${it.pizza_size_name}]` : '';
        const flavorsLabel =
          it.selected_flavors && it.selected_flavors.length > 0
            ? `\n   • Sabores: ${it.selected_flavors.map((f) => `${f.fraction} ${f.name}`).join(' + ')}`
            : '';
        const doughLabel = it.selected_dough ? `\n   • Massa: ${it.selected_dough.name}` : '';
        const crustLabel = it.selected_crust ? `\n   • Borda: ${it.selected_crust.name}` : '';
        const addonsLabel =
          it.selected_addons && it.selected_addons.length > 0
            ? `\n   • Adicionais: ${it.selected_addons.map((a) => a.name).join(', ')}`
            : '';
        const notesLabel = it.item_notes ? `\n   • Obs. Item: "${it.item_notes}"` : '';
        return `${idx + 1}. *${it.quantity}x ${it.product_name}*${sizeLabel} — ${formatBRL(it.line_total_cents)}${flavorsLabel}${doughLabel}${crustLabel}${addonsLabel}${notesLabel}`;
      })
      .join('\n\n');

    const addressBlock =
      order.fulfillment_type === 'delivery' && order.address
        ? `📍 *ENTREGA:* ${order.address.street}, nº ${order.address.street_number}${order.address.complement ? ` (${order.address.complement})` : ''} — Bairro: ${order.address.neighborhood}${order.address.reference_point ? `\n   Ref: ${order.address.reference_point}` : ''}`
        : `🏪 *RETIRADA NO BALCÃO DA PIZZARIA*`;

    let paymentBlock = '';
    if (order.payment_method === 'pix') {
      paymentBlock = `💠 *Pagamento:* Pix Direto (${this.state.settings.pix_key}) — Status: Aguardando Confirmação`;
    } else if (order.payment_method === 'card_on_delivery') {
      paymentBlock = `💳 *Pagamento:* Cartão na ${order.fulfillment_type === 'delivery' ? 'Entrega' : 'Retirada'} (Levar maquininha)`;
    } else {
      paymentBlock = order.cash_needs_change
        ? `💵 *Pagamento:* Dinheiro (Troco para ${formatBRL(order.cash_change_for_cents)} — Levar ${formatBRL(order.cash_change_amount_cents)} de troco)`
        : `💵 *Pagamento:* Dinheiro (Não precisa de troco)`;
    }

    return [
      `🍕 *NOVO PEDIDO #${order.public_code}*`,
      `🕒 Horário: ${new Date(order.created_at).toLocaleString('pt-BR')}`,
      `👤 Cliente: *${order.customer.full_name}*`,
      `📱 WhatsApp: ${order.customer.phone}`,
      addressBlock,
      `--------------------------------`,
      `*ITENS DO PEDIDO:*`,
      itemsText,
      `--------------------------------`,
      order.customer_notes ? `📝 *Observações Gerais:* ${order.customer_notes}\n--------------------------------` : null,
      `Subtotal: ${formatBRL(order.subtotal_cents)}`,
      order.discount_cents > 0 ? `Desconto (${order.coupon_code || 'Promo'}): -${formatBRL(order.discount_cents)}` : null,
      `Taxa de Entrega: ${order.delivery_fee_cents === 0 ? 'GRÁTIS' : formatBRL(order.delivery_fee_cents)}`,
      `💰 *TOTAL DO PEDIDO: ${formatBRL(order.total_cents)}*`,
      paymentBlock
    ]
      .filter(Boolean)
      .join('\n');
  }

  /**
   * 6. FORMATAÇÃO DAS MENSAGENS DE ATUALIZAÇÃO DE STATUS PARA O CLIENTE
   */
  formatCustomerStageMessage(order, stage) {
    const storeName = this.state.establishment.name;
    const payLabel = {
      pix: 'Pix Direto à Pizzaria',
      card_on_delivery: `Cartão na ${order.fulfillment_type === 'delivery' ? 'Entrega' : 'Retirada'}`,
      cash: 'Dinheiro'
    }[order.payment_method];

    switch (stage) {
      case 'customer_order_received':
        return (
          `Olá, *${order.customer.full_name}*! 🍕\n` +
          `Recebemos seu pedido *#${order.public_code}* na *${storeName}* e ele já está *aguardando confirmação*.\n` +
          `• Total: *${formatBRL(order.total_cents)}*\n` +
          `• Forma de pagamento: ${payLabel}` +
          (order.payment_method === 'pix'
            ? `\n• Chave Pix (${this.state.settings.pix_key_type.toUpperCase()}): ${this.state.settings.pix_key}`
            : '')
        );
      case 'customer_order_confirmed':
        return (
          `✅ *Pedido Confirmado — #${order.public_code}*\n` +
          `Olá, *${order.customer.full_name}*! A *${storeName}* confirmou seu pedido:\n` +
          `• Número do Pedido: *#${order.public_code}*\n` +
          `• Valor Total: *${formatBRL(order.total_cents)}*\n` +
          `• Forma de Pagamento: *${payLabel}*\n` +
          `• Tempo Estimado de Espera: *~${order.estimated_minutes} minutos*`
        );
      case 'customer_order_preparing':
        return (
          `🔥 *Pedido em Produção — #${order.public_code}*\n` +
          `Sua pizza já está sendo aberta artesanalmente e indo para o nosso forno a lenha a 420°C!`
        );
      case 'customer_order_out_for_delivery':
        return (
          `🛵 *Saiu para Entrega — #${order.public_code}*\n` +
          `Boas notícias, *${order.customer.full_name}*! Seu pedido acabou de sair do forno e está a caminho do seu endereço (${order.address?.street}, ${order.address?.street_number}).`
        );
      case 'customer_order_ready_for_pickup':
        return (
          `🛍️ *Pedido Pronto para Retirada — #${order.public_code}*\n` +
          `Olá, *${order.customer.full_name}*! Seu pedido está quentinho e pronto para retirada no balcão da *${storeName}* (${this.state.establishment.address_street}, ${this.state.establishment.address_number}).`
        );
      case 'customer_order_completed':
        return (
          `🍕 *Pedido Concluído — #${order.public_code}*\n` +
          `Obrigado por escolher a *${storeName}*, ${order.customer.full_name}! Bom apetite e até a próxima!`
        );
      default:
        return `Atualização do pedido #${order.public_code}`;
    }
  }

  _sanitizeExternalError(err, secrets = []) {
    let msg = String(err?.name === 'AbortError' ? 'EXTERNAL_HTTP_TIMEOUT' : (err?.message || 'EXTERNAL_TRANSPORT_ERROR'));
    for (const s of secrets) {
      if (s && typeof s === 'string' && s.length >= 6) {
        msg = msg.split(s).join('[REDACTED]');
      }
    }
    msg = msg.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]');
    return msg.slice(0, 220);
  }

  whatsAppEnabled() {
    return Boolean((process.env.NODE_ENV!=='production' && (this.whatsappTransport || this.whatsappLoopback)) ||
      (this.databaseDriver==='postgres' && process.env.WHATSAPP_CLOUD_ENABLED==='true'));
  }

  async _sendWhatsAppCloudApiHttp({ phoneNumberId, to, body, deduplicationKey, token, template }) {
    const cleanTo = String(to || '').replace(/\D/g, '');
    if (!phoneNumberId || !cleanTo || !token) {
      throw new Error('WHATSAPP_INVALID_DISPATCH_PARAMS');
    }
    const endpoint = `${this.whatsappApiBaseUrl}/${encodeURIComponent(phoneNumberId)}/messages`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.whatsappTimeoutMs);
    try {
      const res = await fetch(endpoint, {
        method: 'POST', redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: cleanTo,
          ...(template ? {type:'template',template} :
            {type:'text',text:{preview_url:false,body:String(body || '').slice(0,4096)}})
        }),
        signal: controller.signal
      });
      const text = await res.text();
      let parsed = null;
      try { parsed = text ? JSON.parse(text) : null; } catch {}
      if (!res.ok) {
        const metaCode = parsed?.error?.code ? `:code_${parsed.error.code}` : '';
        if (res.status === 429) {
          /** @type {ProviderError} */
          const httpErr = new Error(`WHATSAPP_HTTP_TRANSIENT_429${metaCode}`);
          httpErr.isDefiniteHttpResponse = true;
          httpErr.outcomeClass = 'transient_known';
          throw httpErr;
        }
        if (res.status >= 500) {
          /** @type {ProviderError} */
          const httpErr = new Error(`WHATSAPP_HTTP_UNCERTAIN_5XX_${res.status}${metaCode}`);
          httpErr.isUncertainDelivery = true;
          httpErr.outcomeClass = 'uncertain';
          throw httpErr;
        }
        /** @type {ProviderError} */
        const httpErr = new Error(`WHATSAPP_HTTP_DEFINITE_REJECT_${res.status}${metaCode}`);
        httpErr.isDefiniteHttpResponse = true;
        httpErr.isDefiniteReject = true;
        httpErr.outcomeClass = 'definite_reject';
        throw httpErr;
      }
      return parsed || {};
    } catch (err) {
      if (!err?.isDefiniteHttpResponse) {
        err.isUncertainDelivery = true;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async _sendMetaCapiHttp({ pixelId, event_name, event_id, value, currency = 'BRL', payload = /** @type {Record<string,string>} */ ({}), token }) {
    if (!pixelId || !event_name || !event_id || !token) {
      throw new Error('META_CAPI_INVALID_PARAMS');
    }
    const numericVal = Number(value);
    if (!Number.isFinite(numericVal) || numericVal < 0) {
      throw new Error('META_CAPI_INVALID_VALUE');
    }
    const userData = {};
    if (payload?.customer_phone_hash) {
      userData.ph = [String(payload.customer_phone_hash)];
    } else if (payload?.customer_phone) {
      let digits = String(payload.customer_phone).replace(/\D/g, '');
      if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
      if (digits.length >= 10) userData.ph = [sha256Hex(digits)];
    }
    if (payload?.customer_email_hash) {
      userData.em = [String(payload.customer_email_hash)];
    } else if (payload?.customer_email) {
      const normEmail = String(payload.customer_email).trim().toLowerCase();
      if (normEmail.includes('@')) userData.em = [sha256Hex(normEmail)];
    }
    if (payload?.client_ip_address) userData.client_ip_address = String(payload.client_ip_address);
    if (payload?.client_user_agent) userData.client_user_agent = String(payload.client_user_agent);

    const customData = {
      currency: String(currency || 'BRL'),
      value: Number(numericVal.toFixed(2))
    };
    if (payload?.transaction_id) customData.order_id = String(payload.transaction_id);

    const reqBody = {
      data: [
        {
          event_name: String(event_name),
          event_time: Math.floor(Date.now() / 1000),
          event_id: String(event_id),
          action_source: 'website',
          custom_data: customData,
          ...(Object.keys(userData).length > 0 ? { user_data: userData } : {})
        }
      ],
      ...(this.metaCapiTestEventCode ? { test_event_code: this.metaCapiTestEventCode } : {})
    };

    const endpoint = `${this.metaCapiBaseUrl}/${encodeURIComponent(pixelId)}/events`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.metaCapiTimeoutMs);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify(reqBody),
        signal: controller.signal
      });
      const text = await res.text();
      let parsed = null;
      try { parsed = text ? JSON.parse(text) : null; } catch {}
      if (!res.ok) {
        const metaCode = parsed?.error?.code ? `:code_${parsed.error.code}` : '';
        if (res.status === 429) {
          /** @type {ProviderError} */
          const e = new Error(`META_CAPI_HTTP_TRANSIENT_429${metaCode}`);
          e.outcomeClass = 'transient_known';
          throw e;
        }
        if (res.status >= 500) {
          /** @type {ProviderError} */
          const e = new Error(`META_CAPI_HTTP_UNCERTAIN_5XX_${res.status}${metaCode}`);
          e.isUncertainOutcome = true;
          e.outcomeClass = 'uncertain';
          throw e;
        }
        /** @type {ProviderError} */
        const e = new Error(`META_CAPI_HTTP_CLIENT_${res.status}${metaCode}`);
        e.outcomeClass = 'definite_reject';
        throw e;
      }
      if (!parsed || Number(parsed.events_received || 0) < 1) {
        /** @type {ProviderError} */
        const e = new Error('META_CAPI_INVALID_ACK_RESPONSE');
        e.isUncertainOutcome = true;
        e.outcomeClass = 'uncertain';
        throw e;
      }
      return parsed;
    } catch (err) {
      if (!err?.outcomeClass) {
        err.isUncertainOutcome = true;
        err.outcomeClass = 'uncertain';
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 7. MOTOR DE OUTBOX E TRANSPORTE WHATSAPP CLOUD API (Persistente no Banco)
   */
  async dispatchWhatsAppMessage({ order, direction, stage, recipient_phone, message_body, forceRetry = false, allowUncertainResend = false }) {
    const deduplicationKey = `order:${order.id}:stage:${stage}`;
    let msgRecord = this.state.whatsapp_messages.find((m) => m.deduplication_key === deduplicationKey);

    if (msgRecord && ['sent', 'delivered', 'read'].includes(msgRecord.status) && !forceRetry) {
      return { deduplicated: true, message: structuredClone(msgRecord) };
    }

    this.fencingCounter += 1;
    const nowIso = new Date().toISOString();

    if (!msgRecord) {
      msgRecord = {
        id: `wamsg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        order_id: order.id,
        public_code: order.public_code,
        deduplication_key: deduplicationKey,
        direction,
        stage,
        recipient_phone,
        message_body,
        wa_message_id: null,
        status: 'queued',
        attempt_count: 0,
        max_attempts: 3,
        next_retry_at: null,
        last_error: null,
        fencing_token: this.fencingCounter,
        sent_at: null,
        delivered_at: null,
        created_at: nowIso,
        updated_at: nowIso
      };
      this.state.whatsapp_messages.unshift(msgRecord);
    } else {
      msgRecord.fencing_token = this.fencingCounter;
      msgRecord.updated_at = nowIso;
    }

    const resolvedPhoneNumberId = String(
      this.state.settings.whatsapp_phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID || ''
    ).trim();
    const resolvedWaToken = String(
      this.whatsappAccessToken || process.env.WHATSAPP_ACCESS_TOKEN || ''
    ).trim();
    const isConfigured = this.whatsAppEnabled() &&
      Boolean(this.state.settings.whatsapp_cloud_enabled) &&
      Boolean(resolvedPhoneNumberId) &&
      (Boolean(this.whatsappTransport) || Boolean(resolvedWaToken));

    const targetOrder = this.state.orders.find((o) => o.id === order.id);

    if (!isConfigured) {
      msgRecord.status = 'not_configured';
      msgRecord.last_error =
        'WHATSAPP_CLOUD_API_CREDENTIALS_NOT_CONFIGURED: Configure WHATSAPP_ACCESS_TOKEN e WHATSAPP_PHONE_NUMBER_ID para envio ativo.';
      msgRecord.updated_at = new Date().toISOString();
      if (targetOrder) targetOrder.whatsapp_status = 'not_configured';
      await this.dbStore.saveWhatsAppMessage(msgRecord, 'not_configured');
      return { deduplicated: false, message: structuredClone(msgRecord) };
    }

    if (typeof this.dbStore.claimWhatsAppMessageForDispatch === 'function') {
      const claim = await this.dbStore.claimWhatsAppMessageForDispatch(msgRecord, {
        forceRetry,
        allowUncertainResend
      });
      if (!claim.claimed) {
        if (claim.message) {
          Object.assign(msgRecord, claim.message);
        }
        if (claim.reason === 'max_attempts_exceeded') {
          msgRecord.status = 'failed';
          msgRecord.last_error = 'MAX_RETRY_ATTEMPTS_EXCEEDED';
          if (targetOrder) targetOrder.whatsapp_status = 'failed';
          await this.dbStore.saveWhatsAppMessage(msgRecord, 'failed');
          return { deduplicated: false, blocked_reason: claim.reason, message: structuredClone(msgRecord) };
        }
        return { deduplicated: true, blocked_reason: claim.reason, message: structuredClone(msgRecord) };
      }
      if (claim.message) {
        Object.assign(msgRecord, claim.message);
      }
    } else {
      if (msgRecord.attempt_count >= msgRecord.max_attempts) {
        msgRecord.status = 'failed';
        msgRecord.last_error = 'MAX_RETRY_ATTEMPTS_EXCEEDED';
        if (targetOrder) targetOrder.whatsapp_status = 'failed';
        await this.dbStore.saveWhatsAppMessage(msgRecord, 'failed');
        return { deduplicated: false, message: structuredClone(msgRecord) };
      }
      msgRecord.attempt_count += 1;
      msgRecord.status = 'sending';
    }

    try {
      let transportRes,policy;
      if (!this.whatsappLoopback && (!this.whatsappTransport || process.env.NODE_ENV==='production')) {
        try {
          policy=await decideWhatsApp(this.dbStore,{message:msgRecord,base:this.whatsappApiBaseUrl,
            token:resolvedWaToken,phoneNumberId:resolvedPhoneNumberId,timeout:this.whatsappTimeoutMs});
        } catch {policy={allowed:false,reason:'verification_unavailable'};}
        if (!policy.allowed) throw Object.assign(Error('WHATSAPP_POLICY_'+policy.reason.toUpperCase()),
          {isDefiniteReject:true});
      }
      if (this.whatsappTransport) {
        transportRes = await this.whatsappTransport({
          phoneNumberId: resolvedPhoneNumberId,
          to: recipient_phone,
          body: message_body,
          deduplicationKey,
          fencingToken: msgRecord.fencing_token
        });
      } else {
        transportRes = await this._sendWhatsAppCloudApiHttp({
          phoneNumberId: resolvedPhoneNumberId,
          to: policy?.to || recipient_phone,
          template:policy?.template,
          body: message_body,
          deduplicationKey,
          token: resolvedWaToken
        });
      }

      const providerId = transportRes?.messages?.[0]?.id;
      if (typeof providerId !== 'string' || !providerId.trim()) {
        throw Object.assign(Error('WHATSAPP_INVALID_ACK'), {isUncertainDelivery:true});
      }
      msgRecord.wa_message_id = providerId;
      msgRecord.status = 'sent';
      msgRecord.last_error = null;
      msgRecord.next_retry_at = null;
      msgRecord.sent_at = new Date().toISOString();
      msgRecord.updated_at = msgRecord.sent_at;
      if (targetOrder) targetOrder.whatsapp_status = 'sent';
      await this.dbStore.saveWhatsAppMessage(msgRecord, 'sent');
    } catch (err) {
      msgRecord.status = 'failed';
      const sanitizedErr = this._sanitizeExternalError(err, [resolvedWaToken]);
      const isUncertain = Boolean(
        err?.isUncertainDelivery ||
        err?.name === 'AbortError' ||
        sanitizedErr === 'EXTERNAL_HTTP_TIMEOUT'
      );
      if (isUncertain) {
        msgRecord.last_error = `UNCERTAIN_DELIVERY_OUTCOME:${sanitizedErr}`;
        msgRecord.next_retry_at = null;
      } else if (err?.isDefiniteReject) {
        msgRecord.last_error = sanitizedErr;
        msgRecord.next_retry_at = null;
      } else {
        msgRecord.last_error = sanitizedErr;
        const backoffSeconds = Math.pow(2, msgRecord.attempt_count) * 15;
        msgRecord.next_retry_at = new Date(Date.now() + backoffSeconds * 1000).toISOString();
      }
      msgRecord.updated_at = new Date().toISOString();
      if (targetOrder) targetOrder.whatsapp_status = 'failed';
      await this.dbStore.saveWhatsAppMessage(msgRecord, 'failed');
    }

    return { deduplicated: false, message: structuredClone(msgRecord) };
  }

  /**
   * 8. ATUALIZAÇÃO PERSISTENTE DE STATUS DO PEDIDO NO PAINEL ADMIN
   */
  async updateOrderStatus(params) {
    return this._withTxMutex(() => this._updateOrderStatusSerialized(params));
  }

  async _updateOrderStatusSerialized({ orderId, newStatus, changedBy = 'admin_panel', notes = '', adminEstablishmentId = '*' }) {
    const validStatuses = [
      'received',
      'persisted',
      'awaiting_processing',
      'awaiting_confirmation',
      'pending',
      'confirmed',
      'preparing',
      'ready',
      'out_for_delivery',
      'completed',
      'cancelled'
    ];
    if (!validStatuses.includes(newStatus)) {
      throw new Error(`INVALID_ORDER_STATUS:${newStatus}`);
    }

    // Uma leitura do painel pode terminar depois de um commit ou vir de outra instância.
    const order = this.databaseDriver === 'postgres'
      ? await this.dbStore.getOrderByIdOrCode(orderId)
      : this.state.orders.find(o=>o.id===orderId) || await this.dbStore.getOrderByIdOrCode(orderId);
    if (!order) throw new Error('ORDER_NOT_FOUND');
    if (adminEstablishmentId && adminEstablishmentId !== '*' && order.establishment_id !== adminEstablishmentId) {
      this.metrics.unauthorized_mutation_blocks += 1;
      throw new Error('CROSS_ESTABLISHMENT_ADMIN_FORBIDDEN');
    }

    const prevStatus = order.status;
    const allowedTransitions = {
      received: ['confirmed', 'cancelled'],
      persisted: ['confirmed', 'cancelled'],
      awaiting_processing: ['confirmed', 'cancelled'],
      awaiting_confirmation: ['confirmed', 'cancelled'],
      pending: ['confirmed', 'cancelled'],
      confirmed: ['preparing', 'cancelled'],
      preparing: [order.fulfillment_type === 'delivery' ? 'out_for_delivery' : 'ready', 'cancelled'],
      out_for_delivery: ['completed'],
      ready: ['completed'],
      completed: [],
      cancelled: []
    };
    const allowedNext = allowedTransitions[prevStatus] || [];
    if (!allowedNext.includes(newStatus)) {
      throw new Error(`INVALID_STATUS_TRANSITION:${prevStatus}->${newStatus}`);
    }
    const nowIso = new Date().toISOString();

    const dbUpdated = await this.dbStore.updateOrderStatus({
      order_id: orderId,
      previous_status: prevStatus,
      new_status: newStatus,
      changed_by: changedBy,
      notes: notes || `Status atualizado para ${newStatus}`,
      now_iso: nowIso
    });

    const idx = this.state.orders.findIndex((o) => o.id === orderId);
    if (idx >= 0) this.state.orders[idx] = dbUpdated.order;
    else this.state.orders.unshift(dbUpdated.order);

    const updatedOrder = dbUpdated.order;

    const stageMapping = {
      confirmed: 'customer_order_confirmed',
      preparing: 'customer_order_preparing',
      out_for_delivery: updatedOrder.fulfillment_type === 'delivery' ? 'customer_order_out_for_delivery' : null,
      ready: updatedOrder.fulfillment_type === 'pickup' ? 'customer_order_ready_for_pickup' : null,
      completed: 'customer_order_completed'
    };

    const targetStage = stageMapping[newStatus] || null;
    let waResult = null;

    if (targetStage && updatedOrder.customer.whatsapp_opt_in) {
      waResult = await this.dispatchWhatsAppMessage({
        order: updatedOrder,
        direction: 'to_customer',
        stage: targetStage,
        recipient_phone: updatedOrder.customer.phone,
        message_body: this.formatCustomerStageMessage(updatedOrder, targetStage)
      }).catch(()=>({status:'failed'}));
    }

    return {
      order: this._sanitizeOrderForResponse(updatedOrder),
      whatsapp_notification: waResult
    };
  }

  /**
   * 9. CONFIRMAÇÃO MANUAL PERSISTENTE DO PAGAMENTO NO PAINEL
   */
  async confirmOrderPayment(params) {
    return this._withTxMutex(() => this._confirmOrderPaymentSerialized(params));
  }

  async _confirmOrderPaymentSerialized({ orderId, adminUser = 'admin_owner', adminEstablishmentId = '*' }) {
    // Uma leitura do painel pode terminar depois de um commit ou vir de outra instância.
    const order = this.databaseDriver === 'postgres'
      ? await this.dbStore.getOrderByIdOrCode(orderId)
      : this.state.orders.find(o=>o.id===orderId) || await this.dbStore.getOrderByIdOrCode(orderId);
    if (!order) throw new Error('ORDER_NOT_FOUND');
    if (adminEstablishmentId && adminEstablishmentId !== '*' && order.establishment_id !== adminEstablishmentId) {
      this.metrics.unauthorized_mutation_blocks += 1;
      throw new Error('CROSS_ESTABLISHMENT_ADMIN_FORBIDDEN');
    }
    if (order.status === 'cancelled') {
      throw new Error('CANNOT_CONFIRM_PAYMENT_FOR_CANCELLED_ORDER');
    }
    if (order.payment_status === 'confirmed') {
      return this._sanitizeOrderForResponse(order);
    }
    const nowIso = new Date().toISOString();

    const res = await this.dbStore.confirmOrderPayment({
      order_id: orderId,
      current_status: order.status,
      confirmed_by: adminUser,
      notes: `Pagamento (${order.payment_method.toUpperCase()}) confirmado manualmente no painel`,
      now_iso: nowIso
    });

    const idx = this.state.orders.findIndex((o) => o.id === orderId);
    if (idx >= 0) this.state.orders[idx] = res.order;
    else this.state.orders.unshift(res.order);

    return this._sanitizeOrderForResponse(res.order);
  }

  /**
   * 10. WEBHOOK DE CONFIRMAÇÃO DE ENTREGA / LEITURA DO WHATSAPP CLOUD API
   */
  async retryOrderMessage(messageId, establishmentId) {
    return this._withTxMutex(async () => {
      await this._syncFromDatabase();
      const msg = this.state.whatsapp_messages.find(m=>m.id===messageId);
      const order = msg && this.state.orders.find(o=>o.id===msg.order_id);
      if (!order || (establishmentId !== '*' && order.establishment_id !== establishmentId) ||
          order.establishment_id !== this.state.establishment.id) throw Error('FORBIDDEN_ORDER_ACCESS');
      if (!['failed','not_configured','queued'].includes(msg.status) ||
          (order.status==='cancelled' && !msg.stage.includes('cancel')) ||
          (msg.direction==='to_customer' && !order.customer.whatsapp_opt_in) ||
          msg.attempt_count>=msg.max_attempts || /UNCERTAIN_DELIVERY_OUTCOME/.test(msg.last_error || '') ||
          (msg.next_retry_at && new Date(msg.next_retry_at)>new Date()) ||
          !this.state.settings.whatsapp_cloud_enabled ||
          !(this.state.settings.whatsapp_phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID) ||
          !(this.whatsappTransport || this.whatsappAccessToken || process.env.WHATSAPP_ACCESS_TOKEN)) {
        throw Error('INVALID_MESSAGE_RETRY');
      }
      // Somente conteúdo e destinatário da fila gravada. Nunca forçar reenvio incerto.
      const sent = await this.dispatchWhatsAppMessage({order, direction:msg.direction, stage:msg.stage,
        recipient_phone:msg.recipient_phone, message_body:msg.message_body});
      return {status:sent.message.status, deduplicated:sent.deduplicated, messageId};
    });
  }

  async processWhatsAppStatusWebhook({ wa_message_id, status, timestamp }) {
    if (this.databaseDriver==='postgres') return this.dbStore.applyWhatsAppStatus(wa_message_id,status);
    const msg = this.state.whatsapp_messages.find((m) => m.wa_message_id === wa_message_id);
    if (!msg) return { updated: false };

    const rank = { queued: 1, sending: 2, sent: 3, delivered: 4, read: 5, failed: 0 };
    if ((rank[status] || 0) >= (rank[msg.status] || 0)) {
      msg.status = status;
      if (status === 'delivered' || status === 'read') {
        msg.delivered_at = timestamp || new Date().toISOString();
      }
      msg.updated_at = new Date().toISOString();
      await this.dbStore.saveWhatsAppMessage(msg, status);
    }
    return { updated: true, message: structuredClone(msg) };
  }

  /**
   * 11. MOTOR DE RASTREAMENTO GA4, GTM, GOOGLE ADS & META PIXEL/CAPI COM DEDUPLICAÇÃO PERSISTENTE
   */
  async recordTrackingEvent({
    event_id,
    order_id = null,
    event_name,
    ga4_event_name,
    meta_event_name,
    value_cents = 0,
    consent_granted = false,
    payload = {}
  }) {
    const dedupId = event_id || `evt_${event_name}_${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const existing = this.state.tracking_events.find((e) => e.event_id === dedupId);
    if (existing) {
      return { deduplicated: true, event: structuredClone(existing) };
    }

    const requireConsent = this.state.settings.require_lgpd_consent;
    const canFireMarketingTags = !requireConsent || Boolean(consent_granted);

    const initialCapiStatus = (canFireMarketingTags && this.state.settings.meta_capi_enabled)
      ? 'pending'
      : 'skipped_no_consent';

    const record = {
      id: `trk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      event_id: dedupId,
      order_id,
      event_name,
      ga4_event_name,
      meta_event_name,
      currency: 'BRL',
      value_cents,
      consent_granted: Boolean(consent_granted),
      browser_dispatched: canFireMarketingTags,
      server_capi_dispatched: false,
      server_capi_status: initialCapiStatus,
      payload,
      gtm_datalayer_entry: {
        event: ga4_event_name,
        event_id: dedupId,
        ecommerce: payload
      },
      created_at: new Date().toISOString()
    };

    // Claim persistente por event_id ANTES do envio externo (deduplicação real entre instâncias e pós-restart)
    const dbSave = await this.dbStore.saveTrackingEvent(record);
    if (dbSave.deduplicated) {
      return { deduplicated: true, event: structuredClone(record) };
    }

    let capiStatus = initialCapiStatus;
    let capiDispatched = false;

    if (canFireMarketingTags && this.state.settings.meta_capi_enabled) {
      const resolvedCapiToken = String(this.metaCapiAccessToken || process.env.META_CAPI_ACCESS_TOKEN || '').trim();
      const resolvedPixelId = String(this.state.settings.meta_pixel_id || process.env.META_PIXEL_ID || '').trim();
      if (this.capiTransport) {
        try {
          await this.capiTransport({
            pixelId: resolvedPixelId,
            event_name: meta_event_name,
            event_id: dedupId,
            value: Number((value_cents / 100).toFixed(2)),
            currency: 'BRL',
            payload
          });
          capiDispatched = true;
          capiStatus = 'sent_with_event_id_dedup';
        } catch (err) {
          capiStatus = `failed:${this._sanitizeExternalError(err, [resolvedCapiToken])}`;
        }
      } else if (resolvedCapiToken && resolvedPixelId) {
        if (typeof this.dbStore.updateTrackingEventCapiStatus === 'function') {
          await this.dbStore.updateTrackingEventCapiStatus(dedupId, false, 'sending');
        }
        try {
          await this._sendMetaCapiHttp({
            pixelId: resolvedPixelId,
            event_name: meta_event_name,
            event_id: dedupId,
            value: Number((value_cents / 100).toFixed(2)),
            currency: 'BRL',
            payload,
            token: resolvedCapiToken
          });
          capiDispatched = true;
          capiStatus = 'sent_with_event_id_dedup';
        } catch (err) {
          const san = this._sanitizeExternalError(err, [resolvedCapiToken]);
          capiStatus = err?.isUncertainOutcome ? `uncertain:${san}` : `failed:${san}`;
        }
      } else {
        capiStatus = 'ready_awaiting_meta_capi_token';
      }
      record.server_capi_dispatched = capiDispatched;
      record.server_capi_status = capiStatus;
      if (typeof this.dbStore.updateTrackingEventCapiStatus === 'function') {
        await this.dbStore.updateTrackingEventCapiStatus(dedupId, capiDispatched, capiStatus);
      }
    }

    this.state.tracking_events.unshift(record);
    return { deduplicated: false, event: structuredClone(record) };
  }


  /**
   * 11B. RECONCILIAÇÃO AUDITADA DE MENSAGENS WHATSAPP, RECUPERAÇÃO DE OUTBOX CAPI E OBSERVABILIDADE (Missão 16.8)
   */
  listPendingOrUncertainWhatsAppMessages() {
    return this.state.whatsapp_messages
      .filter((m) =>
        m.status === 'sending' ||
        m.status === 'queued' ||
        (m.status === 'failed' && String(m.last_error || '').startsWith('UNCERTAIN_DELIVERY_OUTCOME:'))
      )
      .map((m) => structuredClone(m));
  }

  _sanitizeAuditFreeText(rawText, secrets = []) {
    let text = String(rawText || '').trim();
    for (const sec of secrets) {
      const s = String(sec || '').trim();
      if (s.length >= 6) {
        text = text.split(s).join('[REDACTED_SECRET]');
      }
    }
    // Redige tokens Bearer/EAAG e sequências numéricas longas (telefones completos)
    text = text.replace(/Bearer\s+[A-Za-z0-9._\-]{8,}/gi, 'Bearer [REDACTED_TOKEN]');
    text = text.replace(/\bEAA[A-Za-z0-9_\-]{8,}\b/g, '[REDACTED_TOKEN]');
    text = text.replace(/(?:\+?\d[\d\s().\-]{7,}\d)/g, '[REDACTED_PHONE]');
    return text.slice(0, 240);
  }

  getWhatsAppReconciliationAuditTrail({ messageId = null } = {}) {
    const entries = [];
    for (const log of this.state.audit_logs || []) {
      if (log.operation !== 'whatsapp_reconcile_authorization' && log.operation !== 'whatsapp_reconcile') continue;
      let parsed = null;
      try {
        parsed = JSON.parse(String(log.outcome || ''));
      } catch {
        parsed = null;
      }
      if (!parsed || typeof parsed !== 'object') continue;
      if (messageId && parsed.message_id !== messageId) continue;
      entries.push({
        operation: log.operation,
        phase: parsed.phase || (log.operation === 'whatsapp_reconcile_authorization' ? 'authorized' : 'completed'),
        message_id: parsed.message_id || null,
        deduplication_key_hash: parsed.deduplication_key_hash || log.idempotency_key_hash || null,
        action: parsed.action || null,
        reason: parsed.reason || null,
        authorized_by: parsed.authorized_by || null,
        previous_status: parsed.previous_status ?? null,
        new_status: parsed.new_status ?? null,
        attempt_count: parsed.attempt_count ?? 0,
        timestamp: parsed.timestamp || log.created_at || null,
        correlation_id: parsed.correlation_id || log.correlation_id || null,
        error_code: log.error_code || parsed.error_code || null
      });
    }
    return entries;
  }

  async reconcileWhatsAppMessage({ messageId = null, deduplicationKey = null, action, authorizedBy, reason, waMessageId = null }) {
    const auth = String(authorizedBy || '').trim();
    const justRaw = String(reason || '').trim();
    if (auth.length < 2) throw new Error('RECONCILIATION_AUTHORIZER_REQUIRED');
    if (justRaw.length < 5) throw new Error('RECONCILIATION_REASON_REQUIRED');
    if (!['mark_confirmed_sent', 'mark_permanently_failed', 'authorize_resend'].includes(action)) {
      throw new Error(`INVALID_RECONCILIATION_ACTION:${action}`);
    }

    // D16.9.1-02: Fail-closed obrigatório — aborta se o store não possuir recordAuditLog
    if (!this.dbStore || typeof this.dbStore.recordAuditLog !== 'function') {
      throw new Error('WHATSAPP_RECONCILE_AUDIT_STORE_UNAVAILABLE');
    }

    const msg = this.state.whatsapp_messages.find((m) =>
      (messageId && m.id === messageId) || (deduplicationKey && m.deduplication_key === deduplicationKey)
    );
    if (!msg) throw new Error('WHATSAPP_MESSAGE_NOT_FOUND');

    const resolvedWaToken = String(this.whatsappAccessToken || process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
    const sanitizedReason = this._sanitizeAuditFreeText(justRaw, [resolvedWaToken, msg.recipient_phone]);
    const previousStatus = msg.status;
    const dedupKeyHash = sha256Hex(msg.deduplication_key);
    const correlationId = `reconcile-${msg.id}-${crypto.randomUUID().slice(0, 8)}`;
    const authTimestamp = new Date().toISOString();
    const initialAttemptCount = Number(msg.attempt_count || 0);

    // Fase 1 (Autorização): grava trilha estruturada OBRIGATÓRIA antes de qualquer mutação ou HTTP
    const authPayload = {
      phase: 'authorized',
      message_id: msg.id,
      deduplication_key_hash: dedupKeyHash,
      action,
      reason: sanitizedReason,
      authorized_by: auth,
      previous_status: previousStatus,
      new_status: null,
      attempt_count: initialAttemptCount,
      timestamp: authTimestamp,
      correlation_id: correlationId
    };
    const authLogRecord = {
      establishment_id: this.state.establishment.id,
      correlation_id: correlationId,
      request_id: `req-reconcile-auth-${Date.now()}`,
      order_id: msg.order_id,
      public_code: msg.public_code,
      idempotency_key_hash: dedupKeyHash,
      operation: 'whatsapp_reconcile_authorization',
      outcome: JSON.stringify(authPayload),
      error_code: null,
      http_status: 202,
      latency_ms: 0,
      created_at: authTimestamp
    };
    await this.dbStore.recordAuditLog(authLogRecord);
    this.state.audit_logs = [authLogRecord, ...(this.state.audit_logs || [])];

    const prevSnapshot = structuredClone(msg);
    let newStatus = previousStatus;
    let resendResult = null;
    const t0 = performance.now();

    try {
      if (action === 'mark_confirmed_sent') {
        msg.status = 'sent';
        msg.wa_message_id = waMessageId || msg.wa_message_id || `wamid.reconciled.${crypto.randomUUID()}`;
        msg.last_error = null;
        msg.next_retry_at = null;
        msg.sent_at = msg.sent_at || authTimestamp;
        msg.updated_at = authTimestamp;
        newStatus = 'sent';
        await this.dbStore.saveWhatsAppMessage(msg, 'sent');
      } else if (action === 'mark_permanently_failed') {
        msg.status = 'failed';
        msg.last_error = `RECONCILED_PERMANENT_FAIL:${sanitizedReason.slice(0, 140)}`;
        msg.next_retry_at = null;
        msg.updated_at = authTimestamp;
        newStatus = 'failed';
        await this.dbStore.saveWhatsAppMessage(msg, 'failed');
      } else if (action === 'authorize_resend') {
        const order = this.state.orders.find((o) => o.id === msg.order_id) || { id: msg.order_id, public_code: msg.public_code };
        resendResult = await this.dispatchWhatsAppMessage({
          order,
          direction: msg.direction,
          stage: msg.stage,
          recipient_phone: msg.recipient_phone,
          message_body: msg.message_body,
          forceRetry: true,
          allowUncertainResend: true
        });
        newStatus = resendResult.message.status;
      }
    } catch (execErr) {
      // Restaura snapshot em memória se a mutação local falhou antes da persistência
      if (action !== 'authorize_resend') {
        Object.assign(msg, prevSnapshot);
      }
      const failTimestamp = new Date().toISOString();
      const sanitizedErr = this._sanitizeAuditFreeText(
        this._sanitizeExternalError(execErr, [resolvedWaToken, msg.recipient_phone]),
        [resolvedWaToken, msg.recipient_phone]
      );
      const failPayload = {
        phase: 'failed',
        message_id: msg.id,
        deduplication_key_hash: dedupKeyHash,
        action,
        reason: sanitizedReason,
        authorized_by: auth,
        previous_status: previousStatus,
        new_status: msg.status || null,
        attempt_count: Number(msg.attempt_count || initialAttemptCount),
        timestamp: failTimestamp,
        correlation_id: correlationId,
        error_code: sanitizedErr.slice(0, 120)
      };
      const failLogRecord = {
        establishment_id: this.state.establishment.id,
        correlation_id: correlationId,
        request_id: `req-reconcile-fail-${Date.now()}`,
        order_id: msg.order_id,
        public_code: msg.public_code,
        idempotency_key_hash: dedupKeyHash,
        operation: 'whatsapp_reconcile',
        outcome: JSON.stringify(failPayload),
        error_code: sanitizedErr.slice(0, 120),
        http_status: 500,
        latency_ms: Math.round(performance.now() - t0),
        created_at: failTimestamp
      };
      try {
        await this.dbStore.recordAuditLog(failLogRecord);
        this.state.audit_logs = [failLogRecord, ...(this.state.audit_logs || [])];
      } catch {
        // Autorização já foi persistida antes da tentativa
      }
      throw execErr;
    }

    // Fase 2 (Conclusão efetiva): grava desfecho estruturado com mesmo correlation_id
    const completedAt = new Date().toISOString();
    const finalAttemptCount = Number(resendResult?.message?.attempt_count ?? msg.attempt_count ?? 0);
    const completionPhase = (action === 'authorize_resend' && newStatus === 'failed') ? 'failed' : 'completed';
    const completionErrCode = (action === 'authorize_resend' && newStatus === 'failed')
      ? this._sanitizeAuditFreeText(resendResult?.message?.last_error || 'RESEND_FAILED', [resolvedWaToken, msg.recipient_phone]).slice(0, 120)
      : null;
    const completionPayload = {
      phase: completionPhase,
      message_id: msg.id,
      deduplication_key_hash: dedupKeyHash,
      action,
      reason: sanitizedReason,
      authorized_by: auth,
      previous_status: previousStatus,
      new_status: newStatus,
      attempt_count: finalAttemptCount,
      timestamp: completedAt,
      correlation_id: correlationId,
      error_code: completionErrCode
    };
    const completionLogRecord = {
      establishment_id: this.state.establishment.id,
      correlation_id: correlationId,
      request_id: `req-reconcile-done-${Date.now()}`,
      order_id: msg.order_id,
      public_code: msg.public_code,
      idempotency_key_hash: dedupKeyHash,
      operation: 'whatsapp_reconcile',
      outcome: JSON.stringify(completionPayload),
      error_code: completionErrCode,
      http_status: completionPhase === 'failed' ? 502 : 200,
      latency_ms: Math.round(performance.now() - t0),
      created_at: completedAt
    };
    await this.dbStore.recordAuditLog(completionLogRecord);
    this.state.audit_logs = [completionLogRecord, ...(this.state.audit_logs || [])];

    const auditEntry = {
      message_id: msg.id,
      deduplication_key_hash: dedupKeyHash,
      attempt_count: finalAttemptCount,
      reconciled_at: completedAt,
      timestamp: completedAt,
      correlation_id: correlationId,
      phase: completionPhase,
      previous_status: previousStatus,
      new_status: newStatus,
      action,
      reason: sanitizedReason,
      authorized_by: auth
    };
    this.reconciliationHistory.unshift(auditEntry);
    return { ok: true, audit: structuredClone(auditEntry), message: structuredClone(resendResult?.message || msg) };
  }

  async recoverPendingCapiEvents({ allowUncertainResend = false } = {}) {
    // D16.9.1-03: Claim atômico obrigatório — aborta com erro explícito se indisponível (sem fallback incondicional)
    if (!this.dbStore || typeof this.dbStore.claimCapiEventForRecovery !== 'function') {
      throw new Error('CAPI_RECOVERY_ATOMIC_CLAIM_REQUIRED');
    }

    const recovered = [];
    const skippedUncertain = [];
    const resolvedCapiToken = String(this.metaCapiAccessToken || process.env.META_CAPI_ACCESS_TOKEN || '').trim();
    const resolvedPixelId = String(this.state.settings.meta_pixel_id || process.env.META_PIXEL_ID || '').trim();

    for (const ev of this.state.tracking_events) {
      if (!ev.consent_granted || !this.state.settings.meta_capi_enabled) continue;
      if (ev.server_capi_dispatched) continue;
      const st = String(ev.server_capi_status || '');
      if (st === 'sending' || st.startsWith('uncertain:')) {
        if (!allowUncertainResend) {
          skippedUncertain.push({ event_id: ev.event_id, status: st });
          continue;
        }
      }
      const isRecoverable = st === 'pending' || st === 'pending_dispatch' || st.startsWith('failed:META_CAPI_HTTP_TRANSIENT_429') || (allowUncertainResend && (st === 'sending' || st.startsWith('uncertain:')));
      if (!isRecoverable) continue;
      if (!this.capiTransport && (!resolvedCapiToken || !resolvedPixelId)) continue;

      const claim = await this.dbStore.claimCapiEventForRecovery(ev.event_id, { allowUncertainResend });
      if (!claim || !claim.claimed) {
        continue;
      }
      ev.server_capi_status = 'sending';
      try {
        if (this.capiTransport) {
          await this.capiTransport({
            pixelId: resolvedPixelId,
            event_name: ev.meta_event_name,
            event_id: ev.event_id,
            value: Number(((ev.value_cents || 0) / 100).toFixed(2)),
            currency: 'BRL',
            payload: ev.payload || {}
          });
        } else {
          await this._sendMetaCapiHttp({
            pixelId: resolvedPixelId,
            event_name: ev.meta_event_name,
            event_id: ev.event_id,
            value: Number(((ev.value_cents || 0) / 100).toFixed(2)),
            currency: 'BRL',
            payload: ev.payload || {},
            token: resolvedCapiToken
          });
        }
        ev.server_capi_dispatched = true;
        ev.server_capi_status = 'sent_with_event_id_dedup';
        if (typeof this.dbStore.updateTrackingEventCapiStatus === 'function') {
          await this.dbStore.updateTrackingEventCapiStatus(ev.event_id, true, ev.server_capi_status);
        }
        recovered.push({ event_id: ev.event_id, status: 'dispatched' });
      } catch (err) {
        const san = this._sanitizeExternalError(err, [resolvedCapiToken]);
        ev.server_capi_dispatched = false;
        ev.server_capi_status = err?.isUncertainOutcome ? `uncertain:${san}` : `failed:${san}`;
        if (typeof this.dbStore.updateTrackingEventCapiStatus === 'function') {
          await this.dbStore.updateTrackingEventCapiStatus(ev.event_id, false, ev.server_capi_status);
        }
        recovered.push({ event_id: ev.event_id, status: ev.server_capi_status });
      }
    }
    return { recovered, skipped_uncertain: skippedUncertain };
  }

  getOperationalObservability() {
    const wa = { sent: 0, pending: 0, sending: 0, failed: 0, uncertain: 0, not_configured: 0 };
    for (const m of this.state.whatsapp_messages) {
      if (['sent', 'delivered', 'read'].includes(m.status)) wa.sent += 1;
      else if (m.status === 'queued') wa.pending += 1;
      else if (m.status === 'sending') wa.sending += 1;
      else if (m.status === 'not_configured') wa.not_configured += 1;
      else if (m.status === 'failed' && String(m.last_error || '').startsWith('UNCERTAIN_DELIVERY_OUTCOME:')) wa.uncertain += 1;
      else wa.failed += 1;
    }

    const capi = { dispatched: 0, pending: 0, sending: 0, failed: 0, uncertain: 0, skipped_no_consent: 0, awaiting_token: 0 };
    for (const ev of this.state.tracking_events) {
      const st = String(ev.server_capi_status || '');
      if (ev.server_capi_dispatched) capi.dispatched += 1;
      else if (st === 'pending' || st === 'pending_dispatch') capi.pending += 1;
      else if (st === 'sending') capi.sending += 1;
      else if (st.startsWith('uncertain:')) capi.uncertain += 1;
      else if (st === 'skipped_no_consent') capi.skipped_no_consent += 1;
      else if (st === 'ready_awaiting_meta_capi_token') capi.awaiting_token += 1;
      else capi.failed += 1;
    }

    const alerts = [];
    if (wa.uncertain > 0 || wa.sending > 0) {
      alerts.push({
        level: 'warning',
        code: 'WHATSAPP_UNCERTAIN_MESSAGES_PENDING',
        count: wa.uncertain + wa.sending,
        message: 'Existem mensagens WhatsApp com resultado incerto ou presas em sending aguardando reconciliação.'
      });
    }
    if (capi.pending > 0) {
      alerts.push({
        level: 'warning',
        code: 'CAPI_EVENTS_PENDING_RECOVERY',
        count: capi.pending,
        message: 'Existem eventos Meta CAPI pendentes de envio aguardando recuperação de fila.'
      });
    }
    if (capi.uncertain > 0 || capi.sending > 0) {
      alerts.push({
        level: 'warning',
        code: 'CAPI_EVENTS_UNCERTAIN',
        count: capi.uncertain + capi.sending,
        message: 'Existem eventos Meta CAPI com resultado incerto aguardando verificação no Events Manager.'
      });
    }

    return {
      timestamp: new Date().toISOString(),
      establishment_id: this.state.establishment.id,
      database_driver: this.databaseDriver,
      orders_total: this.state.orders.length,
      metrics: structuredClone(this.metrics),
      queues: { whatsapp: wa, meta_capi: capi },
      reconciliations_total: Math.max(this.reconciliationHistory.length, (this.state.audit_logs || []).filter((a) => a.operation === 'whatsapp_reconcile').length),
      alerts
    };
  }

  /**
   * 12. ADMINISTRAÇÃO PERSISTENTE DO CATÁLOGO E CONFIGURAÇÕES DE UMA ÚNICA PIZZARIA (Missão 06)
   */
  async saveCategory(payload) {
    const estId = this.state.establishment.id;
    const name = String(payload?.name || '').trim();
    if (name.length < 2) throw new Error('INVALID_CATEGORY_NAME');
    const slug = String(payload?.slug || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')).trim();
    const id = String(payload?.id || `cat-${slug}-${Date.now()}`).trim();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error('INVALID_ITEM_PAYLOAD');
    const existing = this.state.categories.find((c) => c.id === id);
    const record = {
      id,
      establishment_id: estId,
      slug,
      name,
      description: String(payload?.description ?? existing?.description ?? '').trim(),
      category_type: payload?.category_type || existing?.category_type || 'standard',
      sort_order: Number.isFinite(Number(payload?.sort_order)) ? Number(payload.sort_order) : (existing?.sort_order ?? this.state.categories.length + 1),
      is_active: payload?.is_active !== undefined ? Boolean(payload.is_active) : (existing?.is_active ?? true)
    };
    await this.dbStore.upsertCategory(record);
    const idx = this.state.categories.findIndex((c) => c.id === id);
    if (idx >= 0) this.state.categories[idx] = record;
    else this.state.categories.push(record);
    this.state.categories.sort((a, b) => a.sort_order - b.sort_order);
    return structuredClone(record);
  }

  async reorderCategories(orderedIds) {
    await this.refreshCatalog();
    if (!Array.isArray(orderedIds) || orderedIds.length === 0 || new Set(orderedIds).size !== orderedIds.length ||
        orderedIds.some(id=>!this.state.categories.some(c=>c.id===id))) {
      throw new Error('INVALID_CATEGORY_ORDER');
    }
    await this.dbStore.reorderCategories(orderedIds);
    orderedIds.forEach((cid, i) => {
      const cat = this.state.categories.find((c) => c.id === cid);
      if (cat) cat.sort_order = i + 1;
    });
    this.state.categories.sort((a, b) => a.sort_order - b.sort_order);
    return structuredClone(this.state.categories);
  }

  async deleteCategory(categoryId) {
    if (!categoryId) throw new Error('CATEGORY_NOT_FOUND');
    const res = await this.dbStore.deleteCategorySafe(categoryId);
    if (res.mode === 'deactivated') {
      const cat = this.state.categories.find((c) => c.id === categoryId);
      if (cat) cat.is_active = false;
    } else {
      this.state.categories = this.state.categories.filter((c) => c.id !== categoryId);
      this.getTenant().categories = this.state.categories;
    }
    return res;
  }

  async saveProduct(payload) {
    await this.refreshCatalog();
    const estId = this.state.establishment.id;
    const name = String(payload?.name || '').trim();
    if (name.length < 2) throw new Error('INVALID_PRODUCT_NAME');
    const categoryId = String(payload?.category_id || '').trim();
    const catExists = this.state.categories.some((c) => c.id === categoryId);
    if (!catExists) throw new Error('CATEGORY_NOT_FOUND');

    const basePriceCents = Number(payload?.base_price_cents);
    if (!Number.isInteger(basePriceCents) || basePriceCents < 0 || basePriceCents > 1000000) {
      throw new Error('INVALID_PRODUCT_PRICE');
    }
    let promoPriceCents = payload?.promotional_price_cents !== undefined && payload?.promotional_price_cents !== null && payload?.promotional_price_cents !== ''
      ? Number(payload.promotional_price_cents)
      : null;
    if (promoPriceCents !== null && (!Number.isInteger(promoPriceCents) || promoPriceCents < 0 || promoPriceCents > 1000000)) {
      throw new Error('INVALID_PRODUCT_PRICE');
    }

    const id = String(payload?.id || `prod-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`).trim();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error('INVALID_ITEM_PAYLOAD');
    const existing = this.state.products.find((p) => p.id === id);
    const record = {
      id,
      establishment_id: estId,
      category_id: categoryId,
      name,
      description: String(payload?.description ?? existing?.description ?? '').trim(),
      image_url: payload?.image_url !== undefined ? payload.image_url : (existing?.image_url || null),
      is_pizza: payload?.is_pizza !== undefined ? Boolean(payload.is_pizza) : Boolean(existing?.is_pizza),
      allow_half_and_half: payload?.allow_half_and_half !== undefined ? Boolean(payload.allow_half_and_half) : Boolean(existing?.allow_half_and_half),
      default_flavor_id: payload?.default_flavor_id !== undefined ? payload.default_flavor_id : (existing?.default_flavor_id || null),
      fixed_size_code: payload?.fixed_size_code !== undefined ? payload.fixed_size_code : (existing?.fixed_size_code || null),
      base_price_cents: basePriceCents,
      promotional_price_cents: promoPriceCents,
      promo_badge_text: payload?.promo_badge_text !== undefined ? payload.promo_badge_text : (existing?.promo_badge_text || null),
      portion_label: payload?.portion_label !== undefined ? payload.portion_label : (existing?.portion_label || null),
      is_featured: payload?.is_featured !== undefined ? Boolean(payload.is_featured) : Boolean(existing?.is_featured),
      is_available: payload?.is_available !== undefined ? Boolean(payload.is_available) : (existing?.is_available ?? true),
      is_deleted: false,
      sort_order: Number.isFinite(Number(payload?.sort_order)) ? Number(payload.sort_order) : (existing?.sort_order ?? this.state.products.length + 1)
    };
    if (record.image_url && (typeof record.image_url!=='string' || /["'<>]/.test(record.image_url) ||
        !/^(?:https?:\/\/|\/(?!\/)|data:image\/(?:jpeg|png|webp);base64,|[\w.-]+\/)/i.test(record.image_url))) throw Error('INVALID_ITEM_PAYLOAD');
    if (record.is_pizza && !record.default_flavor_id) record.default_flavor_id=defaultFlavors[id] || 'own-'+id;
    if (record.is_pizza && record.category_id!=='cat-combos' && this.state.products.some(p=>
      p.is_pizza && !p.is_deleted && p.id!==id && p.category_id!=='cat-combos' &&
      (p.fixed_size_code||'grande')===(record.fixed_size_code||'grande') &&
      p.default_flavor_id===record.default_flavor_id)) throw Error('INVALID_FLAVOR_SELECTION');
    if (record.default_flavor_id && record.default_flavor_id!=='own-'+id && !this.state.pizza_flavors.some(f=>f.id===record.default_flavor_id)) throw Error('INVALID_FLAVOR_SELECTION');
    await this.dbStore.upsertProduct(record);
    const idx = this.state.products.findIndex((p) => p.id === id);
    if (idx >= 0) this.state.products[idx] = record;
    else this.state.products.push(record);
    linkMenu(this.state);
    return structuredClone(record);
  }

  async deleteProduct(productId) {
    if (!productId) throw new Error('PRODUCT_NOT_FOUND');
    const res = await this.dbStore.deleteProductSafe(productId);
    if (res.mode === 'soft_deleted_history_preserved') {
      const prod = this.state.products.find((p) => p.id === productId);
      if (prod) {
        prod.is_deleted = true;
        prod.is_available = false;
      }
    } else {
      this.state.products = this.state.products.filter((p) => p.id !== productId);
      this.getTenant().products = this.state.products;
    }
    return res;
  }

  async savePizzaSize(payload) {
    const estId = this.state.establishment.id;
    const code = String(payload?.code || '').trim().toLowerCase();
    const name = String(payload?.name || '').trim();
    const slices = Number(payload?.slices);
    const maxFlavors = Number(payload?.max_flavors || 2);
    if (!code || !name || !Number.isInteger(slices) || slices < 1 || !Number.isInteger(maxFlavors) || maxFlavors < 1 || maxFlavors > 4) {
      throw new Error('INVALID_PIZZA_SIZE_PAYLOAD');
    }
    const id = String(payload?.id || `size-${code}`).trim();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error('INVALID_ITEM_PAYLOAD');
    const record = {
      id,
      establishment_id: estId,
      code,
      name,
      slices,
      max_flavors: maxFlavors,
      sort_order: Number(payload?.sort_order || this.state.pizza_sizes.length + 1),
      is_active: payload?.is_active !== undefined ? Boolean(payload.is_active) : true
    };
    await this.dbStore.upsertPizzaSize(record);
    const idx = this.state.pizza_sizes.findIndex((s) => s.id === id);
    if (idx >= 0) this.state.pizza_sizes[idx] = record;
    else this.state.pizza_sizes.push(record);
    return structuredClone(record);
  }

  async savePizzaFlavor(payload) {
    await this.refreshCatalog();
    const estId = this.state.establishment.id;
    const name = String(payload?.name || '').trim();
    if (name.length < 2) throw new Error('INVALID_FLAVOR_NAME');
    const entries = payload?.prices_by_size_cents;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries) || !Object.keys(entries).length) {
      throw Error('INVALID_FLAVOR_PRICES');
    }
    const id = String(payload?.id || `flav-${Date.now()}`).trim();
    const previous = this.state.pizza_flavors.find(f=>f.id===id);
    const prices = { ...previous?.prices_by_size_cents };
    for (const [code,value] of Object.entries(entries)) {
      if (!this.state.pizza_sizes.some(s=>s.code===code) ||
          !Number.isSafeInteger(value) || value<0 || value>1000000) throw Error('INVALID_FLAVOR_PRICES');
      prices[code]=value;
    }
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error('INVALID_ITEM_PAYLOAD');
    const record = {
      id,
      establishment_id: estId,
      name,
      flavor_category: payload?.flavor_category || 'tradicional',
      description: String(payload?.description || '').trim(),
      image_url: payload?.image_url || null,
      prices_by_size_cents: prices,
      is_available: payload?.is_available !== undefined ? Boolean(payload.is_available) : true,
      sort_order: Number(payload?.sort_order || this.state.pizza_flavors.length + 1)
    };
    await this.dbStore.upsertPizzaFlavor(record);
    if (this.databaseDriver==='postgres') {
      await this.refreshCatalog();
      return structuredClone(this.state.pizza_flavors.find(f=>f.id===id) || record);
    }
    const idx = this.state.pizza_flavors.findIndex((f) => f.id === id);
    if (idx >= 0) this.state.pizza_flavors[idx] = record;
    else this.state.pizza_flavors.push(record);
    linkMenu(this.state);
    return structuredClone(record);
  }

  async saveProductAddon(payload) {
    const estId = this.state.establishment.id;
    const group = String(payload?.addon_group || '').trim();
    if (!['dough', 'crust', 'extra_ingredient', 'beverage_upsell'].includes(group)) {
      throw new Error('INVALID_ADDON_GROUP');
    }
    const name = String(payload?.name || '').trim();
    const priceCents = Number(payload?.price_cents);
    if (name.length < 2 || !Number.isInteger(priceCents) || priceCents < 0) {
      throw new Error('INVALID_ADDON_PAYLOAD');
    }
    const id = String(payload?.id || `addon-${group}-${Date.now()}`).trim();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error('INVALID_ITEM_PAYLOAD');
    const record = {
      id,
      establishment_id: estId,
      addon_group: group,
      name,
      description: String(payload?.description || '').trim(),
      price_cents: priceCents,
      is_required: Boolean(payload?.is_required),
      is_available: payload?.is_available !== undefined ? Boolean(payload.is_available) : true,
      sort_order: Number(payload?.sort_order || this.state.product_addons.length + 1)
    };
    await this.dbStore.upsertProductAddon(record);
    const idx = this.state.product_addons.findIndex((a) => a.id === id);
    if (idx >= 0) this.state.product_addons[idx] = record;
    else this.state.product_addons.push(record);
    return structuredClone(record);
  }

  async saveCoupon(payload) {
    return this._withTxMutex(() => this._saveCouponSerialized(payload));
  }

  async _saveCouponSerialized(payload) {
    const estId = this.state.establishment.id;
    const code = String(payload?.code || '').trim().toUpperCase();
    if (code.length < 3) throw new Error('INVALID_COUPON_CODE');
    const id = String(payload?.id || `cup-${code.toLowerCase()}`).trim();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error('INVALID_ITEM_PAYLOAD');
    const existing = this.state.coupons.find((c) => c.id === id);
    const explicitUsedCount = payload?.used_count !== undefined;
    const record = {
      id,
      establishment_id: estId,
      code,
      description: String(payload?.description ?? existing?.description ?? '').trim(),
      discount_type: payload?.discount_type || existing?.discount_type || 'percentage',
      discount_value: payload?.discount_value !== undefined ? Number(payload.discount_value) : Number(existing?.discount_value || 0),
      min_order_cents: payload?.min_order_cents !== undefined ? Number(payload.min_order_cents) : Number(existing?.min_order_cents || 0),
      max_discount_cents: payload?.max_discount_cents !== undefined ? payload.max_discount_cents : (existing?.max_discount_cents ?? null),
      usage_limit: payload?.usage_limit !== undefined ? payload.usage_limit : (existing?.usage_limit ?? null),
      used_count: explicitUsedCount ? Number(payload.used_count) : Number(existing?.used_count || 0),
      _explicit_used_count: explicitUsedCount,
      expires_at: payload?.expires_at !== undefined ? payload.expires_at : (existing?.expires_at || null),
      is_active: payload?.is_active !== undefined ? Boolean(payload.is_active) : (existing?.is_active ?? true)
    };
    if (!/^[A-Z0-9_-]{3,48}$/.test(code) || !['percentage','fixed_cents','free_delivery'].includes(record.discount_type) ||
        (record.discount_type==='percentage' && record.discount_value>100) ||
        [record.discount_value,record.min_order_cents,record.max_discount_cents,record.usage_limit,record.used_count].some(v=>v!==null && (!Number.isSafeInteger(v)||v<0)) ||
        (record.expires_at && !Number.isFinite(Date.parse(record.expires_at))) ||
        this.state.coupons.some(c=>c.code===code && c.id!==id)) throw Error('INVALID_COUPON_CODE');
    const dbRes = await this.dbStore.upsertCoupon(record);
    delete record._explicit_used_count;
    if (dbRes?.coupon?.used_count !== undefined) {
      record.used_count = Number(dbRes.coupon.used_count);
    }
    const idx = this.state.coupons.findIndex((c) => c.id === id);
    if (idx >= 0) this.state.coupons[idx] = record;
    else this.state.coupons.push(record);
    return structuredClone(record);
  }

  async updateStoreSettings(payload) {
    await this.refreshCatalog();
    const estUpdates = payload?.establishment || {};
    const setUpdates = payload?.settings || {};

    if (estUpdates.min_order_cents !== undefined && (!Number.isInteger(Number(estUpdates.min_order_cents)) || Number(estUpdates.min_order_cents) < 0)) {
      throw new Error('INVALID_MIN_ORDER_CENTS');
    }

    const updatedEst = {
      ...this.state.establishment,
      ...estUpdates,
      id: this.state.establishment.id
    };
    const updatedSet = {
      ...this.state.settings,
      ...setUpdates
    };

    if (Object.hasOwn(estUpdates,'is_open')) updatedEst.is_open_override=estUpdates.is_open;
    else if (['opening_hours','operating_days','special_hours'].some(k=>Object.hasOwn(estUpdates,k)) && !Object.hasOwn(estUpdates,'is_open_override')) updatedEst.is_open_override=null;
    delete updatedEst.is_open;
    if (Object.hasOwn(estUpdates,'opening_hours') && !Object.hasOwn(estUpdates,'operating_days')) {
      updatedEst.operating_days = daysFromLabel(updatedEst.opening_hours) ?? updatedEst.operating_days;
    }
    validateHours(updatedEst);
    if (Object.hasOwn(setUpdates, 'pix_key') && !Object.hasOwn(setUpdates, 'pix_enabled')) {
      updatedSet.pix_enabled = Boolean(updatedSet.pix_key);
    }
    if (updatedSet.pix_enabled) {
      const key=pixKey(updatedSet.pix_key,updatedSet.pix_key_type);
      generatePixPayload({pixKey:key,holderName:updatedSet.pix_holder_name,city:updatedEst.address_city,amountCents:1});
    }
    if (typeof updatedEst.name !== 'string' || updatedEst.name.trim().length<2 || updatedEst.name.length>140 ||
        ![updatedEst.min_order_cents,updatedEst.free_delivery_threshold_cents ?? 0].every(v=>Number.isSafeInteger(v) && v>=0 && v<=2147483647) ||
        !['average','highest_price'].includes(updatedSet.half_pizza_pricing_rule) ||
        !Array.isArray(updatedSet.delivery_zones) || updatedSet.delivery_zones.some(z=>typeof z?.neighborhood!=='string' || !z.neighborhood.trim() || !Number.isInteger(z.fee_cents) || z.fee_cents<0 || z.fee_cents>2147483647) ||
        [updatedSet.pix_enabled,updatedSet.cash_enabled,updatedSet.card_on_delivery_enabled,updatedEst.allow_pickup,updatedEst.allow_delivery].some(v=>typeof v!=='boolean')) throw Error('INVALID_STORE_SETTINGS');
    await this.dbStore.updateEstablishmentSettings(updatedEst, updatedSet, this.state.promotions);
    this.state.establishment = updatedEst;
    this.state.settings = updatedSet;
    linkMenu(this.state);

    const tenant = this.tenants.get(this.state.establishment.id);
    if (tenant) {
      tenant.establishment = updatedEst;
      tenant.settings = updatedSet;
    }

    return {
      establishment: structuredClone(updatedEst),
      settings: structuredClone(updatedSet)
    };
  }

}
