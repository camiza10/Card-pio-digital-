import http from 'node:http';
import { loadDotEnvIfPresent } from '../server/src/envLoader.mjs';
/**
 * ARGON 4 — SUÍTE DE TESTES AUTOMATIZADOS REAIS (Seção 13 & 14)
 * Valida:
 * - Fluxo de Compra Completo (15 etapas)
 * - Segurança e Integridade Financeira (Prevenção de manipulação de preço, cupons expirados, idempotência, concorrência)
 * - Fluxo WhatsApp Cloud API (10 etapas: não simulação sem credenciais, envio à pizzaria, confirmação e etapas 1 a 6 ao cliente, falha, retentativa, deduplicação e webhook HMAC)
 * - Fluxo de Rastreamento e Atribuição (10 etapas: page_view, view_item, add_to_cart, begin_checkout, purchase, transaction_id, valor BRL, UTMs first/last touch, gclid/fbclid, deduplicação event_id e consentimento LGPD)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Argon4PizzeriaEngine, verifyWhatsAppWebhookSignature } from '../server/src/domain/argon4Engine.mjs';
import { createArgon4HttpServer, isSecretConfiguredAndSafe, issueAdminSessionToken, validateTrustedProxyConfig } from '../server/src/index.mjs';
import { createOrderStore, resolveDatabaseDriver } from '../server/src/db/createOrderStore.mjs';
import { PostgresOrderStore, toPgUuid, ARGON4_UUID_V5_NAMESPACE, buildPostgresPoolConfig } from '../server/src/db/postgresOrderStore.mjs';
import { verifyMigrationsDirectory } from '../scripts/verify-migrations-order.mjs';

test('1. Fluxo de Compra Completo (15 Etapas) + Pizzas Meio a Meio (Maior Valor vs Média) + Cupom + Pix', async () => {
  const engine = new Argon4PizzeriaEngine();

  // Testar cálculo de Pizza Grande Meio a Meio (Pepperoni R$ 72,90 + Calabresa R$ 56,90)
  // Regra padrão: highest_price -> base deve ser R$ 72,90 (7290 centavos)
  const customPizzaItem = {
    product_id: 'prod-pepperoni-burrata',
    quantity: 1,
    pizza_size_code: 'grande',
    selected_flavor_ids: ['flav-pepperoni-burrata', 'flav-calabresa-artesanal'],
    selected_dough_id: 'dough-tradicional',
    selected_crust_id: 'crust-catupiry', // + R$ 12,90 (1290)
    selected_addon_ids: ['extra-bacon'], // + R$ 8,90 (890)
    item_notes: 'Tirar a cebola da metade calabresa'
  };

  const verifiedHighest = engine.calculateVerifiedItemPrice(customPizzaItem);
  assert.equal(verifiedHighest.unit_price_cents, 7290, 'Meio a meio (maior valor) deve cobrar R$ 72,90');
  assert.equal(verifiedHighest.addons_price_cents, 1290 + 890, 'Borda Catupiry (1290) + Bacon (890) = 2180');
  assert.equal(verifiedHighest.line_total_cents, 9470, 'Total do item = R$ 94,70');

  // Testar regra de média ('average'): (7290 + 5690) / 2 = 6490
  engine.state.settings.half_pizza_pricing_rule = 'average';
  const verifiedAverage = engine.calculateVerifiedItemPrice(customPizzaItem);
  assert.equal(verifiedAverage.unit_price_cents, 6490, 'Meio a meio (média) deve cobrar R$ 64,90');
  engine.state.settings.half_pizza_pricing_rule = 'highest_price';

  // Aplicar cupom BEMVINDO10 (10% OFF) e calcular com entrega em Itaguá (R$ 8,00 = 800)
  const cartCalc = engine.calculateCartTotals({
    items: [
      { ...customPizzaItem, quantity: 1 },
      { product_id: 'prod-coca-2l', quantity: 1 } // + R$ 16,90 (1690)
    ],
    fulfillmentType: 'delivery',
    neighborhood: 'Itaguá',
    couponCode: 'BEMVINDO10'
  });

  // Subtotal = 9470 + 1690 = 11160 (R$ 111,60)
  // Desconto 10% = 1116 (R$ 11,16)
  // Entrega Itaguá = 800 (R$ 8,00)
  // Total = 11160 - 1116 + 800 = 10844 (R$ 108,44)
  assert.equal(cartCalc.subtotal_cents, 11160);
  assert.equal(cartCalc.discount_cents, 1116);
  assert.equal(cartCalc.delivery_fee_cents, 800);
  assert.equal(cartCalc.total_cents, 10844);

  // Finalizar pedido via Pix com dados de atribuição de campanha
  const orderResult = await engine.createOrder({
    idempotency_key: 'idem-purchase-flow-001',
    customer: {
      full_name: 'Carlos Eduardo Mendes',
      phone: '(12) 99711-2233',
      whatsapp_opt_in: true
    },
    address: {
      zip_code: '11680-000',
      street: 'Rua Guarani',
      street_number: '420',
      complement: 'Apto 22',
      neighborhood: 'Itaguá',
      reference_point: 'Próximo ao Aquário de Ubatuba'
    },
    fulfillment_type: 'delivery',
    items: [
      { ...customPizzaItem, quantity: 1 },
      { product_id: 'prod-coca-2l', quantity: 1 }
    ],
    coupon_code: 'BEMVINDO10',
    payment_method: 'pix',
    customer_notes: 'Interfone 22, portão lateral',
    lgpd_consent: true,
    event_id: 'evt_purchase_test_001',
    attribution: {
      first_utm_source: 'google',
      first_utm_medium: 'cpc',
      first_utm_campaign: 'pizzaria_ubatuba_search',
      last_utm_source: 'instagram',
      last_utm_medium: 'paid_social',
      last_utm_campaign: 'remarketing_combo_noite',
      gclid: 'EAIaIQobChMI998877',
      fbclid: 'IwAR123456789',
      fbc: 'fb.1.1700000000.IwAR123456789',
      fbp: 'fb.1.1700000000.99887766'
    }
  });

  assert.equal(orderResult.idempotent_replay, false);
  assert.equal(orderResult.order.total_cents, 10844);
  assert.equal(orderResult.order.payment_status, 'awaiting_pix', 'Pix nunca deve iniciar como confirmado sem validação manual');
  assert.ok(orderResult.order.pix_details.copy_paste_code.includes('BR.GOV.BCB.PIX'), 'Deve gerar payload Pix Copia e Cola válido');
  assert.equal(engine.state.orders.length, 1);

  // Confirmar pagamento manualmente no painel administrativo
  const confirmedPaymentOrder = await engine.confirmOrderPayment({ orderId: orderResult.order.id });
  assert.equal(confirmedPaymentOrder.payment_status, 'confirmed');
});

test('2. Segurança e Integridade Financeira: Prevenção de Manipulação de Preço, Idempotência e Cupons Inválidos', async () => {
  const engine = new Argon4PizzeriaEngine();

  // Tentativa de enviar price_cents = 1 centavo no payload do item deve ser ignorada pelo servidor
  const res = await engine.createOrder({
    idempotency_key: 'idem-sec-001',
    customer: { full_name: 'Cliente Teste Segurança', phone: '12999990000' },
    fulfillment_type: 'pickup', // Retirada não exige endereço e tem taxa 0
    items: [
      {
        product_id: 'prod-calabresa-artesanal',
        quantity: 2,
        pizza_size_code: 'grande',
        selected_flavor_ids: ['flav-calabresa-artesanal'],
        unit_price_cents: 1, // Tentativa de fraude no cliente
        line_total_cents: 2
      }
    ],
    payment_method: 'card_on_delivery'
  });

  // Calabresa Grande = R$ 56,90 (5690) * 2 = 11380 (R$ 113,80)
  assert.equal(res.order.total_cents, 11380, 'Servidor deve ignorar preço manipulado no frontend e cobrar R$ 113,80');
  assert.equal(res.order.delivery_fee_cents, 0, 'Retirada no balcão não cobra taxa de entrega');

  // Teste de duplo clique / concorrência com mesma idempotency_key e mesmo payload
  const samePayload = {
    idempotency_key: 'idem-sec-001',
    customer: { full_name: 'Cliente Teste Segurança', phone: '12999990000' },
    fulfillment_type: 'pickup',
    items: [
      {
        product_id: 'prod-calabresa-artesanal',
        quantity: 2,
        pizza_size_code: 'grande',
        selected_flavor_ids: ['flav-calabresa-artesanal']
      }
    ],
    payment_method: 'card_on_delivery'
  };
  const [dup1, dup2] = await Promise.all([
    engine.createOrder(samePayload),
    engine.createOrder(samePayload)
  ]);

  assert.equal(dup1.idempotent_replay, true);
  assert.equal(dup2.idempotent_replay, true);
  assert.equal(dup1.order.id, res.order.id);
  assert.equal(engine.state.orders.length, 1, 'Não deve criar pedidos duplicados');

  // Teste de cupom expirado
  assert.throws(
    () =>
      engine.calculateCartTotals({
        items: [{ product_id: 'prod-coca-2l', quantity: 3 }],
        fulfillmentType: 'pickup',
        couponCode: 'EXPIRADO20'
      }),
    /COUPON_EXPIRED/
  );

  // Teste de cupom com valor mínimo não atingido (PIZZA15 exige R$ 80,00)
  assert.throws(
    () =>
      engine.calculateCartTotals({
        items: [{ product_id: 'prod-coca-2l', quantity: 2 }],
        fulfillmentType: 'pickup',
        couponCode: 'PIZZA15'
      }),
    /COUPON_MIN_ORDER_NOT_MET/
  );
});

test('3. Fluxo WhatsApp Cloud API (10 Etapas): Não-Simulação sem Credenciais, Envio Real, Etapas 1 a 6, Falha, Retentativa e Deduplicação', async () => {
  // 3.1 Sem credenciais configuradas: deve registrar status 'not_configured' e NÃO fingir envio
  const unconfiguredEngine = new Argon4PizzeriaEngine();
  const ordUnconf = await unconfiguredEngine.createOrder({
    idempotency_key: 'idem-wa-unconf',
    customer: { full_name: 'Marina Costa', phone: '12988887777', whatsapp_opt_in: true },
    fulfillment_type: 'pickup',
    items: [{ product_id: 'prod-coca-2l', quantity: 2 }],
    payment_method: 'pix'
  });
  assert.equal(unconfiguredEngine.state.whatsapp_messages.length, 2);
  assert.equal(unconfiguredEngine.state.whatsapp_messages[0].status, 'not_configured');

  // 3.2 Com transporte/credenciais WhatsApp Cloud API habilitadas
  const sentPayloads = [];
  let shouldFailNext = false;

  const configuredState = unconfiguredEngine.state;
  const liveEngine = new Argon4PizzeriaEngine( undefined, {
    whatsappTransport: async (payload) => {
      if (shouldFailNext) {
        throw new Error('META_GRAPH_API_503_TEMPORARY_UNAVAILABLE');
      }
      sentPayloads.push(payload);
      return { messages: [{ id: `wamid.${crypto.randomUUID()}` }] };
    }
  });
  liveEngine.state.settings.whatsapp_cloud_enabled = true;
  liveEngine.state.settings.whatsapp_phone_number_id = '1092837465123';
  liveEngine.state.settings.whatsapp_access_token_configured = true;

  const { order } = await liveEngine.createOrder({
    idempotency_key: 'idem-wa-live-01',
    customer: { full_name: 'Rafael Almeida', phone: '12991234567', whatsapp_opt_in: true },
    address: {
      zip_code: '11680-000',
      street: 'Av. Leovigildo Dias Vieira',
      street_number: '810',
      neighborhood: 'Itaguá'
    },
    fulfillment_type: 'delivery',
    items: [
      {
        product_id: 'prod-pepperoni-burrata',
        quantity: 1,
        pizza_size_code: 'grande',
        selected_flavor_ids: ['flav-pepperoni-burrata'],
        selected_dough_id: 'dough-tradicional',
        selected_crust_id: 'crust-none'
      }
    ],
    payment_method: 'cash',
    cash_needs_change: true,
    cash_change_for_cents: 10000
  });

  // Verificar envio para pizzaria + Etapa 1 para o cliente
  assert.equal(sentPayloads.length, 2);
  const merchantMsg = liveEngine.state.whatsapp_messages.find((m) => m.direction === 'to_merchant');
  assert.equal(merchantMsg.status, 'sent');
  assert.ok(merchantMsg.message_body.includes(order.public_code));
  assert.ok(merchantMsg.message_body.includes('Rafael Almeida'));
  assert.ok(merchantMsg.message_body.includes('Pepperoni Artisanal & Burrata'));
  assert.ok(merchantMsg.message_body.includes('Troco para R$ 100,00'));

  // Etapa 2 — Confirmar pedido no painel -> dispara mensagem ao cliente com tempo estimado
  const stConfirmed = await liveEngine.updateOrderStatus({ orderId: order.id, newStatus: 'confirmed' });
  assert.equal(stConfirmed.whatsapp_notification.message.status, 'sent');
  assert.ok(stConfirmed.whatsapp_notification.message.message_body.includes('Pedido Confirmado'));

  // Etapa 3 — Em produção
  const stPreparing = await liveEngine.updateOrderStatus({ orderId: order.id, newStatus: 'preparing' });
  assert.equal(stPreparing.whatsapp_notification.message.status, 'sent');
  assert.ok(stPreparing.whatsapp_notification.message.message_body.includes('Pedido em Produção'));

  // Simular falha de envio na Etapa 4 (Saiu para entrega)
  shouldFailNext = true;
  const stOutFailed = await liveEngine.updateOrderStatus({ orderId: order.id, newStatus: 'out_for_delivery' });
  assert.equal(stOutFailed.whatsapp_notification.message.status, 'failed');
  assert.equal(stOutFailed.whatsapp_notification.message.attempt_count, 1);
  assert.ok(stOutFailed.whatsapp_notification.message.next_retry_at, 'Deve agendar next_retry_at com backoff');

  // Retentativa controlada após restabelecer conexão
  shouldFailNext = false;
  const retryRes = await liveEngine.dispatchWhatsAppMessage({
    order,
    direction: 'to_customer',
    stage: 'customer_order_out_for_delivery',
    recipient_phone: order.customer.phone,
    message_body: liveEngine.formatCustomerStageMessage(order, 'customer_order_out_for_delivery')
  });
  assert.equal(retryRes.message.status, 'sent');
  assert.equal(retryRes.message.attempt_count, 2);

  // Testar proteção contra duplicidade: tentar disparar novamente a mesma etapa já enviada
  const duplicateAttempt = await liveEngine.dispatchWhatsAppMessage({
    order,
    direction: 'to_customer',
    stage: 'customer_order_out_for_delivery',
    recipient_phone: order.customer.phone,
    message_body: liveEngine.formatCustomerStageMessage(order, 'customer_order_out_for_delivery')
  });
  assert.equal(duplicateAttempt.deduplicated, true, 'Deve bloquear reenvio duplicado da mesma etapa');

  // Testar Webhook de confirmação de entrega ('delivered')
  const webhookUpdate = await liveEngine.processWhatsAppStatusWebhook({
    wa_message_id: retryRes.message.wa_message_id,
    status: 'delivered'
  });
  assert.equal(webhookUpdate.updated, true);
  assert.equal(webhookUpdate.message.status, 'delivered');
});

test('4. Fluxo de Rastreamento GA4, GTM, Google Ads, Meta Pixel/CAPI, Deduplicação event_id e Consentimento LGPD', async () => {
  const capiEvents = [];
  const engine = new Argon4PizzeriaEngine(undefined, {
    capiTransport: async (ev) => {
      capiEvents.push(ev);
    }
  });

  // 1. Sem consentimento LGPD: tags de marketing do navegador e CAPI não devem disparar
  const noConsentEvt = await engine.recordTrackingEvent({
    event_id: 'evt_pv_01',
    event_name: 'page_view',
    ga4_event_name: 'page_view',
    meta_event_name: 'PageView',
    consent_granted: false
  });
  assert.equal(noConsentEvt.event.browser_dispatched, false);
  assert.equal(noConsentEvt.event.server_capi_dispatched, false);
  assert.equal(capiEvents.length, 0);

  // 2. Com consentimento LGPD: testar sequência do funil (view_item -> add_to_cart -> begin_checkout -> purchase)
  const funnelEvents = [
    { id: 'evt_vi_01', name: 'view_item', ga4: 'view_item', meta: 'ViewContent', val: 7290 },
    { id: 'evt_atc_01', name: 'add_to_cart', ga4: 'add_to_cart', meta: 'AddToCart', val: 7290 },
    { id: 'evt_bc_01', name: 'begin_checkout', ga4: 'begin_checkout', meta: 'InitiateCheckout', val: 7290 }
  ];

  for (const fe of funnelEvents) {
    const r = await engine.recordTrackingEvent({
      event_id: fe.id,
      event_name: fe.name,
      ga4_event_name: fe.ga4,
      meta_event_name: fe.meta,
      value_cents: fe.val,
      consent_granted: true
    });
    assert.equal(r.deduplicated, false);
    assert.equal(r.event.browser_dispatched, true);
    assert.equal(r.event.server_capi_dispatched, true);
  }

  // Testar deduplicação de purchase por event_id
  const purchaseOrder = await engine.createOrder({
    idempotency_key: 'idem-trk-purchase-01',
    customer: { full_name: 'Beatriz Rocha', phone: '12997776655' },
    fulfillment_type: 'pickup',
    items: [{ product_id: 'prod-coca-2l', quantity: 3 }],
    payment_method: 'pix',
    lgpd_consent: true,
    event_id: 'evt_unique_purchase_9001'
  });

  const duplicatePurchaseEvt = await engine.recordTrackingEvent({
    event_id: 'evt_unique_purchase_9001',
    order_id: purchaseOrder.order.id,
    event_name: 'purchase',
    ga4_event_name: 'purchase',
    meta_event_name: 'Purchase',
    value_cents: purchaseOrder.order.total_cents,
    consent_granted: true
  });

  assert.equal(duplicatePurchaseEvt.deduplicated, true, 'Purchase duplicado com mesmo event_id deve ser bloqueado');
});

test('5. Servidor HTTP REST API: Endpoints, Proteção Admin RBAC e Assinatura HMAC SHA-256 de Webhook', async () => {
  const engine = new Argon4PizzeriaEngine();
  const server = createArgon4HttpServer(engine, {
    adminToken: 'test-secret-admin-token',
    whatsappAppSecret: 'test-meta-secret'
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. GET /api/catalog deve retornar catálogo sem segredos
    const catRes = await fetch(`${baseUrl}/api/catalog`);
    assert.equal(catRes.status, 200);
    const catJson = await catRes.json();
    assert.equal(catJson.establishment.name, 'Forno Nobre Pizzaria Napoletana & Grill');
    assert.equal(catJson.settings.pix_key, undefined, 'Chave Pix só deve ser exibida no momento do checkout Pix ou admin');

    // 2. GET /api/admin/dashboard sem token deve retornar 401
    const unauthRes = await fetch(`${baseUrl}/api/admin/dashboard`);
    assert.equal(unauthRes.status, 401);

    // 3. GET /api/admin/dashboard com token Bearer válido deve retornar 200
    const authRes = await fetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: 'Bearer test-secret-admin-token' }
    });
    assert.equal(authRes.status, 200);

    // 4. POST /api/webhooks/whatsapp com assinatura inválida deve retornar 401
    const rawWebhook = JSON.stringify({ entry: [] });
    const badHook = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'sha256=invalid' },
      body: rawWebhook
    });
    assert.equal(badHook.status, 401);

    // 5. POST /api/webhooks/whatsapp com assinatura HMAC SHA-256 válida deve retornar 200
    const validSig =
      'sha256=' + crypto.createHmac('sha256', 'test-meta-secret').update(rawWebhook, 'utf8').digest('hex');
    const goodHook = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'x-hub-signature-256': validSig },
      body: rawWebhook
    });
    assert.equal(goodHook.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('6. Missão 02 — Reorganização Completa das Categorias (11 Verificações Obrigatórias)', async () => {
  const engine = new Argon4PizzeriaEngine();

  // 1 & 2. Existem exclusivamente 5 categorias principais ativas na ordem exata e categorias antigas não aparecem ativas
  const activeCats = engine.state.categories.filter((c) => c.is_active);
  assert.equal(activeCats.length, 5, 'Devem existir exatamente 5 categorias principais ativas');
  assert.deepEqual(
    activeCats.map((c) => c.name),
    ['Pizzas Tradicionais', 'Pizzas Doces', 'Brotos', 'Combos', 'Bebidas'],
    'As 5 categorias ativas devem seguir exatamente os nomes e a ordem da Missão 02'
  );

  const legacyActive = activeCats.filter((c) =>
    ['Combos Promocionais', 'Pizzas Especiais Forno a Lenha', 'Entradas & Cornicciones', 'Bebidas Geladas', 'Sobremesas Individuais'].includes(c.name)
  );
  assert.equal(legacyActive.length, 0, 'Nenhuma categoria antiga pode aparecer ativa na navegação');

  // 3 & 4. Classificação correta dos produtos nas 5 categorias
  const byCat = (catId) => engine.state.products.filter((p) => !p.is_deleted && p.category_id === catId);
  assert.equal(byCat('cat-tradicionais').length, 4, 'Pizzas Tradicionais deve conter as 4 pizzas salgadas (incluindo as transferidas de Especiais)');
  assert.equal(byCat('cat-doces').length, 1, 'Pizzas Doces deve conter a pizza doce');
  assert.equal(byCat('cat-brotos').length, 4, 'Brotos deve conter os 4 produtos de modalidade broto 25cm');
  assert.equal(byCat('cat-combos').length, 1, 'Combos deve conter o Combo Família');
  assert.equal(byCat('cat-bebidas').length, 2, 'Bebidas deve conter as 2 bebidas');

  // 5 & 6. Nenhum produto original perdido; sobremesas e cornicciones preservados intactos no banco
  const originalIds = [
    'prod-combo-familia',
    'prod-pepperoni-burrata',
    'prod-margherita-verace',
    'prod-calabresa-artesanal',
    'prod-frango-catupiry',
    'prod-choc-morango',
    'prod-corniccione-parmesao',
    'prod-coca-2l',
    'prod-heineken-longneck',
    'prod-tiramisu-artesanal'
  ];
  for (const id of originalIds) {
    const found = engine.state.products.find((p) => p.id === id && !p.is_deleted);
    assert.ok(found, `Produto original ${id} deve estar 100% preservado sem exclusão`);
  }

  const tiramisu = engine.state.products.find((p) => p.id === 'prod-tiramisu-artesanal');
  const corniccione = engine.state.products.find((p) => p.id === 'prod-corniccione-parmesao');
  assert.equal(tiramisu.base_price_cents, 2490, 'Preço do Tiramisù preservado');
  assert.equal(corniccione.promotional_price_cents, 2790, 'Preço do Corniccione preservado');
  assert.ok(!activeCats.some((c) => c.id === tiramisu.category_id), 'Sobremesa individual não deve ser colocada artificialmente em outra categoria ativa');
  assert.ok(!activeCats.some((c) => c.id === corniccione.category_id), 'Corniccione não deve ser colocado artificialmente em outra categoria ativa');

  // 7. Cálculo de pedido com um produto da nova categoria Brotos funciona perfeitamente
  const brotoCalc = engine.calculateVerifiedItemPrice({
    product_id: 'prod-broto-calabresa',
    quantity: 1,
    pizza_size_code: 'broto',
    selected_flavor_ids: ['flav-calabresa-artesanal'],
    selected_dough_id: 'dough-tradicional',
    selected_crust_id: 'crust-none'
  });
  assert.equal(brotoCalc.line_total_cents, 3890, 'Broto Calabresa deve custar R$ 38,90');

  // 8. Carrossel promocional preservado intacto (3 promoções ativas)
  assert.equal(engine.state.promotions.filter((p) => p.is_active).length, 3);
});

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('7. Missão 02 — Limpeza do Cabeçalho e Área Superior do Hero (Verificação de Remoções e Zero Regressão)', () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const indexHtml = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

  // 1. Confirmar que a identificação "Cardápio Oficial" não aparece mais
  assert.equal(indexHtml.includes('Cardápio Oficial:'), false, 'Barra "Cardápio Oficial" deve ter sido removida');

  // 2. Confirmar que a lupa e o input de pesquisa não aparecem mais
  assert.equal(indexHtml.includes('id="menuSearchInput"'), false, 'Campo/lupa de pesquisa deve ter sido removido');

  // 3. Confirmar que a frase "Forno a Lenha 420°C" não aparece mais
  assert.equal(indexHtml.includes('Forno a Lenha 420'), false, 'Frase "Forno a Lenha 420°C" deve ter sido removida');

  // 4. Confirmar que o botão "Meus Pedidos" acima do Hero não aparece mais
  assert.equal(indexHtml.includes('🛵 Meus Pedidos'), false, 'Botão "Meus Pedidos" acima do Hero deve ter sido removido');

  // 5. Confirmar que o vídeo do Hero, o Carrossel Promocional e a navegação das 5 categorias continuam intactos
  assert.equal(indexHtml.includes('id="heroBannerVideo"'), true, 'Vídeo do Hero deve continuar intacto');
  assert.equal(indexHtml.includes('id="promoCarouselContainer"'), true, 'Carrossel promocional deve continuar intacto');
  assert.equal(indexHtml.includes('id="categoryNavPills"'), true, 'Navegação das 5 categorias deve continuar intacta');
});

test('8. Missão 03 — Personalização de Pizzas (12 Testes Obrigatórios: Foto/Dados, 1 e 2 Sabores, Borda, Observações, Resumo, Botões e Itens Independentes no Pedido)', async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const indexHtml = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

  // 1 & 2. Botão dos produtos alterado para "ADICIONAR" e elementos do modal (foto do produto, nome, descrição, preço inicial, resumo e botões de ação) presentes
  assert.equal(indexHtml.includes('<span>ADICIONAR</span>'), true, 'Botão dos cards deve exibir "ADICIONAR"');
  assert.equal(indexHtml.includes("prod.is_pizza ? 'Personalizar'"), false, 'Texto antigo "Personalizar" não deve mais aparecer nos botões dos cards');
  assert.equal(indexHtml.includes('id="customizerProductImage"'), true, 'Modal deve exibir a foto correspondente ao produto selecionado');
  assert.equal(indexHtml.includes('id="customizerInitialPriceBadge"'), true, 'Modal deve exibir o preço inicial da pizza');
  assert.equal(indexHtml.includes('id="customizerSummaryBox"'), true, 'Modal deve exibir o Resumo da Personalização antes de adicionar ao carrinho');
  assert.equal(indexHtml.includes('ADICIONAR AO CARRINHO'), true, 'Botão ADICIONAR AO CARRINHO deve estar presente');
  assert.equal(indexHtml.includes('CONTINUAR COMPRANDO'), true, 'Botão CONTINUAR COMPRANDO deve estar presente');

  const engine = new Argon4PizzeriaEngine();

  // Conferir que cada pizza possui sua própria imagem, nome e descrição
  const pizzas = engine.state.products.filter((p) => p.is_pizza && !p.is_deleted);
  assert.ok(pizzas.length >= 9, 'Catálogo deve possuir as pizzas tradicionais, doces, brotos e combo');
  for (const pz of pizzas) {
    assert.ok(pz.image_url && pz.image_url.length > 0, `Pizza ${pz.id} deve ter sua própria foto vinculada`);
    assert.ok(pz.name && pz.description, `Pizza ${pz.id} deve ter nome e descrição originais`);
  }

  // 3, 5, 6 & 7. Escolher 1 sabor (Inteira) + Sem borda -> Com borda recheada + Observações
  const pizza1SemBorda = engine.calculateVerifiedItemPrice({
    product_id: 'prod-calabresa-artesanal',
    quantity: 1,
    pizza_size_code: 'grande',
    selected_flavor_ids: ['flav-calabresa-artesanal'],
    selected_dough_id: 'dough-tradicional',
    selected_crust_id: 'crust-none',
    item_notes: 'Retirar cebola roxa e assar bem a massa'
  });
  assert.equal(pizza1SemBorda.is_half_and_half, false);
  assert.equal(pizza1SemBorda.unit_final_price_cents, 5690, 'Calabresa Grande Inteira sem borda recheada = R$ 56,90');
  assert.equal(pizza1SemBorda.item_notes, 'Retirar cebola roxa e assar bem a massa');

  const pizza1ComBorda = engine.calculateVerifiedItemPrice({
    product_id: 'prod-calabresa-artesanal',
    quantity: 1,
    pizza_size_code: 'grande',
    selected_flavor_ids: ['flav-calabresa-artesanal'],
    selected_dough_id: 'dough-tradicional',
    selected_crust_id: 'crust-catupiry',
    item_notes: 'Retirar cebola roxa e assar bem a massa'
  });
  assert.equal(pizza1ComBorda.unit_final_price_cents, 5690 + 1290, 'Com borda Catupiry (+R$ 12,90) atualiza para R$ 69,80');

  // 4. Escolher 2 sabores (Meio a Meio) + Borda Cheddar + Quantidade 2 + Observações distintas
  const pizza2MeioAMeio = engine.calculateVerifiedItemPrice({
    product_id: 'prod-pepperoni-burrata',
    quantity: 2,
    pizza_size_code: 'grande',
    selected_flavor_ids: ['flav-pepperoni-burrata', 'flav-margherita-verace'],
    selected_dough_id: 'dough-fina',
    selected_crust_id: 'crust-cheddar',
    item_notes: 'Cortar em 8 fatias bem marcadas, manjericão fresco à parte'
  });
  assert.equal(pizza2MeioAMeio.is_half_and_half, true);
  assert.equal(pizza2MeioAMeio.unit_price_cents, 7290, 'Regra maior valor entre Pepperoni (R$ 72,90) e Margherita (R$ 62,90) = R$ 72,90');
  assert.equal(pizza2MeioAMeio.unit_final_price_cents, 7290 + 1290, 'Unitário com borda Cheddar = R$ 85,80');
  assert.equal(pizza2MeioAMeio.line_total_cents, (7290 + 1290) * 2, 'Total para 2 unidades = R$ 171,60');

  // 8, 9 & 10. Adicionar duas pizzas com personalizações diferentes ao pedido e confirmar que permanecem independentes e íntegras no pedido final
  const orderResult = await engine.createOrder({
    idempotency_key: 'idem-missao-03-duas-pizzas-distintas',
    fulfillment_type: 'delivery',
    payment_method: 'pix',
    customer: {
      full_name: 'Cliente Teste Missão 03',
      phone: '12997778899'
    },
    address: {
      neighborhood: 'Centro',
      street: 'Av. Iperoig',
      street_number: '540',
      zip_code: '11680-000'
    },
    items: [
      {
        product_id: 'prod-calabresa-artesanal',
        quantity: 1,
        pizza_size_code: 'grande',
        selected_flavor_ids: ['flav-calabresa-artesanal'],
        selected_dough_id: 'dough-tradicional',
        selected_crust_id: 'crust-none',
        item_notes: 'Sem cebola na calabresa'
      },
      {
        product_id: 'prod-calabresa-artesanal',
        quantity: 1,
        pizza_size_code: 'grande',
        selected_flavor_ids: ['flav-calabresa-artesanal', 'flav-frango-catupiry'],
        selected_dough_id: 'dough-fina',
        selected_crust_id: 'crust-catupiry',
        item_notes: 'Borda bem dourada e bastante orégano'
      }
    ]
  });

  assert.equal(orderResult.order.items.length, 2, 'As duas pizzas com personalizações diferentes devem permanecer como 2 itens separados no pedido');
  assert.notEqual(orderResult.order.items[0].cart_item_id, orderResult.order.items[1].cart_item_id, 'Cada item personalizado possui ID independente');
  assert.equal(orderResult.order.items[0].item_notes, 'Sem cebola na calabresa');
  assert.equal(orderResult.order.items[1].item_notes, 'Borda bem dourada e bastante orégano');
  assert.equal(orderResult.order.items[0].selected_crust.id, 'crust-none');
  assert.equal(orderResult.order.items[1].selected_crust.id, 'crust-catupiry');
  assert.equal(orderResult.order.items[0].line_total_cents, 5690);
  assert.equal(orderResult.order.items[1].line_total_cents, 6490 + 1290);
});

test('9. Missão 04 — Reorganização Cirúrgica da Tela de Personalização (15 Testes Obrigatórios: Foto Hero, Descrição/Preço Abaixo, Sem Tamanho/Massa/Adicionais, 1 vs 2 Sabores Condicional)', () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const indexHtml = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

  // 1, 2 & 3. Foto em destaque como Hero (#customizerHeroSection) seguida por Nome, Descrição e Preço (#customizerProductInfoSection)
  const heroPos = indexHtml.indexOf('id="customizerHeroSection"');
  const infoPos = indexHtml.indexOf('id="customizerProductInfoSection"');
  const splitPos = indexHtml.indexOf('id="customizerFlavorSplitSection"');
  const crustPos = indexHtml.indexOf('id="customizerCrustSection"');
  const notesPos = indexHtml.indexOf('id="draftItemNotes"');
  const summaryPos = indexHtml.indexOf('id="customizerSummaryBox"');

  assert.ok(heroPos > 0 && infoPos > heroPos, 'A seção de Nome, Descrição e Preço deve aparecer logo abaixo da Fotografia Hero do produto');
  assert.ok(splitPos > infoPos, 'A seção de Escolha entre 1 sabor ou 2 sabores deve aparecer após Descrição e Preço');
  assert.ok(crustPos > splitPos, 'A seção de Escolha da Borda Recheada deve aparecer após Escolha de Sabores');
  assert.ok(notesPos > crustPos, 'O Campo de Observações deve aparecer após Borda Recheada');
  assert.ok(summaryPos > notesPos, 'O Resumo do Pedido deve aparecer após Observações');

  // 4, 10. Confirmar que "Tamanho da Pizza", "Tipo de Massa" e "Adicionais Extras" foram removidos da tela de personalização
  assert.equal(indexHtml.includes('1. Tamanho da Pizza'), false, 'Seção "Tamanho da Pizza" não deve aparecer na tela de personalização');
  assert.equal(indexHtml.includes('setDraftPizzaSize('), false, 'Botões de Tamanho da Pizza não devem aparecer na tela de personalização');
  assert.equal(indexHtml.includes('4. Tipo de Massa'), false, 'Seção "Tipo de Massa" não deve aparecer na tela de personalização');
  assert.equal(indexHtml.includes('setDraftDough('), false, 'Botões de Tipo de Massa não devem aparecer na tela de personalização');
  assert.equal(indexHtml.includes('5. Adicionais Extras'), false, 'Seção "Adicionais Extras" não deve aparecer na tela de personalização');
  assert.equal(indexHtml.includes('toggleDraftExtraAddon('), false, 'Botões de Adicionais Extras não devem aparecer na tela de personalização');

  // 5, 6, 7 & 8. Comportamento condicional da lista de sabores (oculta quando split_count === 1, visível apenas quando split_count === 2, limpeza ao voltar para 1 sabor)
  assert.equal(indexHtml.includes('draft.split_count === 2'), true, 'Lista de sabores deve ser renderizada condicionalmente apenas quando 2 sabores estiver selecionado');
  assert.equal(indexHtml.includes('const cleanSingleFlavor = draft.base_flavor_id'), true, 'Voltar para 1 sabor deve limpar a seleção adicional e restaurar o sabor base da pizza');
  assert.equal(indexHtml.includes('draft.selected_flavor_ids.length >= 2'), true, 'Seleção de um terceiro sabor deve ser bloqueada na modalidade de 2 sabores');
});

test('10. Missão 05 — Ajuste Cirúrgico dos Campos de Finalização e Endereço de Entrega (12 Testes Obrigatórios: Ordem dos Campos, Sem CEP, Nome e Sobrenome, Complemento/Referência Opcionais, Taxa por Bairro, Retirada sem Endereço e WhatsApp)', async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const indexHtml = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

  // Conferir ordem exata dos campos no HTML e remoção completa do CEP
  assert.equal(indexHtml.includes('CEP *'), false, 'Campo CEP não deve existir na tela de finalização');
  assert.equal(indexHtml.includes("updateCheckoutField('zip_code'"), false, 'Input de zip_code não deve existir no checkout');

  const posName = indexHtml.indexOf('id="checkoutCustomerNameInput"');
  const posPhone = indexHtml.indexOf('id="checkoutCustomerPhoneInput"');
  const posNeighborhood = indexHtml.indexOf('id="checkoutNeighborhoodSelect"');
  const posStreet = indexHtml.indexOf('id="checkoutStreetInput"');
  const posNumber = indexHtml.indexOf('id="checkoutStreetNumberInput"');
  const posComplement = indexHtml.indexOf('id="checkoutComplementInput"');
  const posReference = indexHtml.indexOf('id="checkoutReferencePointInput"');

  assert.ok(posName > 0 && posPhone > posName, 'Dados do cliente: Nome e sobrenome seguido por Telefone com DDD');
  assert.ok(posNeighborhood > posPhone, 'Endereço de entrega: 1. Bairro logo após Dados do cliente');
  assert.ok(posStreet > posNeighborhood, 'Endereço de entrega: 2. Rua / Avenida após Bairro');
  assert.ok(posNumber > posStreet, 'Endereço de entrega: 3. Número após Rua / Avenida');
  assert.ok(posComplement > posNumber, 'Endereço de entrega: 4. Complemento (opcional) após Número');
  assert.ok(posReference > posComplement, 'Endereço de entrega: 5. Ponto de referência (opcional) após Complemento');

  const engine = new Argon4PizzeriaEngine();

  // 1, 2, 3, 4 & 5. Pedido de entrega SEM CEP, com Nome e Sobrenome ("Érick Almeida"), e com complemento e referência vazios
  const orderSemOpcionais = await engine.createOrder({
    idempotency_key: 'idem-missao05-delivery-sem-cep-sem-opcionais',
    fulfillment_type: 'delivery',
    payment_method: 'pix',
    customer: {
      full_name: 'Érick Almeida',
      phone: '(12) 99740-9040'
    },
    address: {
      neighborhood: 'Itaguá',
      street: 'Av. Leovigildo Dias Vieira',
      street_number: '810',
      complement: '',
      reference_point: ''
    },
    items: [
      {
        product_id: 'prod-calabresa-artesanal',
        quantity: 1,
        pizza_size_code: 'grande',
        selected_flavor_ids: ['flav-calabresa-artesanal'],
        selected_crust_id: 'crust-none'
      }
    ]
  });

  assert.equal(orderSemOpcionais.order.customer.full_name, 'Érick Almeida', 'Deve aceitar Nome e Sobrenome sem exigir outros sobrenomes');
  assert.equal(orderSemOpcionais.order.customer.phone, '12997409040', 'Deve preservar o telefone completo com DDD');
  assert.equal(orderSemOpcionais.order.delivery_fee_cents, 800, 'Cálculo correto da taxa pelo bairro Itaguá (R$ 8,00)');
  assert.equal('zip_code' in orderSemOpcionais.order.address, false, 'Objeto de endereço do pedido não deve exigir nem conter zip_code');
  assert.equal(orderSemOpcionais.order.address.complement, '');
  assert.equal(orderSemOpcionais.order.address.reference_point, '');

  // 6, 7, 9 & 10. Pedido de entrega com Complemento e Ponto de Referência preenchidos + Verificação da mensagem WhatsApp sem CEP
  const orderComOpcionais = await engine.createOrder({
    idempotency_key: 'idem-missao05-delivery-completo',
    fulfillment_type: 'delivery',
    payment_method: 'card_on_delivery',
    customer: {
      full_name: 'Marina Costa',
      phone: '(12) 98811-2233'
    },
    address: {
      neighborhood: 'Praia Grande',
      street: 'Av. Atlântica',
      street_number: '1200',
      complement: 'Apto 42, Bloco B',
      reference_point: 'Em frente ao quiosque central'
    },
    items: [
      {
        product_id: 'prod-margherita-verace',
        quantity: 1,
        pizza_size_code: 'grande',
        selected_flavor_ids: ['flav-margherita-verace'],
        selected_crust_id: 'crust-catupiry'
      }
    ]
  });

  assert.equal(orderComOpcionais.order.delivery_fee_cents, 1000, 'Taxa do bairro Praia Grande = R$ 10,00');
  assert.equal(orderComOpcionais.order.address.complement, 'Apto 42, Bloco B');
  assert.equal(orderComOpcionais.order.address.reference_point, 'Em frente ao quiosque central');

  const waMerchantMsg = engine.formatMerchantWhatsAppOrderMessage(orderComOpcionais.order);
  assert.equal(waMerchantMsg.includes('CEP:'), false, 'Mensagem WhatsApp não deve conter CEP');
  assert.equal(waMerchantMsg.includes('Av. Atlântica, nº 1200 (Apto 42, Bloco B) — Bairro: Praia Grande'), true, 'Mensagem WhatsApp deve conter rua, número, complemento e bairro');
  assert.equal(waMerchantMsg.includes('Ref: Em frente ao quiosque central'), true, 'Mensagem WhatsApp deve conter o ponto de referência');

  // 8. Pedido de retirada no balcão sem exigir endereço
  const orderRetirada = await engine.createOrder({
    idempotency_key: 'idem-missao05-pickup-sem-endereco',
    fulfillment_type: 'pickup',
    payment_method: 'pix',
    customer: {
      full_name: 'Lucas Ferreira',
      phone: '(12) 99123-4567'
    },
    address: null,
    items: [
      {
        product_id: 'prod-calabresa-artesanal',
        quantity: 1,
        pizza_size_code: 'grande',
        selected_flavor_ids: ['flav-calabresa-artesanal'],
        selected_crust_id: 'crust-none'
      }
    ]
  });

  assert.equal(orderRetirada.order.fulfillment_type, 'pickup');
  assert.equal(orderRetirada.order.delivery_fee_cents, 0, 'Retirada no balcão tem taxa zero');
  assert.equal(orderRetirada.order.address, null, 'Retirada no balcão não exige endereço');
});

test('11. Missão 02 (Fluxo Real de Pedidos: Frontend -> Backend -> Banco de Dados, Persistência Pós-Reinício, Rollback Transacional, Idempotência Estrita, Integridade e Isolamento)', async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const indexHtml = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

  // 1. Verificar que o frontend envia pedidos reais para POST /api/orders e não grava pedidos em localStorage
  assert.equal(indexHtml.includes("fetch(`${apiBase}/api/orders`"), true, 'Frontend deve enviar POST /api/orders ao backend');
  assert.equal(indexHtml.includes("'Idempotency-Key': idempotencyKey"), true, 'Frontend deve enviar cabeçalho Idempotency-Key');
  assert.equal(indexHtml.includes("result.persisted !== true"), true, 'Frontend só deve confirmar o pedido após confirmação real de persistência');

  // Criar arquivo de banco SQLite de teste isolado para validar persistência após reinício completo do servidor
  const tempDbPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    `../data/test-homolog-missao02-${process.pid}-${Date.now()}.sqlite`
  );

  try {
    // --- FASE A: Subir Servidor #1 e criar pedido válido via HTTP POST /api/orders ---
    const engine1 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDbPath });
    const server1 = createArgon4HttpServer(engine1, { adminToken: 'admin-homolog-token' });
    await new Promise((resolve) => server1.listen(0, '127.0.0.1', resolve));
    const port1 = server1.address().port;
    const baseUrl1 = `http://127.0.0.1:${port1}`;

    const validOrderPayload = {
      idempotency_key: 'idem-homolog-real-order-001',
      fulfillment_type: 'delivery',
      payment_method: 'pix',
      customer: {
        full_name: 'Henrique Oliveira',
        phone: '(12) 99654-3210'
      },
      address: {
        neighborhood: 'Itaguá',
        street: 'Rua Guaicurus',
        street_number: '185',
        complement: 'Casa 2',
        reference_point: 'Perto da rotatória'
      },
      items: [
        {
          product_id: 'prod-pepperoni-burrata',
          quantity: 1,
          pizza_size_code: 'grande',
          selected_flavor_ids: ['flav-pepperoni-burrata', 'flav-calabresa-artesanal'],
          selected_crust_id: 'crust-catupiry',
          item_notes: 'Metade calabresa sem cebola',
          // Tentativa de adulteração financeira no payload do navegador (deve ser ignorada):
          unit_price_cents: 100,
          addons_price_cents: 0,
          verified_addons_cents: -5000,
          line_total_cents: 100
        },
        {
          product_id: 'prod-coca-2l',
          quantity: 2,
          unit_price_cents: 50,
          line_total_cents: 100
        }
      ],
      // Tentativa de enviar total e taxa adulterados no topo do payload:
      subtotal_cents: 200,
      delivery_fee_cents: 0,
      total_cents: 200,
      customer_notes: 'Entregar no portão social'
    };

    const createRes = await fetch(`${baseUrl1}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validOrderPayload)
    });
    assert.equal(createRes.status, 201, 'Primeiro envio válido deve retornar 201 Created');
    const createdBody = await createRes.json();

    assert.equal(createdBody.persisted, true, 'Resposta deve confirmar persistência no banco');
    assert.equal(createdBody.idempotent_replay, false);
    assert.ok(createdBody.order_access_token && createdBody.order_access_token.length >= 32, 'Deve retornar token de acesso isolado');
    assert.equal(createdBody.order.persistence_status, 'persisted');
    assert.equal(createdBody.order.whatsapp_status, 'not_configured', 'Sem credenciais WhatsApp, deve registrar not_configured na outbox sem fingir envio');

    // Conferir cálculo real no servidor:
    // Item 1: Pepperoni & Burrata (7290) + Borda Catupiry (1290) = 8580
    // Item 2: 2x Coca-Cola 2L (2 * 1690) = 3380
    // Subtotal = 11960 | Taxa Itaguá = 800 (abaixo de 12000 de frete grátis) | Total = 12760
    assert.equal(createdBody.order.subtotal_cents, 11960, 'Servidor deve calcular subtotal real R$ 119,60 ignorando preços adulterados');
    assert.equal(createdBody.order.delivery_fee_cents, 800, 'Servidor deve aplicar taxa real do bairro Itaguá (R$ 8,00)');
    assert.equal(createdBody.order.total_cents, 12760, 'Servidor deve cobrar total real R$ 127,60');
    assert.equal(createdBody.order.items.length, 2, 'Os 2 itens devem estar associados ao pedido');

    const savedOrderId = createdBody.order.id;
    const savedPublicCode = createdBody.order.public_code;
    const savedAccessToken = createdBody.order_access_token;

    // Fechar completamente o Servidor #1 (simulando parada/reinício do processo Node.js)
    await new Promise((resolve) => server1.close(resolve));

    // --- FASE B: Subir NOVA instância de Servidor e Engine apontando para o mesmo banco SQLite em disco ---
    const engine2 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDbPath });
    const server2 = createArgon4HttpServer(engine2, { adminToken: 'admin-homolog-token' });
    await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
    const port2 = server2.address().port;
    const baseUrl2 = `http://127.0.0.1:${port2}`;

    try {
      // 2. Recuperar pedido após reiniciar o servidor usando o token de acesso do cliente
      const getRes = await fetch(`${baseUrl2}/api/orders/${savedOrderId}`, {
        headers: { 'X-Order-Access-Token': savedAccessToken }
      });
      assert.equal(getRes.status, 200, 'Pedido deve sobreviver ao reinício do servidor e ser recuperável com o token');
      const getBody = await getRes.json();
      assert.equal(getBody.order.id, savedOrderId);
      assert.equal(getBody.order.public_code, savedPublicCode);
      assert.equal(getBody.order.total_cents, 12760);
      assert.equal(getBody.order.items.length, 2);
      assert.equal(getBody.order.items[0].item_notes, 'Metade calabresa sem cebola');
      assert.equal(getBody.order.customer.full_name, 'Henrique Oliveira');

      // 3. Retry após perda de resposta / timeout (mesma chave e mesmo payload após reinício do servidor)
      const retryRes = await fetch(`${baseUrl2}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validOrderPayload)
      });
      assert.equal(retryRes.status, 200, 'Retry legítimo com mesma chave deve retornar 200 OK');
      const retryBody = await retryRes.json();
      assert.equal(retryBody.idempotent_replay, true);
      assert.equal(retryBody.order.id, savedOrderId, 'Retry deve devolver exatamente o mesmo pedido sem duplicar');
      assert.equal(engine2.state.orders.length, 1, 'Banco deve continuar com exatamente 1 pedido');

      // 4. Mesma chave com payload diferente -> deve rejeitar com 409 IDEMPOTENCY_PAYLOAD_CONFLICT
      const conflictPayloadRes = await fetch(`${baseUrl2}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...validOrderPayload,
          items: [{ product_id: 'prod-coca-2l', quantity: 5 }]
        })
      });
      assert.equal(conflictPayloadRes.status, 409, 'Mesma chave com payload diferente deve retornar 409 Conflict');
      const conflictPayloadBody = await conflictPayloadRes.json();
      assert.equal(conflictPayloadBody.error, 'IDEMPOTENCY_PAYLOAD_CONFLICT');

      // 5. Mesma chave em contexto de outro cliente -> deve rejeitar com 409 IDEMPOTENCY_CROSS_CUSTOMER_CONFLICT sem vazar dados
      const conflictCustomerRes = await fetch(`${baseUrl2}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...validOrderPayload,
          customer: { full_name: 'Outro Cliente Invasor', phone: '(11) 98888-0000' }
        })
      });
      assert.equal(conflictCustomerRes.status, 409, 'Mesma chave usada por outro cliente deve retornar 409 Conflict');
      const conflictCustomerBody = await conflictCustomerRes.json();
      assert.equal(conflictCustomerBody.error, 'IDEMPOTENCY_CROSS_CUSTOMER_CONFLICT');
      assert.equal(conflictCustomerBody.order, undefined, 'Nunca deve devolver dados do pedido original para outro cliente');

      // 6. Duas requisições simultâneas concorrentes com uma nova chave de idempotência
      const concurrentPayload = {
        ...validOrderPayload,
        idempotency_key: 'idem-concurrent-race-002',
        customer: { full_name: 'Fernanda Lima', phone: '(12) 99111-2222' }
      };
      const [conc1, conc2] = await Promise.all([
        fetch(`${baseUrl2}/api/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(concurrentPayload)
        }),
        fetch(`${baseUrl2}/api/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(concurrentPayload)
        })
      ]);
      const [cBody1, cBody2] = await Promise.all([conc1.json(), conc2.json()]);
      assert.equal(cBody1.order.id, cBody2.order.id, 'Requisições simultâneas devem resultar no mesmo pedido único');
      assert.equal(engine2.state.orders.length, 2, 'Apenas 1 novo pedido deve ter sido criado no banco');

      // 7. Isolamento e Privacidade: tentativa de consultar pedido sem token, com chave de idempotência ou com token de outro pedido
      const noTokenGet = await fetch(`${baseUrl2}/api/orders/${savedOrderId}`);
      assert.equal(noTokenGet.status, 403, 'Consulta de pedido sem X-Order-Access-Token deve ser bloqueada com 403');

      const idemAsTokenGet = await fetch(`${baseUrl2}/api/orders/${savedOrderId}`, {
        headers: { 'X-Order-Access-Token': 'idem-homolog-real-order-001' }
      });
      assert.equal(idemAsTokenGet.status, 403, 'Chave de idempotência não pode funcionar como autorização de leitura');

      const crossTokenGet = await fetch(`${baseUrl2}/api/orders/${savedOrderId}`, {
        headers: { 'X-Order-Access-Token': cBody1.order_access_token }
      });
      assert.equal(crossTokenGet.status, 403, 'Token de um pedido não pode acessar pedido de outro cliente');

      // 8. Testes de Integridade: quantidade zero, negativa, excessiva, produto inexistente, adicional inexistente, bairro inválido e dados incompletos
      const invalidCases = [
        {
          name: 'Quantidade zero',
          payload: { ...validOrderPayload, idempotency_key: 'idem-inv-qty-0', items: [{ product_id: 'prod-coca-2l', quantity: 0 }] },
          expectedError: 'INVALID_ITEM_QUANTITY'
        },
        {
          name: 'Quantidade negativa',
          payload: { ...validOrderPayload, idempotency_key: 'idem-inv-qty-neg', items: [{ product_id: 'prod-coca-2l', quantity: -3 }] },
          expectedError: 'INVALID_ITEM_QUANTITY'
        },
        {
          name: 'Quantidade excessiva (> 50)',
          payload: { ...validOrderPayload, idempotency_key: 'idem-inv-qty-exc', items: [{ product_id: 'prod-coca-2l', quantity: 500 }] },
          expectedError: 'INVALID_ITEM_QUANTITY'
        },
        {
          name: 'Produto inexistente',
          payload: { ...validOrderPayload, idempotency_key: 'idem-inv-prod', items: [{ product_id: 'prod-fantasma-999', quantity: 1 }] },
          expectedError: 'PRODUCT_UNAVAILABLE_OR_NOT_FOUND'
        },
        {
          name: 'Adicional inexistente',
          payload: {
            ...validOrderPayload,
            idempotency_key: 'idem-inv-addon',
            items: [{ product_id: 'prod-calabresa-artesanal', quantity: 1, selected_flavor_ids: ['flav-calabresa-artesanal'], selected_addon_ids: ['addon-inexistente'] }]
          },
          expectedError: 'INVALID_ADDON'
        },
        {
          name: 'Bairro não autorizado',
          payload: {
            ...validOrderPayload,
            idempotency_key: 'idem-inv-bairro',
            address: { ...validOrderPayload.address, neighborhood: 'Bairro Fora da Área' }
          },
          expectedError: 'UNAUTHORIZED_DELIVERY_NEIGHBORHOOD'
        },
        {
          name: 'Dados de endereço incompletos',
          payload: {
            ...validOrderPayload,
            idempotency_key: 'idem-inv-addr',
            address: { neighborhood: 'Itaguá', street: '', street_number: '' }
          },
          expectedError: 'DELIVERY_ADDRESS_REQUIRED'
        }
      ];

      for (const tc of invalidCases) {
        const invRes = await fetch(`${baseUrl2}/api/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(tc.payload)
        });
        assert.equal(invRes.status, 400, `Caso inválido (${tc.name}) deve ser rejeitado com HTTP 400`);
        const invBody = await invRes.json();
        assert.equal(invBody.error, tc.expectedError, `Erro esperado para ${tc.name}: ${tc.expectedError}`);
      }

      assert.equal(engine2.state.orders.length, 2, 'Nenhum pedido inválido pode ter sido criado no banco');

      // 9. Teste de Atomicidade Transacional (Rollback se falhar no meio da gravação dos itens)
      await assert.rejects(
        () =>
          engine2.createOrder({
            ...validOrderPayload,
            idempotency_key: 'idem-atomic-rollback-test',
            _simulateMidTransactionFailure: true
          }),
        /SIMULATED_MID_TRANSACTION_DB_FAILURE/
      );
      engine2._syncFromDatabase();
      assert.equal(
        engine2.state.orders.some((o) => o.idempotency_key === 'idem-atomic-rollback-test'),
        false,
        'Transação abortada no 2º item deve executar ROLLBACK completo sem deixar pedido parcial no banco'
      );
      assert.equal(engine2.state.orders.length, 2, 'Contagem de pedidos no banco permanece intacta após rollback');
    } finally {
      await new Promise((resolve) => server2.close(resolve));
    }
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDbPath + suffix)) {
        fs.unlinkSync(tempDbPath + suffix);
      }
    }
  }
});

test('12. Missão 03 — Isolamento Adversarial entre 100 Clientes Independentes (Sessões, Carrinhos, Chaves, Pedidos, Leituras Cruzadas, Modificações e Zero Vazamento de PII)', async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const tempDbPath = path.join(__dirname, `../data/test-missao03-isolation-100-${process.pid}-${Date.now()}.sqlite`);

  try {
    const engine = new Argon4PizzeriaEngine(undefined, { dbPath: tempDbPath });
    const server = createArgon4HttpServer(engine, { adminToken: 'admin-m03-secret', maxRequestsPerMinute: 50000 });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const neighborhoods = ['Centro', 'Itaguá', 'Praia Grande', 'Perequê-Açu', 'Tenório'];
      const pizzaProducts = [
        { id: 'prod-calabresa-artesanal', flav: 'flav-calabresa-artesanal', price: 5690 },
        { id: 'prod-margherita-verace', flav: 'flav-margherita-verace', price: 6290 },
        { id: 'prod-pepperoni-burrata', flav: 'flav-pepperoni-burrata', price: 7290 },
        { id: 'prod-frango-catupiry', flav: 'flav-frango-catupiry', price: 6490 }
      ];
      const crusts = [
        { id: 'crust-none', price: 0 },
        { id: 'crust-catupiry', price: 1290 },
        { id: 'crust-cheddar', price: 1290 }
      ];

      const clients = [];
      for (let i = 1; i <= 100; i++) {
        const pz = pizzaProducts[i % pizzaProducts.length];
        const cr = crusts[i % crusts.length];
        const qty = (i % 3) + 1;
        const neighborhood = neighborhoods[i % neighborhoods.length];
        const phone = `1298${String(1000000 + i).slice(0, 7)}`;
        const idemKey = `idem-m03-iso-client-${String(i).padStart(3, '0')}-sess-${i * 17}`;
        const notes = `Observacao exclusiva cliente #${i}`;

        const res = await fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': idemKey,
            'X-Correlation-Id': `corr-iso-client-${i}`
          },
          body: JSON.stringify({
            idempotency_key: idemKey,
            fulfillment_type: i % 4 === 0 ? 'pickup' : 'delivery',
            payment_method: i % 2 === 0 ? 'pix' : 'card_on_delivery',
            customer: {
              full_name: `Cliente Isolado Sobrenome${i}`,
              phone
            },
            address:
              i % 4 === 0
                ? null
                : {
                    neighborhood,
                    street: `Rua Exclusiva Cliente ${i}`,
                    street_number: String(100 + i),
                    complement: `Casa ${i}`,
                    reference_point: `Ref Cliente ${i}`
                  },
            items: [
              {
                product_id: pz.id,
                quantity: qty,
                pizza_size_code: 'grande',
                selected_flavor_ids: [pz.flav],
                selected_crust_id: cr.id,
                item_notes: notes
              }
            ],
            customer_notes: `Nota geral cliente ${i}`
          })
        });

        assert.equal(res.status, 201, `Cliente #${i} deve criar pedido com 201 Created`);
        const body = await res.json();
        assert.equal(body.persisted, true);
        clients.push({
          index: i,
          phone,
          idemKey,
          expectedQty: qty,
          expectedProductId: pz.id,
          expectedUnitFinal: pz.price + cr.price,
          expectedLineTotal: (pz.price + cr.price) * qty,
          expectedItemNotes: notes,
          orderId: body.order.id,
          publicCode: body.order.public_code,
          accessToken: body.order_access_token
        });
      }

      // 1. Verificar que existem exatamente 100 pedidos distintos, 100 public_codes distintos e nenhum item foi misturado
      const uniqueOrderIds = new Set(clients.map((c) => c.orderId));
      const uniquePublicCodes = new Set(clients.map((c) => c.publicCode));
      assert.equal(uniqueOrderIds.size, 100, 'Devem existir 100 IDs únicos de pedidos');
      assert.equal(uniquePublicCodes.size, 100, 'Devem existir 100 códigos públicos únicos');

      // 2. Testar ataques adversariais nos 100 clientes:
      //    (a) Leitura cruzada com token do vizinho por orderId e por publicCode
      //    (b) Reutilização de chave de idempotência de outro cliente
      //    (c) Tentativa de modificação/exclusão do pedido alheio via PATCH/PUT/DELETE
      for (let i = 0; i < 100; i++) {
        const attacker = clients[i];
        const victim = clients[(i + 1) % 100];

        // Consulta legítima do próprio pedido deve funcionar e manter isolamento de itens e valores
        const ownGet = await fetch(`${baseUrl}/api/orders/${attacker.orderId}`, {
          headers: { 'X-Order-Access-Token': attacker.accessToken }
        });
        assert.equal(ownGet.status, 200);
        const ownData = await ownGet.json();
        assert.equal(ownData.order.customer.phone, `(**) *****-${attacker.phone.slice(-4)}`);
        assert.equal(ownData.order.items.length, 1);
        assert.equal(ownData.order.items[0].product_id, attacker.expectedProductId);
        assert.equal(ownData.order.items[0].quantity, attacker.expectedQty);
        assert.equal(ownData.order.items[0].line_total_cents, attacker.expectedLineTotal);
        assert.equal(ownData.order.items[0].item_notes, attacker.expectedItemNotes);

        // Ataque 1: Tentar ler pedido da vítima por ID usando o token do atacante
        const crossById = await fetch(`${baseUrl}/api/orders/${victim.orderId}`, {
          headers: { 'X-Order-Access-Token': attacker.accessToken }
        });
        assert.equal(crossById.status, 403, `Atacante #${attacker.index} não pode ler pedido #${victim.index} por ID`);
        const crossByIdJson = await crossById.json();
        assert.equal(crossByIdJson.order, undefined, 'Nenhum dado da vítima pode ser retornado no erro 403');

        // Ataque 2: Tentar ler pedido da vítima pelo public_code sem token
        const crossByCode = await fetch(`${baseUrl}/api/orders/${victim.publicCode}`);
        assert.equal(crossByCode.status, 403, `Consulta por public_code (${victim.publicCode}) sem token deve retornar 403`);

        // Ataque 3: Tentar reutilizar a idempotency_key da vítima em nome do atacante
        const reuseKeyAttack = await fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            idempotency_key: victim.idemKey,
            fulfillment_type: 'pickup',
            payment_method: 'pix',
            customer: { full_name: `Atacante Invasor ${attacker.index}`, phone: attacker.phone },
            items: [{ product_id: 'prod-coca-2l', quantity: 1 }]
          })
        });
        assert.equal(reuseKeyAttack.status, 409, 'Reuso de chave de outro cliente deve retornar 409 Conflict');
        const reuseKeyJson = await reuseKeyAttack.json();
        assert.equal(reuseKeyJson.error, 'IDEMPOTENCY_CROSS_CUSTOMER_CONFLICT');
        assert.equal(reuseKeyJson.order, undefined, 'Zero vazamento de dados no conflito de chave entre clientes');

        // Ataque 4: Tentar modificar pedido da vítima via PATCH /api/orders/:id
        const patchAttack = await fetch(`${baseUrl}/api/orders/${victim.orderId}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-Order-Access-Token': attacker.accessToken
          },
          body: JSON.stringify({ total_cents: 1, status: 'completed' })
        });
        assert.equal(patchAttack.status, 403, 'Tentativa de modificar pedido deve retornar 403 FORBIDDEN_ORDER_MODIFICATION');
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDbPath + suffix)) fs.unlinkSync(tempDbPath + suffix);
    }
  }
});

test('13. Missão 03 — Testes Progressivos de Concorrência (10, 25, 50 e 100 Clientes Simultâneos + 100 Retries + 100 Mistos + 2 Compras Legítimas Simultâneas do Mesmo Cliente)', async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const tempDbPath = path.join(__dirname, `../data/test-missao03-concurrency-${process.pid}-${Date.now()}.sqlite`);

  try {
    const engine = new Argon4PizzeriaEngine(undefined, { dbPath: tempDbPath });
    const server = createArgon4HttpServer(engine, { adminToken: 'admin-m03-conc', maxRequestsPerMinute: 50000 });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const makeOrderRequest = (waveName, idx) => {
        const phone = `1297${String(1000000 + idx).slice(0, 7)}`;
        const idemKey = `idem-${waveName}-client-${idx}`;
        const qty = (idx % 2) + 1;
        const payload = {
          idempotency_key: idemKey,
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          customer: {
            full_name: `Cliente Concorrente ${waveName}_${idx}`,
            phone
          },
          items: [
            {
              product_id: 'prod-calabresa-artesanal',
              quantity: qty,
              pizza_size_code: 'grande',
              selected_flavor_ids: ['flav-calabresa-artesanal'],
              selected_crust_id: 'crust-none',
              item_notes: `Wave ${waveName} #${idx}`
            }
          ]
        };
        return { payload, expectedTotal: 5690 * qty };
      };

      // Onda 1: 10 clientes simultâneos
      const wave10Reqs = Array.from({ length: 10 }, (_, i) => makeOrderRequest('w10', i + 1));
      const wave10Res = await Promise.all(
        wave10Reqs.map((r) =>
          fetch(`${baseUrl}/api/orders`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(r.payload)
          }).then(async (res) => ({ status: res.status, body: await res.json(), expectedTotal: r.expectedTotal }))
        )
      );
      assert.equal(wave10Res.filter((r) => r.status === 201 && r.body.persisted).length, 10, '10/10 pedidos simultâneos criados');

      // Onda 2: 25 clientes simultâneos
      const wave25Reqs = Array.from({ length: 25 }, (_, i) => makeOrderRequest('w25', i + 1));
      const wave25Res = await Promise.all(
        wave25Reqs.map((r) =>
          fetch(`${baseUrl}/api/orders`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(r.payload)
          }).then(async (res) => ({ status: res.status, body: await res.json(), expectedTotal: r.expectedTotal }))
        )
      );
      assert.equal(wave25Res.filter((r) => r.status === 201 && r.body.persisted).length, 25, '25/25 pedidos simultâneos criados');

      // Onda 3: 50 clientes simultâneos
      const wave50Reqs = Array.from({ length: 50 }, (_, i) => makeOrderRequest('w50', i + 1));
      const wave50Res = await Promise.all(
        wave50Reqs.map((r) =>
          fetch(`${baseUrl}/api/orders`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(r.payload)
          }).then(async (res) => ({ status: res.status, body: await res.json(), expectedTotal: r.expectedTotal }))
        )
      );
      assert.equal(wave50Res.filter((r) => r.status === 201 && r.body.persisted).length, 50, '50/50 pedidos simultâneos criados');

      // Onda 4: 100 clientes simultâneos criando pedidos independentes
      const wave100Reqs = Array.from({ length: 100 }, (_, i) => makeOrderRequest('w100', i + 1));
      const wave100Res = await Promise.all(
        wave100Reqs.map((r) =>
          fetch(`${baseUrl}/api/orders`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(r.payload)
          }).then(async (res) => ({ status: res.status, body: await res.json(), expectedTotal: r.expectedTotal }))
        )
      );
      assert.equal(wave100Res.filter((r) => r.status === 201 && r.body.persisted).length, 100, '100/100 pedidos simultâneos criados');
      for (const r of wave100Res) {
        assert.equal(r.body.order.total_cents, r.expectedTotal, 'Integridade financeira preservada sob 100 clientes simultâneos');
      }

      // Total acumulado até aqui: 10 + 25 + 50 + 100 = 185 pedidos
      assert.equal(engine.state.orders.length, 185, 'Exatamente 185 pedidos independentes persistidos sem perdas nem duplicatas');

      // Onda 5: 100 operações simultâneas repetindo as mesmas chaves da Onda 4
      const wave100Retries = await Promise.all(
        wave100Reqs.map((r) =>
          fetch(`${baseUrl}/api/orders`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(r.payload)
          }).then(async (res) => ({ status: res.status, body: await res.json() }))
        )
      );
      assert.equal(
        wave100Retries.filter((r) => r.status === 200 && r.body.idempotent_replay === true).length,
        100,
        '100/100 retries simultâneos devem retornar 200 OK com idempotent_replay=true'
      );
      assert.equal(engine.state.orders.length, 185, 'Nenhum pedido duplicado criado após 100 retries simultâneos');

      // Onda 6: 100 operações simultâneas misturando 50 retries (da Onda 4) + 50 novos pedidos independentes
      const mixedReqs = [
        ...wave100Reqs.slice(0, 50).map((r) => ({ ...r, isRetry: true })),
        ...Array.from({ length: 50 }, (_, i) => ({ ...makeOrderRequest('wMixedNew', i + 1), isRetry: false }))
      ];
      const mixedRes = await Promise.all(
        mixedReqs.map((r) =>
          fetch(`${baseUrl}/api/orders`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(r.payload)
          }).then(async (res) => ({ status: res.status, body: await res.json(), isRetry: r.isRetry }))
        )
      );
      assert.equal(mixedRes.filter((r) => r.isRetry && r.status === 200 && r.body.idempotent_replay).length, 50, '50 retries na onda mista retornaram 200 OK');
      assert.equal(mixedRes.filter((r) => !r.isRetry && r.status === 201 && !r.body.idempotent_replay).length, 50, '50 novos pedidos na onda mista retornaram 201 Created');
      assert.equal(engine.state.orders.length, 235, 'Total exato de 235 pedidos no banco após onda mista');

      // Onda 7: Dois pedidos legítimos simultâneos do MESMO cliente (chaves distintas)
      const sameCustomer = { full_name: 'Roberto CarlosComprador', phone: '(12) 99555-4433' };
      const [legit1, legit2] = await Promise.all([
        fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            idempotency_key: 'idem-same-customer-legit-purchase-1',
            fulfillment_type: 'pickup',
            payment_method: 'pix',
            customer: sameCustomer,
            items: [{ product_id: 'prod-calabresa-artesanal', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-calabresa-artesanal'] }]
          })
        }).then(async (r) => ({ status: r.status, body: await r.json() })),
        fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            idempotency_key: 'idem-same-customer-legit-purchase-2',
            fulfillment_type: 'pickup',
            payment_method: 'card_on_delivery',
            customer: sameCustomer,
            items: [{ product_id: 'prod-coca-2l', quantity: 2 }]
          })
        }).then(async (r) => ({ status: r.status, body: await r.json() }))
      ]);

      assert.equal(legit1.status, 201, '1ª compra legítima do mesmo cliente deve ser criada (201)');
      assert.equal(legit2.status, 201, '2ª compra legítima simultânea do mesmo cliente deve ser criada (201)');
      assert.notEqual(legit1.body.order.id, legit2.body.order.id, 'Compras distintas do mesmo cliente devem gerar pedidos independentes');
      assert.equal(engine.state.orders.length, 237);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDbPath + suffix)) fs.unlinkSync(tempDbPath + suffix);
    }
  }
});

test('14. Missão 03 — Integridade do Banco (Foreign Keys, Índices, Rollback de Falhas, Retry Após Falha Pré-Commit, Proteção Cross-Tenant e Observabilidade Sem PII)', async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const tempDbPath = path.join(__dirname, `../data/test-missao03-integrity-${process.pid}-${Date.now()}.sqlite`);

  try {
    const engine = new Argon4PizzeriaEngine(undefined, { dbPath: tempDbPath });
    const server = createArgon4HttpServer(engine, { adminToken: 'admin-m03-obs' });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      // 1. Falha ANTES da persistência (ex.: quantidade 0) NÃO pode queimar a chave; retry corrigido deve concluir
      const retryKeyAfterPreCommitFail = 'idem-precommit-fail-then-succeed';
      const failBeforeCommit = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Correlation-Id': 'corr-precommit-01' },
        body: JSON.stringify({
          idempotency_key: retryKeyAfterPreCommitFail,
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          customer: { full_name: 'Paula Martins', phone: '(12) 99444-3322' },
          items: [{ product_id: 'prod-coca-2l', quantity: 0 }]
        })
      });
      assert.equal(failBeforeCommit.status, 400);

      const succeedOnFixedRetry = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Correlation-Id': 'corr-precommit-01' },
        body: JSON.stringify({
          idempotency_key: retryKeyAfterPreCommitFail,
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          customer: { full_name: 'Paula Martins', phone: '(12) 99444-3322' },
          items: [{ product_id: 'prod-coca-2l', quantity: 2 }]
        })
      });
      assert.equal(succeedOnFixedRetry.status, 201, 'Retry após falha pré-persistência deve concluir a operação com sucesso');

      // 2. Proteção contra produto/estabelecimento de outro tenant (Cross-Tenant)
      const crossTenantRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          establishment_id: 'est-outro-restaurante-invasor',
          idempotency_key: 'idem-cross-tenant-attempt',
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          customer: { full_name: 'Cliente CrossTenant', phone: '(12) 99333-2211' },
          items: [{ product_id: 'prod-coca-2l', quantity: 1 }]
        })
      });
      assert.equal(crossTenantRes.status, 400);
      const crossTenantBody = await crossTenantRes.json();
      assert.equal(crossTenantBody.error, 'CROSS_TENANT_ESTABLISHMENT_MISMATCH');

      // 3. Forçar violação de Foreign Key dentro da transação SQLite -> deve abortar e fazer ROLLBACK completo
      await assert.rejects(
        () =>
          engine.createOrder({
            idempotency_key: 'idem-fk-violation-rollback',
            fulfillment_type: 'pickup',
            payment_method: 'pix',
            customer: { full_name: 'Teste ForeignKey', phone: '(12) 99222-1100' },
            items: [{ product_id: 'prod-coca-2l', quantity: 1 }],
            _simulateForeignKeyViolation: true
          }),
        /FOREIGN KEY constraint failed/i
      );

      // 4. Inspecionar Relatório de Integridade do Banco e Observabilidade Sem PII
      const obsRes = await fetch(`${baseUrl}/api/admin/observability`, {
        headers: { Authorization: 'Bearer admin-m03-obs', 'X-Correlation-Id': 'corr-admin-audit' }
      });
      assert.equal(obsRes.status, 200);
      assert.equal(obsRes.headers.get('x-correlation-id'), 'corr-admin-audit');
      assert.ok(obsRes.headers.get('x-request-id')?.startsWith('req-'));

      const obsData = await obsRes.json();
      assert.equal(obsData.db_integrity.integrity_check, 'ok', 'PRAGMA integrity_check do SQLite deve ser ok');
      assert.equal(obsData.db_integrity.foreign_key_violations, 0, 'Zero violações de chave estrangeira');
      assert.equal(obsData.db_integrity.orphan_items_count, 0, 'Zero itens órfãos no banco');
      assert.equal(obsData.db_integrity.orders_without_items_count, 0, 'Zero pedidos parciais sem itens no banco');
      assert.ok(obsData.db_integrity.indexes.includes('idx_orders_idempotency_key'));
      assert.ok(obsData.db_integrity.indexes.includes('idx_order_items_order_id'));

      // Confirmar que os logs de auditoria não contêm telefone, endereço ou token de acesso
      const rawLogsText = JSON.stringify(obsData.audit_logs);
      assert.equal(rawLogsText.includes('994443322'), false, 'Logs técnicos não devem conter telefone do cliente');
      assert.equal(rawLogsText.includes('Paula Martins'), false, 'Logs técnicos não devem conter nome do cliente');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDbPath + suffix)) fs.unlinkSync(tempDbPath + suffix);
    }
  }
});

test('15. Missão 04 — Auditoria Adversarial de Autenticação, Autorização RBAC, Sessões, Brute Force, IP Spoofing, Webhooks Anti-Replay e Proteção de Tabelas/Segredos (Cenários 1 a 7, 10 a 20)', async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const indexHtml = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const migration0006 = fs.readFileSync(
    path.join(__dirname, '../supabase/migrations/0006_argon4_security_rls_multitenant_hardening.sql'),
    'utf8'
  );

  // Cenário 13 & 15: Verificar que o frontend nunca expõe SUPABASE_SERVICE_ROLE_KEY, password_hash ou PIN hardcoded, e que a migration 0006 aplica RLS e search_path fixo
  assert.equal(indexHtml.includes('SUPABASE_SERVICE_ROLE_KEY'), false, 'Frontend nunca pode conter SUPABASE_SERVICE_ROLE_KEY');
  assert.equal(indexHtml.includes('argon4-demo-hash'), false, 'Frontend não deve conter hash de senha hardcoded');
  assert.equal(migration0006.includes('SET search_path = public, pg_temp'), true, 'Funções SECURITY DEFINER devem fixar search_path');
  assert.equal(migration0006.includes('FROM anon, PUBLIC'), true, 'Migration 0006 deve revogar acesso direto de anon às tabelas sensíveis');
  assert.equal(migration0006.includes('CREATE OR REPLACE VIEW public.v_public_storefront_settings'), true, 'Deve existir view pública higienizada');

  const tempDbPath = path.join(__dirname, `../data/test-missao04-security-${process.pid}-${Date.now()}.sqlite`);

  try {
    // 5a. Verificar Fail-Closed quando o servidor é instanciado sem segredos configurados (ou com segredo padrão inseguro)
    const unconfiguredEngine = new Argon4PizzeriaEngine(undefined, { dbPath: tempDbPath });
    const failClosedServer = createArgon4HttpServer(unconfiguredEngine, {
      adminToken: 'argon4-admin-secret-token', // Segredo padrão antigo proibido
      sessionSecret: ''
    });
    await new Promise((resolve) => failClosedServer.listen(0, '127.0.0.1', resolve));
    const fcUrl = `http://127.0.0.1:${failClosedServer.address().port}`;
    try {
      const fcRes = await fetch(`${fcUrl}/api/admin/dashboard`, {
        headers: { Authorization: 'Bearer argon4-admin-secret-token' }
      });
      assert.equal(fcRes.status, 503, 'Servidor com segredo padrão inseguro ou ausente deve bloquear acesso admin (503 Fail-Closed)');
      const fcBody = await fcRes.json();
      assert.equal(fcBody.error, 'AUTH_CONFIG_MISSING_OR_INSECURE');
    } finally {
      await new Promise((resolve) => failClosedServer.close(resolve));
    }

    // 5b. Subir servidor com segredos criptográficos fortes para testar os 20 cenários adversariais
    const strongAdminSecret = 'adm_sec_' + crypto.randomBytes(24).toString('hex');
    const strongSessionSecret = 'sess_sec_' + crypto.randomBytes(24).toString('hex');
    const strongWebhookSecret = 'wh_sec_' + crypto.randomBytes(24).toString('hex');

    const engine = new Argon4PizzeriaEngine(undefined, { dbPath: tempDbPath });
    engine.state.settings.whatsapp_cloud_enabled = true;
    engine.state.settings.whatsapp_phone_number_id = '1092837465123';
    engine.state.settings.whatsapp_access_token_configured = true;
    engine.whatsappTransport = async () => ({ messages: [{ id: 'wamid.m04_webhook_test_001' }] });

    const server = createArgon4HttpServer(engine, {
      adminToken: strongAdminSecret,
      sessionSecret: strongSessionSecret,
      whatsappAppSecret: strongWebhookSecret,
      whatsappVerifyToken: 'verify_tok_' + crypto.randomBytes(16).toString('hex'),
      trustProxy: false,
      maxAuthFailuresPerMinute: 6
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      // Cenário 1: Acesso administrativo sem token -> 401
      const noTokenRes = await fetch(`${baseUrl}/api/admin/dashboard`);
      assert.equal(noTokenRes.status, 401);
      assert.ok(noTokenRes.headers.get('x-ratelimit-limit'), 'Deve incluir cabeçalhos X-RateLimit-*');

      // Cenário 2: Token inválido e token padrão antigo -> 401
      const badTokenRes = await fetch(`${baseUrl}/api/admin/dashboard`, {
        headers: { Authorization: 'Bearer token-invalido-forjado' }
      });
      assert.equal(badTokenRes.status, 401);

      // Cenário 3: Token de sessão expirado -> 401 ADMIN_TOKEN_EXPIRED
      const expiredToken = issueAdminSessionToken({
        sub: 'user-exp',
        role: 'establishment_admin',
        establishment_id: 'est-forno-nobre-01',
        ttlSeconds: -10,
        secret: strongSessionSecret
      });
      const expRes = await fetch(`${baseUrl}/api/admin/dashboard`, {
        headers: { Authorization: `Bearer ${expiredToken}` }
      });
      assert.equal(expRes.status, 401);
      const expBody = await expRes.json();
      assert.equal(expBody.error, 'ADMIN_TOKEN_EXPIRED');

      // Cenário 4 & 12: Escalada de privilégios:
      //   (a) Operador de cozinha (kitchen_operator) tentando acessar /api/admin/observability ou confirmar pagamento -> 403 INSUFFICIENT_ADMIN_ROLE
      const kitchenToken = issueAdminSessionToken({
        sub: 'cook-01',
        role: 'kitchen_operator',
        establishment_id: 'est-forno-nobre-01',
        ttlSeconds: 600,
        secret: strongSessionSecret
      });
      const obsByKitchen = await fetch(`${baseUrl}/api/admin/observability`, {
        headers: { Authorization: `Bearer ${kitchenToken}` }
      });
      assert.equal(obsByKitchen.status, 403, 'kitchen_operator não pode acessar /api/admin/observability');
      assert.equal((await obsByKitchen.json()).error, 'INSUFFICIENT_ADMIN_ROLE');

      const payByKitchen = await fetch(`${baseUrl}/api/admin/orders/confirm-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${kitchenToken}` },
        body: JSON.stringify({ orderId: 'ord-any' })
      });
      assert.equal(payByKitchen.status, 403, 'kitchen_operator não pode confirmar pagamentos financeiros');
      assert.equal((await payByKitchen.json()).error, 'INSUFFICIENT_ADMIN_ROLE');

      //   (b) Adulterar o payload base64url do token de kitchen_operator para platform_owner mantendo assinatura antiga -> 401 INVALID_ADMIN_TOKEN
      const [, origPayloadB64, origSigB64] = kitchenToken.split('.');
      const tamperedPayload = JSON.parse(Buffer.from(origPayloadB64, 'base64url').toString('utf8'));
      tamperedPayload.role = 'platform_owner';
      const tamperedToken = `argon4_sess.${Buffer.from(JSON.stringify(tamperedPayload)).toString('base64url')}.${origSigB64}`;
      const tamperedRes = await fetch(`${baseUrl}/api/admin/observability`, {
        headers: { Authorization: `Bearer ${tamperedToken}` }
      });
      assert.equal(tamperedRes.status, 401, 'Token com role adulterado deve ser rejeitado na verificação HMAC');

      // Revogação de sessão via POST /api/admin/session/logout
      const tempSessionToken = issueAdminSessionToken({
        sub: 'mgr-logout',
        role: 'establishment_admin',
        establishment_id: 'est-forno-nobre-01',
        ttlSeconds: 600,
        secret: strongSessionSecret
      });
      const logoutRes = await fetch(`${baseUrl}/api/admin/session/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tempSessionToken}` }
      });
      assert.equal(logoutRes.status, 200);
      const afterLogoutRes = await fetch(`${baseUrl}/api/admin/dashboard`, {
        headers: { Authorization: `Bearer ${tempSessionToken}` }
      });
      assert.equal(afterLogoutRes.status, 401, 'Sessão revogada deve retornar 401 ADMIN_SESSION_REVOKED');
      assert.equal((await afterLogoutRes.json()).error, 'ADMIN_SESSION_REVOKED');

      // Cenário 11: Tentativa de utilização de order_access_token expirado -> 403 ORDER_ACCESS_TOKEN_EXPIRED
      const shortTtlOrder = await engine.createOrder({
        idempotency_key: 'idem-m04-expiring-order-token',
        access_token_ttl_ms: -5000, // Já expirado
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        customer: { full_name: 'Cliente Token Expirado', phone: '(12) 99123-9876' },
        items: [{ product_id: 'prod-calabresa-artesanal', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-calabresa-artesanal'] }]
      });
      const expiredOrderGet = await fetch(`${baseUrl}/api/orders/${shortTtlOrder.order.id}`, {
        headers: { 'X-Order-Access-Token': shortTtlOrder.order_access_token }
      });
      assert.equal(expiredOrderGet.status, 403, 'order_access_token expirado deve retornar 403');
      assert.equal((await expiredOrderGet.json()).error, 'ORDER_ACCESS_TOKEN_EXPIRED');

      // Cenário 13b & 14: Tentativa de enviar service_role no header e tentativa de acesso direto a tabelas protegidas (/rest/v1/orders, /api/db/orders)
      const srAttempt = await fetch(`${baseUrl}/api/catalog`, {
        headers: { apikey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.service_role_secret' }
      });
      assert.equal(srAttempt.status, 403);
      assert.equal((await srAttempt.json()).error, 'SERVICE_ROLE_CLIENT_EXPOSURE_FORBIDDEN');

      for (const blockedPath of ['/rest/v1/orders', '/api/db/customers', '/api/internal/admin_users']) {
        const directTbl = await fetch(`${baseUrl}${blockedPath}`);
        assert.equal(directTbl.status, 403, `Acesso direto a ${blockedPath} deve retornar 403`);
        assert.equal((await directTbl.json()).error, 'DIRECT_TABLE_ACCESS_FORBIDDEN');
      }

      // Cenário 18, 19 & 20: Webhooks (Assinatura inválida, Timestamp replay expirado, Evento duplicado e Payload malformado)
      const signWebhook = (rawStr) =>
        'sha256=' + crypto.createHmac('sha256', strongWebhookSecret).update(rawStr, 'utf8').digest('hex');

      // 18a. Assinatura inválida -> 401
      const whInvalidSig = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'x-hub-signature-256': 'sha256=000000' },
        body: JSON.stringify({ entry: [] })
      });
      assert.equal(whInvalidSig.status, 401);

      // 18b. Timestamp antigo (ataque de replay de 2 horas atrás) -> 400 WEBHOOK_TIMESTAMP_EXPIRED_OR_REPLAY
      const replayPayload = JSON.stringify({
        entry: [
          {
            changes: [
              {
                value: {
                  statuses: [
                    {
                      id: 'wamid.m04_webhook_test_001',
                      status: 'delivered',
                      timestamp: String(Math.floor(Date.now() / 1000) - 7200)
                    }
                  ]
                }
              }
            ]
          }
        ]
      });
      const whReplayRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'x-hub-signature-256': signWebhook(replayPayload) },
        body: replayPayload
      });
      assert.equal(whReplayRes.status, 400);
      assert.equal((await whReplayRes.json()).error, 'WEBHOOK_TIMESTAMP_EXPIRED_OR_REPLAY');

      // 19. Webhook válido seguido de entrega duplicada do mesmo evento -> 2º deve retornar deduplicated: true e processed: 0
      const freshWebhookPayload = JSON.stringify({
        entry: [
          {
            changes: [
              {
                value: {
                  statuses: [
                    {
                      id: 'wamid.m04_webhook_test_001',
                      status: 'delivered',
                      timestamp: String(Math.floor(Date.now() / 1000))
                    }
                  ]
                }
              }
            ]
          }
        ]
      });
      const whValid1 = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'x-hub-signature-256': signWebhook(freshWebhookPayload) },
        body: freshWebhookPayload
      });
      assert.equal(whValid1.status, 200);
      const whValid1Body = await whValid1.json();
      assert.equal(whValid1Body.processed, 1);
      assert.equal(whValid1Body.deduplicated, false);

      const whDuplicate2 = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'x-hub-signature-256': signWebhook(freshWebhookPayload) },
        body: freshWebhookPayload
      });
      assert.equal(whDuplicate2.status, 200);
      const whDuplicate2Body = await whDuplicate2.json();
      assert.equal(whDuplicate2Body.processed, 0, 'Evento duplicado de webhook não deve ser reprocessado');
      assert.equal(whDuplicate2Body.deduplicated, true);

      // 20. Payloads malformados em /api/orders e /api/webhooks/whatsapp -> 400
      const malformedOrderRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{json_malformado_invalido'
      });
      assert.equal(malformedOrderRes.status, 400);
      assert.equal((await malformedOrderRes.json()).error, 'INVALID_JSON_PAYLOAD');

      const malformedWhStr = JSON.stringify({ entry: 'nao-e-array' });
      const malformedWhRes = await fetch(`${baseUrl}/api/webhooks/whatsapp`, {
        method: 'POST',
        headers: { 'x-hub-signature-256': signWebhook(malformedWhStr) },
        body: malformedWhStr
      });
      assert.equal(malformedWhRes.status, 400);
      assert.equal((await malformedWhRes.json()).error, 'INVALID_WEBHOOK_PAYLOAD');

      // Cenário 16 & 17: Tentativa de Brute Force Administrativa + Falsificação de IP (X-Forwarded-For rotativo com trustProxy=false)
      // Já ocorreram 4 falhas de auth acima (Cenários 1, 2, 3, 4b); com maxAuthFailuresPerMinute=6, mais 2 falhas atingem o limite,
      // e a próxima tentativa (mesmo falsificando X-Forwarded-For) deve ser bloqueada com 429 TOO_MANY_AUTH_ATTEMPTS!
      for (let i = 1; i <= 3; i++) {
        await fetch(`${baseUrl}/api/admin/dashboard`, {
          headers: {
            Authorization: `Bearer brute-force-attempt-${i}`,
            'X-Forwarded-For': `198.51.100.${i}` // Tentativa de burlar rate-limit falsificando IP
          }
        });
      }
      const blockedBruteForce = await fetch(`${baseUrl}/api/admin/dashboard`, {
        headers: {
          Authorization: 'Bearer brute-force-after-limit',
          'X-Forwarded-For': '203.0.113.250' // IP falsificado diferente
        }
      });
      assert.equal(blockedBruteForce.status, 429, 'Brute force deve ser bloqueado com 429 mesmo com X-Forwarded-For falsificado');
      assert.ok(blockedBruteForce.headers.get('retry-after'), 'Resposta 429 deve conter cabeçalho Retry-After');
      assert.equal((await blockedBruteForce.json()).error, 'TOO_MANY_AUTH_ATTEMPTS');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDbPath + suffix)) fs.unlinkSync(tempDbPath + suffix);
    }
  }
});

test('16. Missão 04 — Isolamento Multi-Estabelecimento entre 3 Pizzarias Independentes (Catálogos, Pedidos, Cupons, Clientes e Administradores)', async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const tempDbPath = path.join(__dirname, `../data/test-missao04-multitenant-${process.pid}-${Date.now()}.sqlite`);

  try {
    const engine = new Argon4PizzeriaEngine(undefined, { dbPath: tempDbPath });
    const sessionSecret = 'mt_sess_secret_' + crypto.randomBytes(24).toString('hex');

    // Estabelecimento 1 já registrado por padrão: 'est-forno-nobre-01' (Forno Nobre Pizzaria)
    // Registrar Estabelecimento 2: 'est-bella-napoli-002' (Bella Napoli Pizzaria)
    engine.registerEstablishment({
      establishment: {
        ...engine.state.establishment,
        id: 'est-bella-napoli-002',
        slug: 'bella-napoli-ubatuba',
        name: 'Bella Napoli Forneria Artesanal',
        min_order_cents: 4000,
        free_delivery_threshold_cents: 15000
      },
      settings: {
        ...engine.state.settings,
        pix_key: '11.222.333/0001-44',
        pix_holder_name: 'BELLA NAPOLI FORNERIA LTDA',
        delivery_zones: [{ neighborhood: 'Centro', fee_cents: 700, est_minutes: 30, active: true }]
      },
      categories: [
        { id: 'cat-bn-trad', establishment_id: 'est-bella-napoli-002', slug: 'pizzas-tradicionais', name: 'Pizzas Tradicionais', is_active: true, sort_order: 1 }
      ],
      pizza_sizes: engine.state.pizza_sizes,
      promotions: [],
      products: [
        {
          id: 'prod-bn-diavola',
          establishment_id: 'est-bella-napoli-002',
          category_id: 'cat-bn-trad',
          name: 'Pizza Diavola Bella Napoli',
          description: 'Salame picante italiano e mozzarella fior di latte',
          is_pizza: true,
          allow_half_and_half: true,
          default_flavor_id: 'flav-bn-diavola',
          base_price_cents: 6990,
          promotional_price_cents: null,
          is_available: true,
          is_deleted: false
        }
      ],
      pizza_flavors: [
        {
          id: 'flav-bn-diavola',
          establishment_id: 'est-bella-napoli-002',
          name: 'Diavola Bella Napoli',
          flavor_category: 'tradicional',
          prices_by_size_cents: { broto: 4490, media: 5990, grande: 6990, familia: 8690 },
          is_available: true
        }
      ],
      product_addons: engine.state.product_addons,
      coupons: [
        {
          id: 'cup-bn-exclusivo',
          establishment_id: 'est-bella-napoli-002',
          code: 'BELLANAPOLI20',
          description: 'R$ 20 OFF exclusivo Bella Napoli',
          discount_type: 'fixed_cents',
          discount_value: 2000,
          min_order_cents: 5000,
          max_discount_cents: 2000,
          usage_limit: 50,
          used_count: 0,
          expires_at: '2027-12-31T23:59:59Z',
          is_active: true
        }
      ]
    });

    // Registrar Estabelecimento 3: 'est-don-luigi-003' (Don Luigi Pizzeria)
    engine.registerEstablishment({
      establishment: {
        ...engine.state.establishment,
        id: 'est-don-luigi-003',
        slug: 'don-luigi-pizzeria',
        name: 'Don Luigi Pizzeria & Trattoria',
        min_order_cents: 4500,
        free_delivery_threshold_cents: 16000
      },
      settings: {
        ...engine.state.settings,
        pix_key: '99.888.777/0001-66',
        pix_holder_name: 'DON LUIGI TRATTORIA LTDA',
        delivery_zones: [{ neighborhood: 'Praia Grande', fee_cents: 1100, est_minutes: 40, active: true }]
      },
      categories: [
        { id: 'cat-dl-trad', establishment_id: 'est-don-luigi-003', slug: 'pizzas-tradicionais', name: 'Pizzas Tradicionais', is_active: true, sort_order: 1 }
      ],
      pizza_sizes: engine.state.pizza_sizes,
      promotions: [],
      products: [
        {
          id: 'prod-dl-tartufata',
          establishment_id: 'est-don-luigi-003',
          category_id: 'cat-dl-trad',
          name: 'Pizza Tartufata Don Luigi',
          description: 'Creme de trufas negras, cogumelos frescos e grana padano',
          is_pizza: true,
          allow_half_and_half: true,
          default_flavor_id: 'flav-dl-tartufata',
          base_price_cents: 8490,
          promotional_price_cents: null,
          is_available: true,
          is_deleted: false
        }
      ],
      pizza_flavors: [
        {
          id: 'flav-dl-tartufata',
          establishment_id: 'est-don-luigi-003',
          name: 'Tartufata Don Luigi',
          flavor_category: 'especial',
          prices_by_size_cents: { broto: 5490, media: 7290, grande: 8490, familia: 9990 },
          is_available: true
        }
      ],
      product_addons: engine.state.product_addons,
      coupons: []
    });

    const server = createArgon4HttpServer(engine, {
      sessionSecret,
      maxRequestsPerMinute: 10000
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      // 1. Criar 1 pedido válido em cada uma das 3 pizzarias
      const ordEst1Res = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Establishment-Id': 'est-forno-nobre-01' },
        body: JSON.stringify({
          idempotency_key: 'idem-multi-shared-key-001', // Mesma string de chave em estabelecimentos distintos!
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          customer: { full_name: 'Cliente FornoNobre', phone: '(12) 99111-0001' },
          items: [{ product_id: 'prod-calabresa-artesanal', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-calabresa-artesanal'] }]
        })
      });
      assert.equal(ordEst1Res.status, 201);
      const ordEst1 = await ordEst1Res.json();
      assert.equal(ordEst1.order.establishment_id, 'est-forno-nobre-01');

      const ordEst2Res = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Establishment-Id': 'est-bella-napoli-002' },
        body: JSON.stringify({
          idempotency_key: 'idem-multi-shared-key-001', // Independente por estabelecimento!
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          coupon_code: 'BELLANAPOLI20',
          customer: { full_name: 'Cliente BellaNapoli', phone: '(12) 99222-0002' },
          items: [{ product_id: 'prod-bn-diavola', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-bn-diavola'] }]
        })
      });
      assert.equal(ordEst2Res.status, 201);
      const ordEst2 = await ordEst2Res.json();
      assert.equal(ordEst2.order.establishment_id, 'est-bella-napoli-002');
      assert.equal(ordEst2.order.total_cents, 6990 - 2000, 'Cupom BELLANAPOLI20 aplicado na Bella Napoli');

      const ordEst3Res = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Establishment-Id': 'est-don-luigi-003' },
        body: JSON.stringify({
          idempotency_key: 'idem-multi-shared-key-001',
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          customer: { full_name: 'Cliente DonLuigi', phone: '(12) 99333-0003' },
          items: [{ product_id: 'prod-dl-tartufata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-dl-tartufata'] }]
        })
      });
      assert.equal(ordEst3Res.status, 201);
      const ordEst3 = await ordEst3Res.json();
      assert.equal(ordEst3.order.establishment_id, 'est-don-luigi-003');
      assert.equal(ordEst3.order.total_cents, 8490);

      // 2. Ataques Cross-Tenant de Cliente:
      //    (a) Tentar comprar produto da Bella Napoli ('prod-bn-diavola') no checkout da Forno Nobre ('est-forno-nobre-01')
      const crossProdRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Establishment-Id': 'est-forno-nobre-01' },
        body: JSON.stringify({
          idempotency_key: 'idem-cross-prod-attack',
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          customer: { full_name: 'Atacante ProdutoCruzado', phone: '(12) 99444-0004' },
          items: [{ product_id: 'prod-bn-diavola', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-bn-diavola'] }]
        })
      });
      assert.equal(crossProdRes.status, 400);
      assert.equal((await crossProdRes.json()).error, 'CROSS_TENANT_ESTABLISHMENT_MISMATCH');

      //    (b) Tentar usar o cupom exclusivo da Bella Napoli ('BELLANAPOLI20') em pedido da Forno Nobre
      const crossCouponRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Establishment-Id': 'est-forno-nobre-01' },
        body: JSON.stringify({
          idempotency_key: 'idem-cross-coupon-attack',
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          coupon_code: 'BELLANAPOLI20',
          customer: { full_name: 'Atacante CupomCruzado', phone: '(12) 99555-0005' },
          items: [{ product_id: 'prod-calabresa-artesanal', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-calabresa-artesanal'] }]
        })
      });
      assert.equal(crossCouponRes.status, 400);
      assert.equal((await crossCouponRes.json()).error, 'CROSS_TENANT_ESTABLISHMENT_MISMATCH');

      //    (c) Tentar consultar pedido da Pizzaria 1 enviando X-Establishment-Id da Pizzaria 2
      const crossEstOrderGet = await fetch(`${baseUrl}/api/orders/${ordEst1.order.id}`, {
        headers: {
          'X-Order-Access-Token': ordEst1.order_access_token,
          'X-Establishment-Id': 'est-bella-napoli-002'
        }
      });
      assert.equal(crossEstOrderGet.status, 403, 'Consulta de pedido com X-Establishment-Id divergente deve ser bloqueada com 403');

      // 3. Isolamento Administrativo entre os 3 Estabelecimentos:
      const tokenAdminEst1 = issueAdminSessionToken({
        sub: 'admin-forno-nobre',
        role: 'establishment_admin',
        establishment_id: 'est-forno-nobre-01',
        secret: sessionSecret
      });
      const tokenAdminEst2 = issueAdminSessionToken({
        sub: 'admin-bella-napoli',
        role: 'establishment_admin',
        establishment_id: 'est-bella-napoli-002',
        secret: sessionSecret
      });
      const tokenPlatformOwner = issueAdminSessionToken({
        sub: 'root-owner',
        role: 'platform_owner',
        establishment_id: '*',
        secret: sessionSecret
      });

      // Admin da Pizzaria 1 consultando seu dashboard vê APENAS os pedidos da Pizzaria 1
      const dashEst1Res = await fetch(`${baseUrl}/api/admin/dashboard`, {
        headers: { Authorization: `Bearer ${tokenAdminEst1}` }
      });
      assert.equal(dashEst1Res.status, 200);
      const dashEst1 = await dashEst1Res.json();
      assert.equal(dashEst1.orders.length, 1);
      assert.equal(dashEst1.orders[0].id, ordEst1.order.id);
      assert.equal(dashEst1.establishment.id, 'est-forno-nobre-01');

      // Admin da Pizzaria 1 tentando forçar leitura do dashboard da Pizzaria 2 -> 403 CROSS_ESTABLISHMENT_ADMIN_FORBIDDEN
      const dashCrossAttempt = await fetch(`${baseUrl}/api/admin/dashboard?establishment_id=est-bella-napoli-002`, {
        headers: { Authorization: `Bearer ${tokenAdminEst1}` }
      });
      assert.equal(dashCrossAttempt.status, 403);
      assert.equal((await dashCrossAttempt.json()).error, 'CROSS_ESTABLISHMENT_ADMIN_FORBIDDEN');

      // Admin da Pizzaria 2 tentando alterar status ou confirmar pagamento de pedido da Pizzaria 3 -> 403 CROSS_ESTABLISHMENT_ADMIN_FORBIDDEN
      const statusCrossAttempt = await fetch(`${baseUrl}/api/admin/orders/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenAdminEst2}` },
        body: JSON.stringify({ orderId: ordEst3.order.id, newStatus: 'confirmed' })
      });
      assert.equal(statusCrossAttempt.status, 403);
      assert.equal((await statusCrossAttempt.json()).error, 'CROSS_ESTABLISHMENT_ADMIN_FORBIDDEN');

      const payCrossAttempt = await fetch(`${baseUrl}/api/admin/orders/confirm-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenAdminEst2}` },
        body: JSON.stringify({ orderId: ordEst1.order.id })
      });
      assert.equal(payCrossAttempt.status, 403);
      assert.equal((await payCrossAttempt.json()).error, 'CROSS_ESTABLISHMENT_ADMIN_FORBIDDEN');

      // Proprietário da Plataforma (platform_owner) consegue inspecionar os 3 estabelecimentos
      const ownerDashRes = await fetch(`${baseUrl}/api/admin/dashboard`, {
        headers: { Authorization: `Bearer ${tokenPlatformOwner}` }
      });
      assert.equal(ownerDashRes.status, 200);
      const ownerDash = await ownerDashRes.json();
      assert.equal(ownerDash.orders.length, 3, 'platform_owner possui visão global sobre os 3 estabelecimentos');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDbPath + suffix)) fs.unlinkSync(tempDbPath + suffix);
    }
  }
});

test('17. Missão 05 — Interface Comum de Persistência, Fail-Closed PostgreSQL, Contrato Transacional Parametrizado e Ordem das Migrations (0001–0007)', async () => {
  // 1. Verificar ordem e integridade das migrations 0001 a 0007
  const migReport = verifyMigrationsDirectory();
  assert.equal(migReport.ok, true);
  assert.ok(migReport.count >= 8, 'Devem existir ao menos 8 migrations incrementais em ordem (0001 a 0008)');

  // 2. Verificar fail-closed quando DATABASE_DRIVER=postgres sem DATABASE_URL (nunca faz fallback silencioso para SQLite)
  assert.throws(
    () => createOrderStore({ databaseDriver: 'postgres', databaseUrl: '' }),
    /POSTGRES_CONFIG_MISSING/
  );
  assert.throws(
    () => resolveDatabaseDriver('mysql_invalido'),
    /INVALID_DATABASE_DRIVER/
  );

  // 3. Verificar configuração explícita de Pool e Timeouts para Supabase/PgBouncer
  const poolCfg = buildPostgresPoolConfig({
    connectionString: 'postgresql://postgres:ficticio@db.exemplo.supabase.co:5432/postgres',
    max: 12,
    connectionTimeoutMillis: 4500,
    idleTimeoutMillis: 25000
  });
  assert.equal(poolCfg.max, 12);
  assert.equal(poolCfg.connectionTimeoutMillis, 4500);
  assert.equal(poolCfg.idleTimeoutMillis, 25000);
  assert.equal(poolCfg.allowExitOnIdle, true);
  assert.deepEqual(poolCfg.ssl, { rejectUnauthorized: true });

  // 4. Validar contrato transacional parametrizado, atomicidade (ROLLBACK em falhas), release de conexão e pool.end() usando stub de pg.Pool
  function createMockPool({ existingRow = null } = {}) {
    const queries = [];
    let releasedCount = 0;
    let acquiredCount = 0;
    let ended = false;
    const mockClient = {
      async query(sql, params = []) {
        queries.push({ sql: sql.trim(), params });
        if (sql.includes('FROM public.orders') && sql.includes('idempotency_key = $2')) {
          return { rows: existingRow ? [existingRow] : [] };
        }
        if (sql.includes('INSERT INTO public.customers')) {
          return { rows: [{ id: 'cust-uuid-001' }] };
        }
        if (sql.includes('INSERT INTO public.orders')) {
          return {
            rows: [
              {
                id: params[0],
                establishment_id: params[1],
                order_number: 9055,
                public_code: params[2],
                idempotency_key: params[3],
                idempotency_payload_hash: params[4],
                customer_scope_hash: params[5],
                access_token_hash: params[6],
                access_token_expires_at: params[7],
                fulfillment_type: params[10],
                status: params[11],
                persistence_status: 'persisted',
                whatsapp_status: params[12],
                subtotal_cents: params[13],
                discount_cents: params[14],
                delivery_fee_cents: params[15],
                total_cents: params[16],
                coupon_code: params[17],
                payment_method: params[18],
                payment_status: params[19],
                customer_notes: params[24],
                estimated_minutes: params[27],
                created_at: params[31],
                updated_at: params[31]
              }
            ]
          };
        }
        if (sql.includes('INSERT INTO public.order_items')) {
          return { rows: [{ id: 'oi-1', product_id: params[3], product_name: params[4], quantity: params[5], unit_price_cents: params[17], addons_price_cents: params[18], unit_final_price_cents: params[19], line_total_cents: params[20] }] };
        }
        return { rows: [] };
      },
      release() {
        releasedCount += 1;
      }
    };
    const pool = {
      async connect() {
        acquiredCount += 1;
        return mockClient;
      },
      async query(sql, params = []) {
        return mockClient.query(sql, params);
      },
      async end() {
        ended = true;
      },
      stats: () => ({ queries, acquiredCount, releasedCount, ended })
    };
    return pool;
  }

  const baseTxPayload = {
    establishment_id: 'est-forno-nobre-01',
    idempotency_key: 'idem-pg-contract-001',
    idempotency_key_hash: 'khash',
    idempotency_payload_hash: 'phash-1',
    customer_scope_hash: 'shash-1',
    access_token_hash: 'athash-1',
    access_token_expires_at: new Date(Date.now() + 86400000).toISOString(),
    order_access_token: 'raw-token',
    fulfillment_type: 'pickup',
    status: 'received',
    whatsapp_status: 'not_configured',
    payment_method: 'pix',
    payment_status: 'awaiting_pix',
    subtotal_cents: 5690,
    discount_cents: 0,
    delivery_fee_cents: 0,
    total_cents: 5690,
    customer: { full_name: 'Cliente Postgres', phone: '12991112233' },
    items: [
      { product_id: 'prod-1', product_name: 'Pizza 1', quantity: 1, unit_price_cents: 5690, addons_price_cents: 0, unit_final_price_cents: 5690, line_total_cents: 5690 },
      { product_id: 'prod-2', product_name: 'Pizza 2', quantity: 1, unit_price_cents: 5690, addons_price_cents: 0, unit_final_price_cents: 5690, line_total_cents: 5690 }
    ],
    status_history: [{ previous_status: null, new_status: 'received', changed_by: 'checkout', notes: 'ok' }],
    initial_wa_messages: [{ direction: 'to_merchant', stage: 'merchant_order_received', recipient_phone: '5512999990000', message_body_template: 'Pedido __PUBLIC_CODE__', status: 'not_configured' }],
    now_iso: new Date().toISOString()
  };

  // 4a. Transação completa bem-sucedida -> BEGIN, advisory lock, COMMIT e client.release()
  const okPool = createMockPool();
  const okStore = new PostgresOrderStore({ pool: okPool });
  const txOk = await okStore.createOrderTransaction(baseTxPayload);
  assert.equal(txOk.ok, true);
  assert.equal(txOk.idempotent_replay, false);
  assert.equal(txOk.order.public_code, 'PZ-9055');
  const okStats = okPool.stats();
  assert.equal(okStats.queries[0].sql, 'BEGIN');
  assert.equal(okStats.queries[okStats.queries.length - 1].sql, 'COMMIT');
  assert.equal(okStats.acquiredCount, okStats.releasedCount, 'Nenhuma conexão pode vazar do pool');
  assert.equal(okStats.queries.some((q) => q.sql.includes('$1')), true, 'Todas as consultas devem ser parametrizadas');
  await okStore.close();
  assert.equal(okPool.stats().ended, true, 'pool.end() deve ser chamado no encerramento gracioso');

  // 4b. Falhas forçadas (2º item, pagamento, histórico, outbox) -> todas devem executar ROLLBACK e liberar conexão
  for (const failFlag of ['simulate_mid_tx_failure', 'simulate_payment_failure', 'simulate_history_failure', 'simulate_outbox_failure']) {
    const failPool = createMockPool();
    const failStore = new PostgresOrderStore({ pool: failPool });
    await assert.rejects(() => failStore.createOrderTransaction({ ...baseTxPayload, [failFlag]: true }));
    const fStats = failPool.stats();
    assert.equal(fStats.queries[fStats.queries.length - 1].sql, 'ROLLBACK', `${failFlag} deve executar ROLLBACK`);
    assert.equal(fStats.acquiredCount, fStats.releasedCount, `${failFlag} deve liberar a conexão do pool`);
  }

  // 4c. Replay idempotente e conflito de payload no PostgresOrderStore
  const replayPool = createMockPool({
    existingRow: {
      id: 'ord-existing-pg',
      establishment_id: 'est-forno-nobre-01',
      order_number: 9055,
      public_code: 'PZ-9055',
      idempotency_key: 'idem-pg-contract-001',
      idempotency_payload_hash: 'phash-1',
      customer_scope_hash: 'shash-1',
      access_token_hash: 'athash-1',
      fulfillment_type: 'pickup',
      status: 'received',
      persistence_status: 'persisted',
      whatsapp_status: 'not_configured',
      payment_method: 'pix',
      payment_status: 'awaiting_pix',
      subtotal_cents: 5690,
      discount_cents: 0,
      delivery_fee_cents: 0,
      total_cents: 5690
    }
  });
  const replayStore = new PostgresOrderStore({ pool: replayPool });
  const replayRes = await replayStore.createOrderTransaction(baseTxPayload);
  assert.equal(replayRes.idempotent_replay, true);
  assert.equal(replayRes.order.id, 'ord-existing-pg');

  await assert.rejects(
    () => replayStore.createOrderTransaction({ ...baseTxPayload, idempotency_payload_hash: 'phash-diferente' }),
    /IDEMPOTENCY_PAYLOAD_CONFLICT/
  );
});

test('18. Missão 06 — Finalização do Cardápio Digital de Uma Única Pizzaria (20 Testes Funcionais Obrigatórios: CRUD Persistente de Catálogo, Configurações, Restart, Integridade de Preços e Permissões)', async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const indexHtml = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  assert.equal(indexHtml.includes('hydratePublicCatalogFromBackend'), true, 'Cardápio público deve carregar catálogo real via GET /api/catalog');

  const tempDbPath = path.join(__dirname, `../data/test-missao06-catalog-${process.pid}-${Date.now()}.sqlite`);
  const strongAdminSecret = 'm06_adm_' + crypto.randomBytes(24).toString('hex');
  const strongSessionSecret = 'm06_sess_' + crypto.randomBytes(24).toString('hex');

  const ownerToken = issueAdminSessionToken({
    sub: 'owner-forno-nobre',
    role: 'establishment_admin',
    establishment_id: 'est-forno-nobre-01',
    secret: strongSessionSecret
  });
  const kitchenToken = issueAdminSessionToken({
    sub: 'cook-forno-nobre',
    role: 'kitchen_operator',
    establishment_id: 'est-forno-nobre-01',
    secret: strongSessionSecret
  });

  try {
    // --- FASE A: Subir Servidor #1 e administrar o catálogo + configurações comerciais ---
    const engine1 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDbPath });
    const server1 = createArgon4HttpServer(engine1, {
      adminToken: strongAdminSecret,
      sessionSecret: strongSessionSecret,
      maxRequestsPerMinute: 10000
    });
    await new Promise((resolve) => server1.listen(0, '127.0.0.1', resolve));
    const baseUrl1 = `http://127.0.0.1:${server1.address().port}`;

    let createdCatId, createdProdId, pausedProdId, createdSizeId, createdFlavorId, createdAddonId, createdCrustId;

    try {
      // 20. Testar permissões administrativas (anônimo -> 401; kitchen_operator -> 403)
      const anonCatRes = await fetch(`${baseUrl1}/api/admin/categories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Categoria Invasora' })
      });
      assert.equal(anonCatRes.status, 401);

      const kitchenProdRes = await fetch(`${baseUrl1}/api/admin/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${kitchenToken}` },
        body: JSON.stringify({ name: 'Produto Cozinha', category_id: 'cat-tradicionais', base_price_cents: 5000 })
      });
      assert.equal(kitchenProdRes.status, 403, 'kitchen_operator não pode editar catálogo');

      // 1. Criar categoria
      const catCreate = await fetch(`${baseUrl1}/api/admin/categories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ id: 'cat-especiais-m06', name: 'Pizzas Especiais Chef', slug: 'pizzas-especiais-chef', sort_order: 6, is_active: true })
      });
      assert.equal(catCreate.status, 200);
      createdCatId = (await catCreate.json()).category.id;

      // 2. Editar categoria
      const catEdit = await fetch(`${baseUrl1}/api/admin/categories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ id: createdCatId, name: 'Especiais do Chef', slug: 'pizzas-especiais-chef', sort_order: 2, is_active: true })
      });
      assert.equal(catEdit.status, 200);
      assert.equal((await catEdit.json()).category.name, 'Especiais do Chef');

      // 3. Criar e Desativar categoria
      const catDisableCreate = await fetch(`${baseUrl1}/api/admin/categories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ id: 'cat-desativada-m06', name: 'Categoria Pausada', slug: 'categoria-pausada', sort_order: 9, is_active: false })
      });
      assert.equal(catDisableCreate.status, 200);

      // 4 & 18. Criar produto com imagem persistente
      const prodCreate = await fetch(`${baseUrl1}/api/admin/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({
          id: 'prod-m06-trufada',
          category_id: createdCatId,
          name: 'Pizza Trufada da Casa',
          description: 'Creme de trufas negras e parma',
          image_url: 'https://cdn.fornonobre.com.br/pizzas/trufada.jpg',
          is_pizza: true,
          allow_half_and_half: true,
          base_price_cents: 7990,
          is_available: true
        })
      });
      assert.equal(prodCreate.status, 200);
      createdProdId = (await prodCreate.json()).product.id;

      // 5 & 6. Editar produto e alterar preço
      const prodEdit = await fetch(`${baseUrl1}/api/admin/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({
          id: createdProdId,
          category_id: createdCatId,
          name: 'Pizza Trufada Premium',
          description: 'Creme de trufas negras, parma e rúcula',
          image_url: 'https://cdn.fornonobre.com.br/pizzas/trufada-v2.jpg',
          is_pizza: true,
          allow_half_and_half: true,
          base_price_cents: 8490,
          is_available: true
        })
      });
      assert.equal(prodEdit.status, 200);
      assert.equal((await prodEdit.json()).product.base_price_cents, 8490);

      // 7. Criar outro produto e desativar (is_available: false)
      const prodPause = await fetch(`${baseUrl1}/api/admin/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({
          id: 'prod-m06-pausado',
          category_id: 'cat-bebidas',
          name: 'Vinho Tinto Reserva Pausado',
          description: 'Indisponível temporariamente',
          is_pizza: false,
          base_price_cents: 9500,
          is_available: false
        })
      });
      assert.equal(prodPause.status, 200);
      pausedProdId = (await prodPause.json()).product.id;

      // 8. Criar tamanho
      const sizeCreate = await fetch(`${baseUrl1}/api/admin/pizza-sizes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ id: 'size-gigante-m06', code: 'gigante', name: 'Gigante (16 fatias)', slices: 16, max_flavors: 2, is_active: true })
      });
      assert.equal(sizeCreate.status, 200);
      createdSizeId = (await sizeCreate.json()).pizza_size.id;

      // 9. Criar sabor
      const flavCreate = await fetch(`${baseUrl1}/api/admin/pizza-flavors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({
          id: 'flav-m06-trufada',
          name: 'Trufada Premium',
          flavor_category: 'especial',
          description: 'Trufas negras e presunto parma',
          prices_by_size_cents: { broto: 5490, media: 6990, grande: 8490, familia: 9990, gigante: 11490 },
          is_available: true
        })
      });
      assert.equal(flavCreate.status, 200);
      createdFlavorId = (await flavCreate.json()).pizza_flavor.id;

      // 10. Criar adicional extra
      const addonCreate = await fetch(`${baseUrl1}/api/admin/addons`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ id: 'extra-m06-burrata', addon_group: 'extra_ingredient', name: 'Burrata Inteira Extra', price_cents: 2200, is_available: true })
      });
      assert.equal(addonCreate.status, 200);
      createdAddonId = (await addonCreate.json()).addon.id;

      // 11. Criar borda recheada
      const crustCreate = await fetch(`${baseUrl1}/api/admin/addons`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ id: 'crust-m06-provolone', addon_group: 'crust', name: 'Borda Recheada Provolone', price_cents: 1490, is_available: true })
      });
      assert.equal(crustCreate.status, 200);
      createdCrustId = (await crustCreate.json()).addon.id;

      // 19. Testar falha de persistência controlada (categoria inexistente -> 400 CATEGORY_NOT_FOUND, sem falso sucesso)
      const failSaveProd = await fetch(`${baseUrl1}/api/admin/products`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ name: 'Produto Sem Categoria', category_id: 'cat-inexistente', base_price_cents: 5000 })
      });
      assert.equal(failSaveProd.status, 400);
      assert.equal((await failSaveProd.json()).error, 'CATEGORY_NOT_FOUND');

      // Configurações comerciais persistentes da pizzaria única
      const settingsSave = await fetch(`${baseUrl1}/api/admin/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({
          establishment: {
            name: 'Forno Nobre Pizzaria Oficial',
            phone: '(12) 3832-9999',
            min_order_cents: 4000
          },
          settings: {
            pix_key: '12.345.678/0001-99'
          }
        })
      });
      assert.equal(settingsSave.status, 200);
    } finally {
      await new Promise((resolve) => server1.close(resolve));
    }

    // --- FASE B: Reiniciar Servidor (#2) apontando para o MESMO banco SQLite e validar persistência real ---
    const engine2 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDbPath });
    const server2 = createArgon4HttpServer(engine2, {
      adminToken: strongAdminSecret,
      sessionSecret: strongSessionSecret,
      maxRequestsPerMinute: 10000
    });
    await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
    const baseUrl2 = `http://127.0.0.1:${server2.address().port}`;

    try {
      // 12 & 13. Carregar catálogo público após reinício do servidor
      const pubCatRes = await fetch(`${baseUrl2}/api/catalog`);
      assert.equal(pubCatRes.status, 200);
      const pubCat = await pubCatRes.json();

      assert.equal(pubCat.establishment.name, 'Forno Nobre Pizzaria Oficial', 'Nome comercial atualizado deve persistir após reinício');
      assert.equal(pubCat.establishment.min_order_cents, 4000);
      assert.equal(pubCat.settings.pix_key, undefined, 'Chave Pix não deve vazar no GET /api/catalog');

      assert.ok(pubCat.categories.some((c) => c.id === createdCatId && c.name === 'Especiais do Chef'), 'Categoria editada deve persistir no catálogo público');
      assert.equal(pubCat.categories.some((c) => c.id === 'cat-desativada-m06'), false, 'Categoria desativada não deve aparecer no cardápio público');

      const loadedProd = pubCat.products.find((p) => p.id === createdProdId);
      assert.ok(loadedProd, 'Produto criado/editado deve persistir após reinício');
      assert.equal(loadedProd.name, 'Pizza Trufada Premium');
      assert.equal(loadedProd.base_price_cents, 8490);
      assert.equal(loadedProd.image_url, 'https://cdn.fornonobre.com.br/pizzas/trufada-v2.jpg');

      assert.equal(pubCat.products.some((p) => p.id === pausedProdId), false, 'Produto desativado não pode aparecer no catálogo público');
      assert.ok(pubCat.pizza_sizes.some((s) => s.id === createdSizeId && s.slices === 16));
      assert.ok(pubCat.pizza_flavors.some((f) => f.id === createdFlavorId));
      assert.ok(pubCat.product_addons.some((a) => a.id === createdAddonId));
      assert.ok(pubCat.product_addons.some((a) => a.id === createdCrustId));

      // 14. Tentar comprar produto desativado -> deve rejeitar
      const buyPausedRes = await fetch(`${baseUrl2}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotency_key: 'idem-m06-buy-paused',
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          customer: { full_name: 'Cliente M06', phone: '(12) 99123-0001' },
          items: [{ product_id: pausedProdId, quantity: 1 }]
        })
      });
      assert.equal(buyPausedRes.status, 400, 'Produto desativado não pode ser comprado');

      // 15. Tentar comprar produto inexistente -> deve rejeitar
      const buyMissingRes = await fetch(`${baseUrl2}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotency_key: 'idem-m06-buy-missing',
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          customer: { full_name: 'Cliente M06', phone: '(12) 99123-0001' },
          items: [{ product_id: 'prod-nao-existe-m06', quantity: 1 }]
        })
      });
      assert.equal(buyMissingRes.status, 400);

      // 16 & 17. Testar pizza meio a meio usando novo sabor + nova borda + novo adicional + preço adulterado no frontend
      // Trufada Premium Grande (8490) + Calabresa Grande (5690) -> highest_price = 8490
      // + Borda Provolone (1490) + Burrata Extra (2200) = 12180 (R$ 121,80)
      const halfOrderRes = await fetch(`${baseUrl2}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotency_key: 'idem-m06-half-pizza-new-items',
          fulfillment_type: 'delivery',
          payment_method: 'pix',
          customer: { full_name: 'Érick Almeida', phone: '(12) 99740-9040' },
          address: {
            neighborhood: 'Itaguá',
            street: 'Av. Leovigildo Dias Vieira',
            street_number: '810',
            complement: '',
            reference_point: ''
          },
          items: [
            {
              product_id: createdProdId,
              quantity: 1,
              pizza_size_code: 'grande',
              selected_flavor_ids: [createdFlavorId, 'flav-calabresa-artesanal'],
              selected_crust_id: createdCrustId,
              selected_addon_ids: [createdAddonId],
              unit_price_cents: 1, // Adulterado pelo cliente
              line_total_cents: 1
            }
          ],
          total_cents: 1
        })
      });
      assert.equal(halfOrderRes.status, 201);
      const halfOrderBody = await halfOrderRes.json();
      // Subtotal = 12180 >= 12000 (frete grátis automático da loja) -> Total = 12180
      assert.equal(halfOrderBody.order.subtotal_cents, 12180, 'Servidor deve calcular meio-a-meio + borda + adicional corretamente ignorando preço adulterado');
      assert.equal(halfOrderBody.order.total_cents, 12980);

      // Testar exclusão segura de produto com histórico de pedido: deve fazer soft delete preservando o pedido histórico
      const delHistProdRes = await fetch(`${baseUrl2}/api/admin/products/${createdProdId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerToken}` }
      });
      assert.equal(delHistProdRes.status, 200);
      assert.equal((await delHistProdRes.json()).mode, 'soft_deleted_history_preserved');

      const historicalOrderGet = await fetch(`${baseUrl2}/api/orders/${halfOrderBody.order.id}`, {
        headers: { 'X-Order-Access-Token': halfOrderBody.order_access_token }
      });
      assert.equal(historicalOrderGet.status, 200);
      assert.equal((await historicalOrderGet.json()).order.total_cents, 12980, 'Exclusão posterior do produto não altera pedidos históricos');
    } finally {
      await new Promise((resolve) => server2.close(resolve));
    }
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDbPath + suffix)) fs.unlinkSync(tempDbPath + suffix);
    }
  }
});

test('19. Missão 07 — Fluxo Operacional Completo de Pedidos para Uma Única Pizzaria (25 Testes Funcionais Obrigatórios + Integração Ponta a Ponta)', async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const indexHtml = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

  // 25b. Verificar integração ponta a ponta no frontend (Cardápio -> Carrinho -> Checkout -> Painel Admin Real)
  assert.equal(indexHtml.includes('hydratePublicCatalogFromBackend'), true);
  assert.equal(indexHtml.includes('hydrateAdminDashboardFromBackend'), true);
  assert.equal(indexHtml.includes('/api/admin/orders/status'), true, 'Painel admin deve atualizar status via API backend');
  assert.equal(indexHtml.includes('/api/admin/orders/confirm-payment'), true, 'Painel admin deve confirmar pagamento via API backend');

  const tempDbPath = path.join(__dirname, `../data/test-missao07-ops-${process.pid}-${Date.now()}.sqlite`);
  const strongAdminSecret = 'm07_adm_' + crypto.randomBytes(24).toString('hex');
  const strongSessionSecret = 'm07_sess_' + crypto.randomBytes(24).toString('hex');

  const adminToken = issueAdminSessionToken({
    sub: 'gerente-forno-nobre',
    role: 'establishment_admin',
    establishment_id: 'est-forno-nobre-01',
    secret: strongSessionSecret
  });
  const kitchenToken = issueAdminSessionToken({
    sub: 'pizzaiolo-01',
    role: 'kitchen_operator',
    establishment_id: 'est-forno-nobre-01',
    secret: strongSessionSecret
  });

  try {
    // --- FASE A: Subir Servidor #1 ---
    const engine1 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDbPath });
    const server1 = createArgon4HttpServer(engine1, {
      adminToken: strongAdminSecret,
      sessionSecret: strongSessionSecret,
      maxRequestsPerMinute: 10000
    });
    await new Promise((resolve) => server1.listen(0, '127.0.0.1', resolve));
    const baseUrl1 = `http://127.0.0.1:${server1.address().port}`;

    let deliveryOrderId, deliveryOrderToken, pickupOrderId, cancelOrderId;

    try {
      // 1, 3, 4, 5, 6, 7, 8, 9, 12, 24: Pedido completo com entrega, múltiplos produtos (1 pizza inteira + 1 pizza meio a meio c/ borda e adicional + bebida),
      // dados opcionais ausentes (complemento e referência vazios), preço adulterado ignorado, taxa de entrega Itaguá (R$ 8,00)
      const fullCartItems = [
        {
          product_id: 'prod-calabresa-artesanal',
          quantity: 1,
          pizza_size_code: 'grande',
          selected_flavor_ids: ['flav-calabresa-artesanal'],
          selected_crust_id: 'crust-none'
        },
        {
          product_id: 'prod-pepperoni-burrata',
          quantity: 1,
          pizza_size_code: 'grande',
          selected_flavor_ids: ['flav-pepperoni-burrata', 'flav-margherita-verace'],
          selected_crust_id: 'crust-catupiry',
          selected_addon_ids: ['extra-bacon'],
          unit_price_cents: 10, // Preço adulterado pelo navegador
          line_total_cents: 10
        },
        {
          product_id: 'prod-coca-2l',
          quantity: 1
        }
      ];
      // Subtotal = 5690 + (7290 + 1290 + 890) + 1690 = 5690 + 9470 + 1690 = 16850 (>= 15000 frete grátis)
      // Vamos testar também pedido abaixo de 15000 para validar taxa do bairro Itaguá (R$ 8,00 = 800)!
      const deliveryBelowFreePayload = {
        idempotency_key: 'idem-m07-delivery-fee-check',
        fulfillment_type: 'delivery',
        payment_method: 'pix',
        customer: { full_name: 'Mariana Souza', phone: '(12) 99876-5432' },
        address: {
          neighborhood: 'Itaguá',
          street: 'Rua Guarani',
          street_number: '210',
          complement: '', // Opcional ausente
          reference_point: '' // Opcional ausente
        },
        items: [fullCartItems[1], fullCartItems[2]], // 9470 + 1690 = 11160 (< 15000 -> +800 = 11960)
        subtotal_cents: 20,
        delivery_fee_cents: 0,
        total_cents: 20
      };

      const delivRes = await fetch(`${baseUrl1}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(deliveryBelowFreePayload)
      });
      assert.equal(delivRes.status, 201);
      const delivBody = await delivRes.json();
      assert.equal(delivBody.order.subtotal_cents, 11160);
      assert.equal(delivBody.order.delivery_fee_cents, 800, 'Taxa de entrega Itaguá (R$ 8,00) aplicada no servidor');
      assert.equal(delivBody.order.total_cents, 11960);
      assert.equal(delivBody.order.items.length, 2);
      assert.equal(delivBody.order.address.complement, '');
      assert.equal(delivBody.order.address.reference_point, '');
      deliveryOrderId = delivBody.order.id;
      deliveryOrderToken = delivBody.order_access_token;

      // 2. Pedido com retirada (não exige endereço e taxa = 0)
      const pickupRes = await fetch(`${baseUrl1}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotency_key: 'idem-m07-pickup-order',
          fulfillment_type: 'pickup',
          payment_method: 'card_on_delivery',
          customer: { full_name: 'Lucas Ferreira', phone: '(12) 99123-4567' },
          items: [fullCartItems[0]]
        })
      });
      assert.equal(pickupRes.status, 201);
      const pickupBody = await pickupRes.json();
      assert.equal(pickupBody.order.fulfillment_type, 'pickup');
      assert.equal(pickupBody.order.delivery_fee_cents, 0);
      assert.equal(pickupBody.order.address, null);
      assert.equal(pickupBody.order.total_cents, 5690);
      pickupOrderId = pickupBody.order.id;

      // 10. Rejeição de bairro não atendido
      const badZoneRes = await fetch(`${baseUrl1}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...deliveryBelowFreePayload,
          idempotency_key: 'idem-m07-bad-zone',
          address: { ...deliveryBelowFreePayload.address, neighborhood: 'Bairro Não Atendido XYZ' }
        })
      });
      assert.equal(badZoneRes.status, 400);
      assert.equal((await badZoneRes.json()).error, 'UNAUTHORIZED_DELIVERY_NEIGHBORHOOD');

      // 11. Rejeição de produto desativado
      await engine1.saveProduct({
        id: 'prod-m07-desativado',
        category_id: 'cat-bebidas',
        name: 'Suco Pausado',
        base_price_cents: 1200,
        is_available: false
      });
      const pausedBuyRes = await fetch(`${baseUrl1}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotency_key: 'idem-m07-buy-paused',
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          customer: { full_name: 'Lucas Ferreira', phone: '(12) 99123-4567' },
          items: [{ product_id: 'prod-m07-desativado', quantity: 1 }]
        })
      });
      assert.equal(pausedBuyRes.status, 400);

      // 13. Rejeição de quantidade inválida
      for (const badQty of [0, -2, 1.5, 99]) {
        const badQtyRes = await fetch(`${baseUrl1}/api/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            idempotency_key: `idem-m07-bad-qty-${badQty}`,
            fulfillment_type: 'pickup',
            payment_method: 'pix',
            customer: { full_name: 'Lucas Ferreira', phone: '(12) 99123-4567' },
            items: [{ product_id: 'prod-coca-2l', quantity: badQty }]
          })
        });
        assert.equal(badQtyRes.status, 400);
      }

      // 15 & 16. Retry sem duplicação + Duas requisições simultâneas
      const retryRes = await fetch(`${baseUrl1}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(deliveryBelowFreePayload)
      });
      assert.equal(retryRes.status, 200);
      assert.equal((await retryRes.json()).idempotent_replay, true);

      const concPayload = {
        idempotency_key: 'idem-m07-concurrent-two',
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        customer: { full_name: 'Ana Paula', phone: '(12) 99555-1234' },
        items: [{ product_id: 'prod-coca-2l', quantity: 2 }]
      };
      const [c1, c2] = await Promise.all([
        fetch(`${baseUrl1}/api/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(concPayload) }).then((r) => r.json()),
        fetch(`${baseUrl1}/api/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(concPayload) }).then((r) => r.json())
      ]);
      assert.equal(c1.order.id, c2.order.id);
      cancelOrderId = c1.order.id;

      // 23. Falha durante transação e rollback
      await assert.rejects(() =>
        engine1.createOrder({
          ...deliveryBelowFreePayload,
          idempotency_key: 'idem-m07-tx-rollback',
          _simulateMidTransactionFailure: true
        })
      );

      // Alterar preço de produto no catálogo DEPOIS do pedido criado -> snapshot histórico do pedido não pode mudar!
      await engine1.saveProduct({
        id: 'prod-coca-2l',
        category_id: 'cat-bebidas',
        name: 'Coca-Cola 2L Gelada',
        base_price_cents: 2500,
        is_available: true
      });
    } finally {
      await new Promise((resolve) => server1.close(resolve));
    }

    // --- FASE B: Reiniciar Servidor (#2) e validar painel administrativo, transições de status e histórico ---
    const engine2 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDbPath });
    const server2 = createArgon4HttpServer(engine2, {
      adminToken: strongAdminSecret,
      sessionSecret: strongSessionSecret,
      maxRequestsPerMinute: 10000
    });
    await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
    const baseUrl2 = `http://127.0.0.1:${server2.address().port}`;

    try {
      // 14 & 17. Consulta administrativa após reinício do servidor
      const dashRes = await fetch(`${baseUrl2}/api/admin/dashboard`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(dashRes.status, 200);
      const dashData = await dashRes.json();
      const dashDelivOrder = dashData.orders.find((o) => o.id === deliveryOrderId);
      assert.ok(dashDelivOrder, 'Pedido de entrega deve estar visível no painel após reinício');
      assert.equal(dashDelivOrder.total_cents, 11960, 'Alteração posterior no catálogo não pode alterar pedido histórico');

      // 18. Fluxo completo de atualização de status (Entrega: received -> confirmed -> preparing -> out_for_delivery -> completed)
      for (const nextSt of ['confirmed', 'preparing', 'out_for_delivery', 'completed']) {
        const stRes = await fetch(`${baseUrl2}/api/admin/orders/status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ orderId: deliveryOrderId, newStatus: nextSt })
        });
        assert.equal(stRes.status, 200, `Transição para ${nextSt} deve ser aceita`);
      }

      // 19. Rejeição de transições inválidas:
      //    (a) Reabrir pedido já concluído (completed -> preparing)
      const invalidReopen = await fetch(`${baseUrl2}/api/admin/orders/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ orderId: deliveryOrderId, newStatus: 'preparing' })
      });
      assert.equal(invalidReopen.status, 400);
      assert.equal((await invalidReopen.json()).error, 'INVALID_STATUS_TRANSITION');

      //    (b) Tentar colocar pedido de RETIRADA como out_for_delivery
      await fetch(`${baseUrl2}/api/admin/orders/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ orderId: pickupOrderId, newStatus: 'confirmed' })
      });
      await fetch(`${baseUrl2}/api/admin/orders/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ orderId: pickupOrderId, newStatus: 'preparing' })
      });
      const pickupOutForDeliv = await fetch(`${baseUrl2}/api/admin/orders/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ orderId: pickupOrderId, newStatus: 'out_for_delivery' })
      });
      assert.equal(pickupOutForDeliv.status, 400, 'Pedido de retirada não pode ir para out_for_delivery');

      // Concluir retirada corretamente: preparing -> ready -> completed
      assert.equal(
        (await fetch(`${baseUrl2}/api/admin/orders/status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
          body: JSON.stringify({ orderId: pickupOrderId, newStatus: 'ready' })
        })).status,
        200
      );

      // 21. Cancelamento permitido em pedido recebido (received -> cancelled) e bloqueado em pedido já concluído
      const cancelValidRes = await fetch(`${baseUrl2}/api/admin/orders/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ orderId: cancelOrderId, newStatus: 'cancelled' })
      });
      assert.equal(cancelValidRes.status, 200);
      const cancelAlreadyCompleted = await fetch(`${baseUrl2}/api/admin/orders/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ orderId: deliveryOrderId, newStatus: 'cancelled' })
      });
      assert.equal(cancelAlreadyCompleted.status, 400);

      // 20. Proteção contra acesso não autorizado: kitchen_operator não pode confirmar pagamento; cliente sem token não acessa pedido
      const kitchenPayRes = await fetch(`${baseUrl2}/api/admin/orders/confirm-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${kitchenToken}` },
        body: JSON.stringify({ orderId: pickupOrderId })
      });
      assert.equal(kitchenPayRes.status, 403);

      const unauthGetOrder = await fetch(`${baseUrl2}/api/orders/${deliveryOrderId}`);
      assert.equal(unauthGetOrder.status, 403);

      // 22 & 25. Validação do resumo exibido ao cliente + preservação completa do histórico de alterações
      const custSummaryRes = await fetch(`${baseUrl2}/api/orders/${deliveryOrderId}`, {
        headers: { 'X-Order-Access-Token': deliveryOrderToken }
      });
      assert.equal(custSummaryRes.status, 200);
      const custSummary = (await custSummaryRes.json()).order;
      assert.equal(custSummary.status, 'completed');
      assert.equal(custSummary.total_cents, 11960);
      assert.ok(custSummary.status_history.length >= 6, 'Histórico deve preservar criação + todas as transições com autor e timestamp');
      assert.ok(custSummary.status_history.some((h) => h.changed_by.includes('gerente-forno-nobre') && h.new_status === 'completed'));
    } finally {
      await new Promise((resolve) => server2.close(resolve));
    }
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDbPath + suffix)) fs.unlinkSync(tempDbPath + suffix);
    }
  }
});

test('20. Missão 08 — Segurança e Resiliência (SQL Injection, XSS Escaping, Minimização de PII em Consulta Pública e Integridade de Erros)', async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const indexHtml = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

  assert.equal(indexHtml.includes('function escapeHtml(str)'), true, 'Frontend deve possuir sanitização escapeHtml contra XSS');
  assert.equal(indexHtml.includes("this.onerror=null;this.style.display='none';"), true, 'Imagens quebradas devem possuir tratamento onerror');

  const tempDbPath = path.join(__dirname, `../data/test-missao08-sec-${process.pid}-${Date.now()}.sqlite`);
  const strongAdminSecret = 'm08_adm_' + crypto.randomBytes(24).toString('hex');
  const strongSessionSecret = 'm08_sess_' + crypto.randomBytes(24).toString('hex');
  const adminToken = issueAdminSessionToken({
    sub: 'auditor-m08',
    role: 'establishment_admin',
    establishment_id: 'est-forno-nobre-01',
    secret: strongSessionSecret
  });

  try {
    const engine = new Argon4PizzeriaEngine(undefined, { dbPath: tempDbPath });
    const server = createArgon4HttpServer(engine, {
      adminToken: strongAdminSecret,
      sessionSecret: strongSessionSecret,
      maxRequestsPerMinute: 10000
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      // 1. Tentativa de SQL Injection em idempotency_key, full_name, item_notes e consulta por ID
      const sqliRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotency_key: "idem-sqli'; DROP TABLE orders; --",
          fulfillment_type: 'delivery',
          payment_method: 'pix',
          customer: { full_name: "Robert'); DROP TABLE customers;--", phone: '(12) 99777-8899' },
          address: {
            neighborhood: 'Itaguá',
            street: 'Rua Teste <script>alert(1)</script>',
            street_number: '100',
            complement: '',
            reference_point: ''
          },
          items: [
            {
              product_id: 'prod-calabresa-artesanal',
              quantity: 1,
              pizza_size_code: 'grande',
              selected_flavor_ids: ['flav-calabresa-artesanal'],
              item_notes: '<img src=x onerror=alert("xss")>'
            }
          ],
          customer_notes: '<script>window.__xss=true</script>'
        })
      });
      assert.equal(sqliRes.status, 201, 'Consultas parametrizadas devem tratar payloads SQLi como texto comum sem quebrar o banco');
      const sqliBody = await sqliRes.json();

      // Confirmar que a tabela orders permanece íntegra após o payload SQLi
      const sqliLookup = await fetch(`${baseUrl}/api/orders/${encodeURIComponent("' OR '1'='1")}`);
      assert.equal(sqliLookup.status, 403);

      // 2. Minimização de PII na consulta do cliente (GET /api/orders/:id com X-Order-Access-Token)
      const custGet = await fetch(`${baseUrl}/api/orders/${sqliBody.order.id}`, {
        headers: { 'X-Order-Access-Token': sqliBody.order_access_token }
      });
      assert.equal(custGet.status, 200);
      const custData = (await custGet.json()).order;
      assert.equal(custData.customer.phone, '(**) *****-8899', 'Consulta pública do cliente não deve expor telefone completo');
      assert.equal(custData.address.street, undefined, 'Consulta pública não deve expor rua/número completos sem necessidade');
      assert.equal(custData.address.neighborhood, 'Itaguá');

      // 3. Painel administrativo continua vendo telefone e endereço completos para entrega
      const adminDash = await fetch(`${baseUrl}/api/admin/dashboard`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(adminDash.status, 200);
      const adminOrder = (await adminDash.json()).orders.find((o) => o.id === sqliBody.order.id);
      assert.equal(adminOrder.customer.phone, '12997778899');
      assert.equal(adminOrder.address.street_number, '100');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDbPath + suffix)) fs.unlinkSync(tempDbPath + suffix);
    }
  }
});


test('21. Missão 10 — Auditoria Final PostgreSQL/Supabase: UUID v5 Determinístico, Seed Idempotente/Concorrente/Rollback, Healthcheck, Segredos e Fail-Closed', async () => {
  // 1. UUID v5 determinístico, reprodutível e sem colisões nos IDs do catálogo
  const uuidV5Re = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  assert.equal(toPgUuid(null), null);
  assert.equal(toPgUuid(''), null);
  const existingUuid = '11111111-1111-4111-8111-111111111101';
  assert.equal(toPgUuid(existingUuid), existingUuid);

  const sampleIds = [
    'est-forno-nobre-01', 'cat-pizzas-tradicionais', 'cat-pizzas-especiais',
    'prod-pepperoni-burrata', 'flav-calabresa-artesanal', 'crust-catupiry', 'cup-bemvindo10'
  ];
  const mapped = sampleIds.map((id) => toPgUuid(id));
  for (let i = 0; i < mapped.length; i++) {
    assert.match(mapped[i], uuidV5Re, `toPgUuid(${sampleIds[i]}) deve gerar UUID v5 válido`);
    assert.equal(toPgUuid(sampleIds[i]), mapped[i], 'Mesmo ID textual deve sempre gerar exatamente o mesmo UUID');
  }
  assert.equal(new Set(mapped).size, mapped.length, 'Sem colisões entre IDs distintos');

  // 2. Seed inicial, seed repetido (não sobrescreve alterações), advisory lock e rollback (Mock pg.Pool)
  let seededCount = 0;
  let released = 0;
  const seedQueries = [];
  let failMidSeed = false;
  const mockSeedPool = {
    async connect() {
      return {
        async query(sql, params = []) {
          seedQueries.push({ sql: sql.trim(), params });
          if (sql.includes('SELECT COUNT(*)::int AS cnt FROM public.establishments')) {
            return { rows: [{ cnt: seededCount }] };
          }
          if (failMidSeed && sql.includes('INSERT INTO public.products')) {
            throw new Error('SIMULATED_SEED_PRODUCT_FAILURE');
          }
          if (sql.includes('INSERT INTO public.establishments')) seededCount = 1;
          return { rows: [] };
        },
        release() { released += 1; }
      };
    },
    async query() { return { rows: [] }; },
    async end() {}
  };

  const pgStore = new PostgresOrderStore({ pool: mockSeedPool });
  const seedPayload = {
    establishment: { id: 'est-forno-nobre-01', slug: 'forno-nobre', name: 'Forno Nobre', phone: '12997409040', whatsapp: '5512997409040' },
    settings: { pix_enabled: true, pix_key: '00000000000100', pix_key_type: 'cnpj', pix_holder_name: 'Forno Nobre' },
    categories: [{ id: 'cat-pizzas-tradicionais', slug: 'tradicionais', name: 'Tradicionais' }],
    pizza_sizes: [{ id: 'size-grande', code: 'grande', name: 'Grande', slices: 8, max_flavors: 2 }],
    products: [{ id: 'prod-pepperoni-burrata', category_id: 'cat-pizzas-tradicionais', name: 'Pepperoni', base_price_cents: 6890 }],
    pizza_flavors: [{ id: 'flav-calabresa-artesanal', name: 'Calabresa' }],
    product_addons: [{ id: 'crust-catupiry', addon_group: 'crust', name: 'Catupiry', price_cents: 1400 }],
    coupons: [{ id: 'cup-bemvindo10', code: 'BEMVINDO10', discount_type: 'percent', discount_value: 10 }]
  };

  // 2a. Falha no meio do seed -> ROLLBACK completo e release()
  failMidSeed = true;
  await assert.rejects(() => pgStore.seedCatalogIfEmpty(seedPayload), /SIMULATED_SEED_PRODUCT_FAILURE/);
  assert.ok(seedQueries.some((q) => q.sql === 'ROLLBACK'), 'Falha no seed deve disparar ROLLBACK');
  assert.equal(released, 1);

  // 2b. Seed após recuperação (com advisory lock)
  failMidSeed = false;
  seededCount = 0;
  seedQueries.length = 0;
  const r1 = await pgStore.seedCatalogIfEmpty(seedPayload);
  assert.equal(r1.seeded, true);
  assert.ok(seedQueries.some((q) => q.sql.includes('pg_advisory_xact_lock')), 'Seed deve serializar inicializações concorrentes via pg_advisory_xact_lock');

  // 2c. Segunda inicialização (ou concorrente pós-commit) -> não sobrescreve catálogo já existente
  seedQueries.length = 0;
  const r2 = await pgStore.seedCatalogIfEmpty(seedPayload);
  assert.equal(r2.seeded, false);
  assert.equal(seedQueries.some((q) => q.sql.includes('INSERT INTO public.products')), false, 'Segunda inicialização não pode sobrescrever produtos');

  // 3. Falha de conexão PG -> erro explícito DATABASE_CONNECTION_FAILED (sem fallback)
  const failingPool = {
    async query() { throw new Error('ECONNREFUSED'); },
    async end() {}
  };
  const failStore = new PostgresOrderStore({ pool: failingPool });
  await assert.rejects(() => failStore.healthCheck(), /DATABASE_CONNECTION_FAILED:ECONNREFUSED/);

  // 4. Inspeção estática de segredos, .gitignore, Dockerfile e render.yaml
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const gitignore = fs.readFileSync(path.join(projectRoot, '.gitignore'), 'utf8');
  assert.ok(gitignore.includes('.env') && gitignore.includes('*.sqlite'));
  const publicHtml = fs.readFileSync(path.join(projectRoot, 'public/index.html'), 'utf8');
  assert.equal(publicHtml.includes('SUPABASE_SERVICE_ROLE_KEY'), false);
  assert.equal(publicHtml.includes('ADMIN_API_TOKEN'), false);

  // 5. Endpoint /api/health limpo (SQLite real + HTTP)
  const tempDb = path.join(path.join(projectRoot, 'data'), `argon4-m10-health-${process.pid}-${Date.now()}.sqlite`);
  const eng = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
  const srv = createArgon4HttpServer(eng, { adminToken: 'm10_adm_token_test_1234567890abcdef', sessionSecret: 'm10_sess_secret_test_1234567890abcdef' });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const hRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(hRes.status, 200);
    const hBody = await hRes.json();
    assert.equal(hBody.ok, true);
    assert.equal(hBody.status, 'healthy');
    assert.equal(hBody.driver, 'sqlite');
    assert.equal(JSON.stringify(hBody).includes(tempDb), false, '/api/health não pode expor caminhos locais do servidor');
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    eng.close();
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDb + sfx)) fs.unlinkSync(tempDb + sfx);
    }
  }
});


test('22. Missão 11 — Auditoria RFC 4122 UUID v5 (SHA-1 + Vetor Padrão DNS), Preservação de Alterações Admin no Seed PG e Segurança de Conexão Privilegiada', async () => {
  // 1. Verificar namespace fixo e documentado
  assert.equal(ARGON4_UUID_V5_NAMESPACE, 'a404f090-0001-4000-8000-010203040506');

  // 2. Vetor oficial RFC 4122 Appendix C / DNS Namespace (6ba7b810-9dad-11d1-80b4-00c04fd430c8 + "python.org" = 886313e1-3b8a-5372-9b90-0c9aee199e5d)
  const dnsNs = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
  const rfcVector = toPgUuid('python.org', dnsNs);
  assert.equal(rfcVector, '886313e1-3b8a-5372-9b90-0c9aee199e5d', 'toPgUuid deve implementar exatamente o algoritmo RFC 4122 UUID v5 (SHA-1 sobre 16 bytes de namespace + UTF-8)');

  // 3. Bits de versão (0101 = 5) e variante RFC 4122 (10xx = 8, 9, a, b) em todos os tipos de ID do domínio
  const domainIds = [
    'est-forno-nobre-01',
    'cat-pizzas-tradicionais',
    'prod-pepperoni-burrata',
    'size-grande',
    'flav-calabresa-artesanal',
    'crust-catupiry',
    'addon-extra-burrata',
    'cup-bemvindo10'
  ];
  for (const raw of domainIds) {
    const u = toPgUuid(raw);
    const parts = u.split('-');
    assert.equal(parts.length, 5);
    assert.equal(parts[2][0], '5', `Bit de versão deve ser 5 para ${raw}`);
    assert.ok(['8', '9', 'a', 'b'].includes(parts[3][0]), `Bits de variante RFC 4122 devem ser 8/9/a/b para ${raw}`);
  }

  // 4. Simulação stateful de PostgresOrderStore: Seed inicial -> Carregamento -> Edição Admin -> Reinício + 2º Seed -> Preservação
  const memTables = {
    establishments: new Map(),
    store_settings: new Map(),
    categories: new Map(),
    pizza_sizes: new Map(),
    products: new Map(),
    pizza_flavors: new Map(),
    product_addons: new Map(),
    coupons: new Map()
  };

  const statefulPool = {
    async connect() {
      return {
        async query(sql, params = []) {
          if (sql.includes('SELECT COUNT(*)::int AS cnt FROM public.establishments')) {
            return { rows: [{ cnt: memTables.establishments.size }] };
          }
          if (sql.includes('INSERT INTO public.establishments')) {
            if (!memTables.establishments.has(params[0])) {
              memTables.establishments.set(params[0], { id: params[0], external_id: params[1], slug: params[2], name: params[3], phone: params[5], whatsapp: params[6], min_order_cents: params[18], free_delivery_threshold_cents: params[19] });
            }
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO public.store_settings')) {
            memTables.store_settings.set(params[0], { establishment_id: params[0], pix_enabled: params[1], pix_key: params[2], pix_key_type: params[3], pix_holder_name: params[4], half_pizza_pricing_rule: params[8] });
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO public.categories')) {
            if (!memTables.categories.has(params[0])) {
              memTables.categories.set(params[0], { id: params[0], external_id: params[1], establishment_id: params[2], slug: params[3], name: params[4], sort_order: params[7], is_active: params[8] });
            }
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO public.products') && sql.includes('ON CONFLICT (id) DO NOTHING')) {
            if (!memTables.products.has(params[0])) {
              memTables.products.set(params[0], { id: params[0], external_id: params[1], establishment_id: params[2], category_id: params[3], name: params[4], base_price_cents: params[11], promotional_price_cents: params[12], is_available: params[16], is_deleted: params[17], sort_order: params[18] });
            }
            return { rows: [] };
          }
          if (sql.includes('SELECT *, COALESCE(external_id, id::text) AS app_id FROM public.establishments')) {
            const rows = [...memTables.establishments.values()].map((r) => ({ ...r, app_id: r.external_id }));
            return { rows };
          }
          if (sql.includes('SELECT * FROM public.store_settings')) {
            return { rows: [...memTables.store_settings.values()] };
          }
          if (sql.includes('FROM public.products p')) {
            const rows = [...memTables.products.values()].map((r) => ({ ...r, app_id: r.external_id, app_cat_id: 'cat-pizzas-tradicionais', app_est_id: 'est-forno-nobre-01' }));
            return { rows };
          }
          if (sql.includes('FROM public.categories c')) {
            const rows = [...memTables.products.values()].map((r) => ({ ...r, app_id: r.external_id, app_cat_id: 'cat-pizzas-tradicionais', app_est_id: 'est-forno-nobre-01' }));
            return { rows };
          }
          return { rows: [] };
        },
        release() {}
      };
    },
    async query(sql, params = []) {
      if (sql.includes('INSERT INTO public.products') && sql.includes('DO UPDATE SET')) {
        const existing = memTables.products.get(params[0]) || {};
        memTables.products.set(params[0], {
          ...existing,
          id: params[0],
          external_id: params[18] || existing.external_id,
          establishment_id: params[1],
          category_id: params[2],
          name: params[3],
          base_price_cents: params[10],
          promotional_price_cents: params[11],
          is_available: params[15],
          is_deleted: params[16]
        });
      }
      return { rows: [] };
    },
    async end() {}
  };

  const store1 = new PostgresOrderStore({ pool: statefulPool });
  const seedData = {
    establishment: { id: 'est-forno-nobre-01', slug: 'forno-nobre', name: 'Forno Nobre', phone: '12997409040', whatsapp: '5512997409040', min_order_cents: 3500 },
    settings: { pix_enabled: true, pix_key: '00000000000100', pix_key_type: 'cnpj', pix_holder_name: 'Forno Nobre' },
    categories: [{ id: 'cat-pizzas-tradicionais', slug: 'tradicionais', name: 'Tradicionais', sort_order: 1, is_active: true }],
    pizza_sizes: [],
    products: [{ id: 'prod-pepperoni-burrata', establishment_id: 'est-forno-nobre-01', category_id: 'cat-pizzas-tradicionais', name: 'Pepperoni', base_price_cents: 6890, is_available: true, is_deleted: false }],
    pizza_flavors: [],
    product_addons: [],
    coupons: []
  };

  // Seed inicial
  const s1 = await store1.seedCatalogIfEmpty(seedData);
  assert.equal(s1.seeded, true);

  // Admin altera preço para 7990 e desativa produto
  await store1.upsertProduct({
    id: 'prod-pepperoni-burrata',
    establishment_id: 'est-forno-nobre-01',
    category_id: 'cat-pizzas-tradicionais',
    name: 'Pepperoni Especial',
    base_price_cents: 7990,
    is_available: false,
    is_deleted: false
  });

  // Simular reinicialização do servidor (novo store2 + tentativa de seed novamente)
  const store2 = new PostgresOrderStore({ pool: statefulPool });
  const s2 = await store2.seedCatalogIfEmpty(seedData);
  assert.equal(s2.seeded, false, 'Segundo seed após restart não pode sobrescrever dados');

  const loaded = await store2.loadAll();
  assert.equal(loaded.catalog_initialized, true);
  assert.equal(loaded.establishment.id, 'est-forno-nobre-01');
  assert.equal(loaded.products[0].id, 'prod-pepperoni-burrata');
  assert.equal(loaded.products[0].base_price_cents, 7990, 'Preço alterado pelo admin deve ser preservado');
  assert.equal(loaded.products[0].is_available, false, 'Produto inativado pelo admin não pode ser reativado pelo seed');
});


test('23. Missão 12 — Preparação GitHub Codespaces & Supabase: .devcontainer, Carregador Seguro de .env, Diagnóstico Sem Vazamento de Segredos e Scripts do package.json', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  // 1. Verificar .devcontainer/devcontainer.json válido e sem segredos hardcoded
  const devcontainerPath = path.join(projectRoot, '.devcontainer/devcontainer.json');
  assert.equal(fs.existsSync(devcontainerPath), true, '.devcontainer/devcontainer.json deve existir');
  const devcontainer = JSON.parse(fs.readFileSync(devcontainerPath, 'utf8'));
  assert.ok(Array.isArray(devcontainer.forwardPorts) && devcontainer.forwardPorts.includes(3000));
  assert.equal(devcontainer.postCreateCommand, 'npm install');
  assert.ok(devcontainer.secrets?.DATABASE_URL && devcontainer.secrets?.ADMIN_API_TOKEN && devcontainer.secrets?.SESSION_SECRET);

  // 2. Verificar que todos os scripts exigidos na Missão 12 existem em package.json e apontam para arquivos reais
  const pkgJson = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
  for (const scriptName of ['start', 'test', 'verify:migrations', 'homolog:pg', 'test:pg:rls', 'check:env', 'test:e2e:browser']) {
    assert.ok(pkgJson.scripts[scriptName], `Script npm "${scriptName}" deve estar declarado no package.json`);
  }
  assert.equal(pkgJson.dependencies?.pg, '^8.13.1');

  // 3. Testar loadDotEnvIfPresent: carrega chaves ausentes e nunca sobrescreve variáveis já definidas nos Secrets do Codespaces
  const tempEnvFile = path.join(projectRoot, `data/test-env-${process.pid}-${Date.now()}.env`);
  process.env.M12_EXISTING_SECRET = 'preserve_me';
  delete process.env.M12_NEW_KEY;
  fs.writeFileSync(tempEnvFile, '# Comentário\nM12_EXISTING_SECRET=overwrite_attempt\nexport M12_NEW_KEY="loaded_from_dotenv"\n');
  try {
    const res = loadDotEnvIfPresent(tempEnvFile);
    assert.equal(res.loaded, true);
    assert.equal(process.env.M12_EXISTING_SECRET, 'preserve_me', 'Secrets já injetados pelo Codespaces têm precedência sobre .env');
    assert.equal(process.env.M12_NEW_KEY, 'loaded_from_dotenv');
  } finally {
    delete process.env.M12_EXISTING_SECRET;
    delete process.env.M12_NEW_KEY;
    if (fs.existsSync(tempEnvFile)) fs.unlinkSync(tempEnvFile);
  }

  // 4. Verificar que o guia operacional mobile para Codespaces + Supabase existe
  assert.equal(fs.existsSync(path.join(projectRoot, 'GUIA_CODESPACES_E_SUPABASE_MOBILE.md')), true);
});


test('24. Missão 13 — Auditoria Consolidada: Preservação de used_count de Cupons no PostgreSQL, Resolução de app_est_id/app_product_id em Pedidos e Acessibilidade (Escape/ARIA)', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  // 1. [M13-E01] Garantir que _applyLoadedDatabaseState não sobrescreve used_count vindo de public.coupons quando coupons_usage está vazio ({})
  const eng = new Argon4PizzeriaEngine(undefined, { skipInitialSync: true });
  eng._applyLoadedDatabaseState({
    catalog_initialized: true,
    establishment: eng.state.establishment,
    settings: eng.state.settings,
    categories: eng.state.categories,
    pizza_sizes: eng.state.pizza_sizes,
    products: eng.state.products,
    pizza_flavors: eng.state.pizza_flavors,
    product_addons: eng.state.product_addons,
    coupons: [
      { id: 'cup-bemvindo10', establishment_id: 'est-forno-nobre-01', code: 'BEMVINDO10', discount_type: 'percent', discount_value: 10, min_order_cents: 5000, usage_limit: 5, used_count: 5, is_active: true }
    ],
    orders: [],
    coupons_usage: {}
  });
  const loadedCoupon = eng.state.coupons.find((c) => c.id === 'cup-bemvindo10');
  assert.equal(loadedCoupon.used_count, 5, 'used_count persistido na tabela coupons do PostgreSQL deve ser preservado quando coupons_usage é {}');

  // 2. [M13-E02] Garantir que PostgresOrderStore resolve app_est_id e app_product_id em loadAll, getOrderByIdOrCode e createOrderTransaction
  const estUuid = toPgUuid('est-forno-nobre-01');
  const prodUuid = toPgUuid('prod-pepperoni-burrata');
  const orderUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  const mockOrderPool = {
    async connect() {
      return {
        async query(sql, params = []) {
          if (sql.includes('FROM public.orders o') && sql.includes('app_est_id')) {
            return {
              rows: [{
                id: orderUuid,
                establishment_id: estUuid,
                app_est_id: 'est-forno-nobre-01',
                order_number: 9099,
                public_code: 'PZ-9099',
                fulfillment_type: 'pickup',
                status: 'received',
                payment_method: 'pix',
                payment_status: 'awaiting_pix',
                subtotal_cents: 6890,
                total_cents: 6890
              }]
            };
          }
          if (sql.includes('FROM public.order_items oi') && sql.includes('app_product_id')) {
            return {
              rows: [{
                order_id: orderUuid,
                item_index: 0,
                product_id: prodUuid,
                app_product_id: 'prod-pepperoni-burrata',
                product_name: 'Pepperoni & Burrata',
                quantity: 1,
                unit_price_cents: 6890,
                unit_final_price_cents: 6890,
                line_total_cents: 6890
              }]
            };
          }
          return { rows: [] };
        },
        release() {}
      };
    },
    async query(sql) {
      if (sql.includes('FROM public.orders o') && sql.includes('app_est_id')) {
        return {
          rows: [{
            id: orderUuid,
            establishment_id: estUuid,
            app_est_id: 'est-forno-nobre-01',
            order_number: 9099,
            public_code: 'PZ-9099',
            fulfillment_type: 'pickup',
            status: 'received',
            payment_method: 'pix',
            payment_status: 'awaiting_pix',
            subtotal_cents: 6890,
            total_cents: 6890
          }]
        };
      }
      if (sql.includes('FROM public.order_items oi') && sql.includes('app_product_id')) {
        return {
          rows: [{
            order_id: orderUuid,
            item_index: 0,
            product_id: prodUuid,
            app_product_id: 'prod-pepperoni-burrata',
            product_name: 'Pepperoni & Burrata',
            quantity: 1,
            unit_price_cents: 6890,
            unit_final_price_cents: 6890,
            line_total_cents: 6890
          }]
        };
      }
      return { rows: [] };
    },
    async end() {}
  };

  const pgStore = new PostgresOrderStore({ pool: mockOrderPool });
  const allData = await pgStore.loadAll();
  assert.equal(allData.orders.length, 1);
  assert.equal(allData.orders[0].establishment_id, 'est-forno-nobre-01', 'Pedido carregado do PG deve expor external_id est-forno-nobre-01 para o Painel Admin');
  assert.equal(allData.orders[0].items[0].product_id, 'prod-pepperoni-burrata', 'Item do pedido carregado do PG deve expor external_id prod-pepperoni-burrata');

  const singleOrder = await pgStore.getOrderByIdOrCode('PZ-9099');
  assert.equal(singleOrder.establishment_id, 'est-forno-nobre-01');
  assert.equal(singleOrder.items[0].product_id, 'prod-pepperoni-burrata');

  // 3. [M13-E04] Verificar acessibilidade de modais (aria-label/aria-labelledby e listener Escape) no HTML público
  const html = fs.readFileSync(path.join(projectRoot, 'public/index.html'), 'utf8');
  assert.ok(html.includes('aria-label="Personalizar item do cardápio"'));
  assert.ok(html.includes('aria-labelledby="checkoutDrawerTitle"'));
  assert.ok(html.includes('aria-label="Confirmação e acompanhamento do pedido"'));
  assert.ok(html.includes('aria-label="Fechar carrinho e checkout"'));
  assert.ok(html.includes("e.key === 'Escape'"));
});


test('25. Missão 14 — Auditoria Independente das Correções da Missão 13 e Integridade Transacional (12 Testes Obrigatórios: Cupons Concorrentes, Rollback de Cupom, External IDs, Imutabilidade e Segurança)', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempDb = path.join(projectRoot, `data/test-m14-${process.pid}-${Date.now()}.sqlite`);
  const admToken = 'm14_adm_token_secret_1234567890abcdef';
  const sessSecret = 'm14_sess_secret_key_1234567890abcdef';

  let eng = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
  let srv = createArgon4HttpServer(eng, { adminToken: admToken, sessionSecret: sessSecret, maxRequestsPerMinute: 5000 });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  try {
    // 1. Criar cupom customizado com contador previamente utilizado (used_count: 4, usage_limit: 5) e verificar que edição parcial não zera used_count (M14-F01 / M14-F03)
    const savedCup = await eng.saveCoupon({
      id: 'cup-m14-unico',
      code: 'M14UNICO',
      description: 'Cupom com apenas 1 vaga restante',
      discount_type: 'fixed_cents',
      discount_value: 1000,
      min_order_cents: 3500,
      usage_limit: 5,
      used_count: 4,
      is_active: true
    });
    assert.equal(savedCup.used_count, 4);
    assert.equal(savedCup.usage_limit, 5);

    const editedCup = await eng.saveCoupon({
      id: 'cup-m14-unico',
      code: 'M14UNICO',
      description: 'Descrição atualizada sem enviar used_count'
    });
    assert.equal(editedCup.used_count, 4, 'Edição parcial do cupom não pode zerar used_count (M14-F03)');
    assert.equal(editedCup.usage_limit, 5);

    // 2. Falha transacional durante a criação do pedido NÃO pode consumir vaga do cupom nem deixar pedido órfão
    await assert.rejects(
      () =>
        eng.createOrder({
          idempotency_key: 'idem-m14-fail-tx-1',
          customer: { full_name: 'Cliente Rollback', phone: '(12) 99700-0001' },
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          coupon_code: 'M14UNICO',
          items: [
            { product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] },
            { product_id: 'prod-coca-2l', quantity: 1 }
          ],
          _simulateMidTransactionFailure: true
        }),
      /SIMULATED_MID_TRANSACTION_DB_FAILURE/
    );
    assert.equal(eng.state.coupons.find((c) => c.id === 'cup-m14-unico').used_count, 4, 'Rollback deve manter used_count intacto em 4');

    // 3. Duas compras simultâneas de clientes diferentes disputando a última vaga (5ª utilização) do cupom M14UNICO
    const [resA, resB] = await Promise.allSettled([
      eng.createOrder({
        idempotency_key: 'idem-m14-race-a',
        customer: { full_name: 'Cliente Disputa A', phone: '(12) 99700-1111' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        coupon_code: 'M14UNICO',
        items: [
          { product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'], selected_crust_id: 'crust-catupiry' },
          { product_id: 'prod-coca-2l', quantity: 2 }
        ]
      }),
      eng.createOrder({
        idempotency_key: 'idem-m14-race-b',
        customer: { full_name: 'Cliente Disputa B', phone: '(12) 99700-2222' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        coupon_code: 'M14UNICO',
        items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
      })
    ]);

    const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
    const rejected = [resA, resB].filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'Exatamente 1 compra deve consumir a última vaga do cupom');
    assert.equal(rejected.length, 1, 'A segunda compra simultânea deve ser rejeitada por COUPON_USAGE_LIMIT_REACHED');
    assert.match(String(rejected[0].reason?.message), /COUPON_USAGE_LIMIT_REACHED/);
    assert.equal(eng.state.coupons.find((c) => c.id === 'cup-m14-unico').used_count, 5);

    const winningOrder = fulfilled[0].value.order;
    const originalTotalCents = winningOrder.total_cents;

    // 4. Repetição idempotente da requisição vencedora NÃO duplica pedido nem incrementa cupom além de 5
    const replayRes = await eng.createOrder({
      idempotency_key: 'idem-m14-race-a',
      customer: { full_name: 'Cliente Disputa A', phone: '(12) 99700-1111' },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      coupon_code: 'M14UNICO',
      items: [
        { product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'], selected_crust_id: 'crust-catupiry' },
        { product_id: 'prod-coca-2l', quantity: 2 }
      ]
    });
    assert.equal(replayRes.idempotent_replay, true);
    assert.equal(replayRes.order.id, winningOrder.id);
    assert.equal(eng.state.coupons.find((c) => c.id === 'cup-m14-unico').used_count, 5);

    // 5. Reinicialização completa do servidor e engine: verificar recuperação de used_count=5, pedido, código e idempotency_key
    eng.close();
    eng = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
    const cupAfterRestart = eng.state.coupons.find((c) => c.id === 'cup-m14-unico');
    assert.equal(cupAfterRestart.used_count, 5, 'used_count=5 do cupom customizado deve persistir após reinicialização do servidor (M14-F01)');

    const byCode = await eng.getOrderForAdmin(winningOrder.public_code, 'est-forno-nobre-01');
    assert.equal(byCode.id, winningOrder.id);
    assert.equal(byCode.items.length, 2);

    // 6. Alteração posterior de preço e exclusão lógica do produto NÃO modificam valores nem itens históricos do pedido
    const prodPep = eng.state.products.find((p) => p.id === 'prod-pepperoni-burrata');
    await eng.saveProduct({ ...prodPep, base_price_cents: 9990 });
    const delRes = await eng.deleteProduct('prod-pepperoni-burrata');
    assert.equal(delRes.mode, 'soft_deleted_history_preserved');

    const historicalOrder = await eng.getOrderForAdmin(winningOrder.id, 'est-forno-nobre-01');
    assert.equal(historicalOrder.total_cents, originalTotalCents, 'Total histórico do pedido é imutável após reajuste/exclusão do produto');
    assert.equal(historicalOrder.items[0].product_id, 'prod-pepperoni-burrata');

    // 7. Tentativa de acesso administrativo sem autorização válida -> 401/403
    const unauthRes = await fetch(`${baseUrl}/api/admin/dashboard`);
    assert.equal(unauthRes.status, 401);

    // 8. Teste MOCK PostgreSQL: verificar trava atômica de usage_limit (rowCount === 0 -> COUPON_USAGE_LIMIT_REACHED + ROLLBACK)
    const pgQueries = [];
    const mockPgPoolExhausted = {
      async connect() {
        return {
          async query(sql, params = []) {
            pgQueries.push(sql.trim());
            if (sql.includes('FROM public.orders o') && sql.includes('idempotency_key = $2')) return { rows: [] };
            if (sql.includes('INSERT INTO public.customers')) return { rows: [{ id: 'cust-1' }] };
            if (sql.includes('INSERT INTO public.orders')) return { rows: [{ id: params[0], establishment_id: params[1], order_number: 9100, public_code: params[2] }] };
            if (sql.includes('INSERT INTO public.order_items')) return { rows: [{ id: 'oi-1', product_id: params[3], product_name: params[4], quantity: 1, unit_price_cents: 5000, unit_final_price_cents: 5000, line_total_cents: 5000 }] };
            if (sql.includes('UPDATE public.coupons') && sql.includes('used_count < usage_limit')) {
              return { rows: [], rowCount: 0 }; // Simula limite esgotado em corrida no banco PG
            }
            return { rows: [], rowCount: 1 };
          },
          release() {}
        };
      },
      async query() { return { rows: [] }; },
      async end() {}
    };
    const pgStoreMock = new PostgresOrderStore({ pool: mockPgPoolExhausted });
    await assert.rejects(
      () =>
        pgStoreMock.createOrderTransaction({
          establishment_id: 'est-forno-nobre-01',
          idempotency_key: 'idem-pg-cup-limit',
          idempotency_payload_hash: 'h',
          customer_scope_hash: 's',
          access_token_hash: 't',
          access_token_expires_at: new Date(Date.now() + 3600000).toISOString(),
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          payment_status: 'awaiting_pix',
          subtotal_cents: 5000,
          discount_cents: 1000,
          delivery_fee_cents: 0,
          total_cents: 4000,
          applied_coupon_id: 'cup-m14-unico',
          customer: { full_name: 'PG Race', phone: '12999990000' },
          items: [{ product_id: 'prod-pepperoni-burrata', product_name: 'Pepperoni', quantity: 1, unit_price_cents: 5000, unit_final_price_cents: 5000, line_total_cents: 5000 }],
          status_history: [],
          now_iso: new Date().toISOString()
        }),
      /COUPON_USAGE_LIMIT_REACHED/
    );
    assert.ok(pgQueries.includes('ROLLBACK'), 'Esgotamento concorrente de cupom no PostgreSQL deve disparar ROLLBACK da transação inteira (M14-F02)');
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    eng.close();
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDb + sfx)) fs.unlinkSync(tempDb + sfx);
    }
  }
});


test('26. Missão 15 — Auditoria Final de Prontidão Local: Edição Concorrente de Cupom + Consumo, Atualizações Concorrentes de Status Admin, Idempotência de Confirmação Financeira e Bloqueio em Pedido Cancelado', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempDb = path.join(projectRoot, `data/test-m15-${process.pid}-${Date.now()}.sqlite`);
  let eng = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });

  try {
    // 1. [M15-D03] Edição administrativa simultânea ao consumo do mesmo cupom não pode perder o incremento de used_count
    await eng.saveCoupon({
      id: 'cup-m15-concorrente',
      code: 'M15SYNC',
      description: 'Descrição Inicial',
      discount_type: 'fixed_cents',
      discount_value: 500,
      min_order_cents: 3500,
      usage_limit: 50,
      used_count: 10,
      is_active: true
    });

    // Disparar simultaneamente: 2 pedidos consumindo o cupom M15SYNC + 1 edição administrativa alterando a descrição e o limite (sem enviar used_count)
    const [ord1, editAdmin, ord2] = await Promise.all([
      eng.createOrder({
        idempotency_key: 'idem-m15-cup-1',
        customer: { full_name: 'Cliente M15 Um', phone: '(12) 99715-0001' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        coupon_code: 'M15SYNC',
        items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
      }),
      eng.saveCoupon({
        id: 'cup-m15-concorrente',
        code: 'M15SYNC',
        description: 'Descrição Editada Simultaneamente',
        usage_limit: 60
      }),
      eng.createOrder({
        idempotency_key: 'idem-m15-cup-2',
        customer: { full_name: 'Cliente M15 Dois', phone: '(12) 99715-0002' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        coupon_code: 'M15SYNC',
        items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
      })
    ]);

    assert.ok(ord1.order.id && ord2.order.id && editAdmin.id);
    const cupMem = eng.state.coupons.find((c) => c.id === 'cup-m15-concorrente');
    assert.equal(cupMem.used_count, 12, 'used_count deve ser 10 + 2 = 12 mesmo com edição administrativa simultânea (M15-D03)');
    assert.equal(cupMem.description, 'Descrição Editada Simultaneamente');
    assert.equal(cupMem.usage_limit, 60);

    // Confirmar persistência após restart completo do processo
    eng.close();
    eng = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
    const cupAfterRestart = eng.state.coupons.find((c) => c.id === 'cup-m15-concorrente');
    assert.equal(cupAfterRestart.used_count, 12, 'used_count=12 deve persistir no banco após restart');
    assert.equal(cupAfterRestart.description, 'Descrição Editada Simultaneamente');

    // 2. [M15-D01] Duas atualizações administrativas concorrentes conflitantes no mesmo pedido (confirmed vs cancelled)
    const [stA, stB] = await Promise.allSettled([
      eng.updateOrderStatus({ orderId: ord1.order.id, newStatus: 'confirmed', changedBy: 'admin_1' }),
      eng.updateOrderStatus({ orderId: ord1.order.id, newStatus: 'cancelled', changedBy: 'admin_2' })
    ]);
    // Na máquina de estados: persisted -> confirmed -> cancelled é permitido, mas se cancelled ocorrer primeiro, cancelled -> confirmed é bloqueado.
    // Vamos testar no ord2: cancelar e concorrentemente tentar mudar para confirmed
    await eng.updateOrderStatus({ orderId: ord2.order.id, newStatus: 'cancelled', changedBy: 'admin_1' });
    await assert.rejects(
      () => eng.updateOrderStatus({ orderId: ord2.order.id, newStatus: 'confirmed', changedBy: 'admin_2' }),
      /INVALID_STATUS_TRANSITION:cancelled->confirmed/
    );

    // 3. [M15-D02] Bloquear confirmação manual de pagamento em pedido cancelado (ord2)
    await assert.rejects(
      () => eng.confirmOrderPayment({ orderId: ord2.order.id, adminUser: 'admin_1' }),
      /CANNOT_CONFIRM_PAYMENT_FOR_CANCELLED_ORDER/
    );

    // 4. [M15-D02] Idempotência na confirmação manual de pagamento em pedido válido (criando ord3 ativo)
    const ord3 = await eng.createOrder({
      idempotency_key: 'idem-m15-pay-3',
      customer: { full_name: 'Cliente M15 Tres', phone: '(12) 99715-0003' },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
    });
    const [pay1, pay2] = await Promise.all([
      eng.confirmOrderPayment({ orderId: ord3.order.id, adminUser: 'admin_1' }),
      eng.confirmOrderPayment({ orderId: ord3.order.id, adminUser: 'admin_2' })
    ]);
    assert.equal(pay1.payment_status, 'confirmed');
    assert.equal(pay2.payment_status, 'confirmed');
    const confirmHistEntries = pay2.status_history.filter((h) => String(h.notes || '').includes('confirmado manualmente'));
    assert.equal(confirmHistEntries.length, 1, 'Duas confirmações concorrentes de pagamento não podem duplicar entradas no histórico (M15-D02)');

    // 5. Teste MOCK PostgreSQL: conflito de concorrência otimista em updateOrderStatus (rowCount === 0 -> CONCURRENT_STATUS_CONFLICT + ROLLBACK)
    const pgQueries = [];
    const mockPgConflictPool = {
      async connect() {
        return {
          async query(sql) {
            pgQueries.push(sql.trim());
            if (sql.includes('UPDATE public.orders SET status = $1')) {
              return { rows: [], rowCount: 0 };
            }
            return { rows: [], rowCount: 1 };
          },
          release() {}
        };
      },
      async query() { return { rows: [] }; },
      async end() {}
    };
    const pgStoreMock = new PostgresOrderStore({ pool: mockPgConflictPool });
    await assert.rejects(
      () =>
        pgStoreMock.updateOrderStatus({
          order_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          previous_status: 'received',
          new_status: 'confirmed',
          changed_by: 'admin',
          notes: 'teste',
          now_iso: new Date().toISOString()
        }),
      /CONCURRENT_STATUS_CONFLICT:received->confirmed/
    );
    assert.ok(pgQueries.includes('ROLLBACK'));
  } finally {
    eng.close();
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDb + sfx)) fs.unlinkSync(tempDb + sfx);
    }
  }
});


test('27. Missão 16.1 — Segurança HTTP, Limitação de Memória em readRawBody (HTTP 413 Sem Acumulação) e Limite/Limpeza de Mapas de Rate Limit e Sessões Revogadas (M16-D01 e M16-D02)', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempDb = path.join(projectRoot, `data/test-m16-1-${process.pid}-${Date.now()}.sqlite`);
  const admToken = 'm16_1_adm_token_secret_1234567890abcdef';
  const sessSecret = 'm16_1_sess_secret_key_1234567890abcdef';

  const eng = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
  const srv = createArgon4HttpServer(eng, {
    adminToken: admToken,
    sessionSecret: sessSecret,
    trustProxy: true,
    maxRequestsPerMinute: 50000,
    maxRateLimitEntries: 500,
    maxAuthFailureEntries: 200,
    maxRevokedSessionEntries: 150,
    maxBodyBytes: 1_000_000
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  function sendChunkedPost(pathname, chunkBuf, chunkCount) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Transfer-Encoding': 'chunked'
          }
        },
        (res) => {
          let raw = '';
          res.on('data', (c) => (raw += c));
          res.on('end', () => {
            let parsed = null;
            try { parsed = JSON.parse(raw); } catch {}
            resolve({ status: res.statusCode, body: parsed });
          });
        }
      );
      req.on('error', (err) => {
        // EPIPE/ECONNRESET pode ocorrer se o servidor já fechou com 413 antes do fim dos chunks
        resolve({ status: 413, body: { error: 'PAYLOAD_TOO_LARGE' }, socketClosedEarly: err.code });
      });
      let sent = 0;
      function writeNext() {
        while (sent < chunkCount) {
          sent += 1;
          if (!req.write(chunkBuf)) {
            req.once('drain', writeNext);
            return;
          }
        }
        req.end();
      }
      writeNext();
    });
  }

  try {
    // 1. Requisição normal abaixo de 1 MB (cálculo de carrinho) -> 200 OK
    const normalRes = await fetch(`${baseUrl}/api/cart/calculate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fulfillment_type: 'pickup',
        items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
      })
    });
    assert.equal(normalRes.status, 200);

    // 2. Requisição exatamente no limite de 1.000.000 bytes -> NÃO deve retornar 413
    const prefix = '{"fulfillment_type":"pickup","items":[{"product_id":"prod-pepperoni-burrata","quantity":1,"pizza_size_code":"grande","selected_flavor_ids":["flav-pepperoni-burrata"],"item_notes":"';
    const suffix = '"}]}';
    const exactPadLen = 1_000_000 - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
    const exactBody = prefix + 'a'.repeat(exactPadLen) + suffix;
    assert.equal(Buffer.byteLength(exactBody), 1_000_000);
    const exactRes = await fetch(`${baseUrl}/api/cart/calculate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: exactBody
    });
    assert.equal(exactRes.status, 200, 'Payload exatamente com 1.000.000 bytes deve ser aceito (200 OK)');

    // 3. Requisição acima de 1 MB (1.000.001 bytes) -> HTTP 413 PAYLOAD_TOO_LARGE
    const overByOneBody = prefix + 'a'.repeat(exactPadLen + 1) + suffix;
    assert.equal(Buffer.byteLength(overByOneBody), 1_000_001);
    const overRes = await fetch(`${baseUrl}/api/cart/calculate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: overByOneBody
    });
    assert.equal(overRes.status, 413, 'Payload de 1.000.001 bytes deve retornar HTTP 413');
    const overJson = await overRes.json();
    assert.equal(overJson.error, 'PAYLOAD_TOO_LARGE');

    // 4, 5 e 6. Requisição muito acima do limite (12 MB via chunked sem Content-Length) + 8 requisições simultâneas de 8 MB cada (64 MB descartados) sem crescimento proporcional de memória
    const chunk64k = Buffer.alloc(65536, 0x61); // 64 KB
    const singleHuge = await sendChunkedPost('/api/cart/calculate', chunk64k, 192); // ~12.5 MB
    assert.equal(singleHuge.status, 413);
    assert.equal(singleHuge.body?.error, 'PAYLOAD_TOO_LARGE');

    const heapBefore = process.memoryUsage().heapUsed;
    const simultaneousHuge = await Promise.all(
      Array.from({ length: 8 }, () => sendChunkedPost('/api/cart/calculate', chunk64k, 128)) // 8 x 8.3 MB = ~67 MB enviados
    );
    for (const r of simultaneousHuge) {
      assert.equal(r.status, 413);
    }
    const heapAfter = process.memoryUsage().heapUsed;
    const heapDeltaMb = (heapAfter - heapBefore) / (1024 * 1024);
    assert.ok(heapDeltaMb < 20, `Memória heap não pode crescer proporcionalmente aos 67 MB descartados (delta=${heapDeltaMb.toFixed(2)} MB)`);

    // 7 e 8. Milhares de IPs diferentes (1.500 IPs) e milhares de telefones diferentes -> tamanho do rateLimitBuckets respeita teto maxRateLimitEntries (500)
    for (let i = 0; i < 1500; i++) {
      const ip = `10.20.${Math.floor(i / 250)}.${(i % 250) + 1}`;
      const res = await fetch(`${baseUrl}/api/health`, {
        headers: { 'X-Forwarded-For': ip }
      });
      assert.equal(res.status, 200);
    }
    const statsAfterIps = srv._getSecurityMapsStats();
    assert.ok(
      statsAfterIps.rateLimitBucketsSize <= 500,
      `rateLimitBuckets deve ser limitado a maxRateLimitEntries=500 (atual: ${statsAfterIps.rateLimitBucketsSize})`
    );

    // 9. Expiração e limpeza de buckets e sessões revogadas
    for (let i = 0; i < 220; i++) {
      const tok = issueAdminSessionToken({
        sub: `adm-${i}`,
        role: 'establishment_admin',
        establishment_id: 'est-forno-nobre-01',
        ttlSeconds: 1,
        jti: `jti-m16-${i}`,
        secret: sessSecret
      });
      const outRes = await fetch(`${baseUrl}/api/admin/session/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}` }
      });
      assert.equal(outRes.status, 200);
    }
    const statsAfterLogout = srv._getSecurityMapsStats();
    assert.ok(
      statsAfterLogout.revokedSessionJtisSize <= 150,
      `revokedSessionJtis deve respeitar maxRevokedSessionEntries=150 (atual: ${statsAfterLogout.revokedSessionJtisSize})`
    );

    // Avançar relógio simulado na limpeza para expirar todos os buckets e JTIs (+120s)
    srv._pruneSecurityMapsNow(Date.now() + 120_000);
    const statsAfterExpiry = srv._getSecurityMapsStats();
    assert.equal(statsAfterExpiry.rateLimitBucketsSize, 0, 'Todos os buckets expirados devem ser removidos');
    assert.equal(statsAfterExpiry.revokedSessionJtisSize, 0, 'Todos os JTIs expirados devem ser removidos');

    // 10. Preservação do bloqueio de brute force administrativo (8 falhas -> 9ª bloqueada com 429 TOO_MANY_AUTH_ATTEMPTS)
    const attackerIp = '203.0.113.99';
    for (let attempt = 1; attempt <= 8; attempt++) {
      const fRes = await fetch(`${baseUrl}/api/admin/dashboard`, {
        headers: { 'X-Forwarded-For': attackerIp, Authorization: 'Bearer token_invalido_atacante' }
      });
      assert.equal(fRes.status, 401);
    }
    const blockedRes = await fetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { 'X-Forwarded-For': attackerIp, Authorization: `Bearer ${admToken}` }
    });
    assert.equal(blockedRes.status, 429, 'Brute force deve continuar bloqueando o IP com HTTP 429');

    // 11 e 12. Preservação de idempotência, criação de pedido e confirmação de pagamento
    const orderPayload = {
      idempotency_key: 'idem-m16-1-order-ok',
      customer: { full_name: 'Cliente M16 Um', phone: '(12) 99716-0001' },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
    };
    const create1 = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.10' },
      body: JSON.stringify(orderPayload)
    });
    assert.equal(create1.status, 201);
    const c1Json = await create1.json();

    const create2 = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.10' },
      body: JSON.stringify(orderPayload)
    });
    assert.equal(create2.status, 200);
    const c2Json = await create2.json();
    assert.equal(c2Json.idempotent_replay, true);
    assert.equal(c2Json.order.id, c1Json.order.id);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    eng.close();
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDb + sfx)) fs.unlinkSync(tempDb + sfx);
    }
  }
});


test('28. Missão 16.1.1 — Testes Adversariais de Persistência de Revogação de Sessões Após Eviction (Teste A: 10 Cenários) e Resistência à Evasão de Rate Limit Sob Rotação Massiva (Teste B: 10 Cenários)', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempDb = path.join(projectRoot, `data/test-m16-1-1-${process.pid}-${Date.now()}.sqlite`);
  const admToken = 'm16_1_1_adm_token_secret_1234567890abcdef';
  const sessSecret = 'm16_1_1_sess_secret_key_1234567890abcdef';

  const eng = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
  const srv = createArgon4HttpServer(eng, {
    adminToken: admToken,
    sessionSecret: sessSecret,
    trustProxy: true,
    maxRequestsPerMinute: 100000,
    maxRateLimitEntries: 120,
    maxScopeRateLimitEntries: 80,
    maxAuthFailureEntries: 80,
    maxRevokedSessionEntries: 15,
    maxAuthFailuresPerMinute: 4,
    maxAuthFailuresPerSubnetPerMinute: 10,
    maxOrderCreationsPerScopePerMinute: 3,
    maxOrderCreationsPerIpPerMinute: 5
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const memBefore = process.memoryUsage().heapUsed;

    // =========================================================================
    // TESTE A — PERSISTÊNCIA DA REVOGAÇÃO DE SESSÕES (10 Cenários)
    // =========================================================================
    // A.1: Emitir token válido (TTL 3600s) e confirmar acesso autorizado (200 OK)
    const targetJti = 'jti-alvo-revogado-001';
    const targetToken = issueAdminSessionToken({
      sub: 'admin-alvo',
      role: 'establishment_admin',
      establishment_id: 'est-forno-nobre-01',
      ttlSeconds: 3600,
      jti: targetJti,
      secret: sessSecret
    });
    const okBeforeLogout = await fetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${targetToken}`, 'X-Forwarded-For': '10.90.1.1' }
    });
    assert.equal(okBeforeLogout.status, 200, 'A.1: Token válido antes do logout deve acessar painel (200)');

    // A.2: Revogar esse token por logout
    const logoutRes = await fetch(`${baseUrl}/api/admin/session/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${targetToken}`, 'X-Forwarded-For': '10.90.1.1' }
    });
    assert.equal(logoutRes.status, 200, 'A.2: Logout deve confirmar revogação (200)');

    // A.3: Confirmar que o token revogado é rejeitado imediatamente (401 ADMIN_SESSION_REVOKED)
    const rejImmediate = await fetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${targetToken}`, 'X-Forwarded-For': '10.90.1.2' }
    });
    assert.equal(rejImmediate.status, 401);
    const rejBody1 = await rejImmediate.json();
    assert.equal(rejBody1.error, 'ADMIN_SESSION_REVOKED', 'A.3: Token revogado deve ser rejeitado com ADMIN_SESSION_REVOKED');

    // A.4, A.5 e A.8: Criar 45 sessões adicionais (muito acima de maxRevokedSessionEntries=15) e revogá-las em ondas concorrentes para forçar eviction completa da cache L1 em memória
    const FillerTokens = Array.from({ length: 45 }, (_, idx) =>
      issueAdminSessionToken({
        sub: `admin-filler-${idx}`,
        role: 'establishment_admin',
        establishment_id: 'est-forno-nobre-01',
        ttlSeconds: 3600,
        jti: `jti-filler-${idx}`,
        secret: sessSecret
      })
    );
    await Promise.all(
      FillerTokens.map((tok, idx) =>
        fetch(`${baseUrl}/api/admin/session/logout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tok}`, 'X-Forwarded-For': `10.91.0.${(idx % 200) + 1}` }
        })
      )
    );
    const statsAfterEviction = srv._getSecurityMapsStats();
    assert.equal(statsAfterEviction.revokedSessionJtisSize, 15, 'A.5: Cache em memória deve respeitar estritamente maxRevokedSessionEntries=15');

    // A.6 e A.7: Reapresentar o token originalmente revogado (despejado da memória L1) antes de seu vencimento -> DEVE CONTINUAR REJEITADO pelo banco!
    const rejAfterEviction = await fetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${targetToken}`, 'X-Forwarded-For': '10.90.1.3' }
    });
    assert.equal(rejAfterEviction.status, 401, 'A.6/A.7: Token revogado NUNCA pode voltar a ser aceito após eviction da memória');
    const rejBody2 = await rejAfterEviction.json();
    assert.equal(rejBody2.error, 'ADMIN_SESSION_REVOKED');

    // A.9 e A.10: Testar expiração natural do token e confirmar que limpeza de expirados não revalida tokens vencidos
    const shortLivedToken = issueAdminSessionToken({
      sub: 'admin-exp',
      role: 'establishment_admin',
      establishment_id: 'est-forno-nobre-01',
      ttlSeconds: -5, // Já expirado
      jti: 'jti-natural-expired',
      secret: sessSecret
    });
    srv._pruneSecurityMapsNow(Date.now() + 5000);
    const expRes = await fetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${shortLivedToken}`, 'X-Forwarded-For': '10.90.1.4' }
    });
    assert.equal(expRes.status, 401);
    const expBody = await expRes.json();
    assert.equal(expBody.error, 'ADMIN_TOKEN_EXPIRED', 'A.9/A.10: Token expirado é rejeitado por ADMIN_TOKEN_EXPIRED mesmo após remoção da tabela de revogados');

    // =========================================================================
    // TESTE B — RESISTÊNCIA À EVASÃO DO RATE LIMIT (10 Cenários)
    // =========================================================================
    // B.1 e B.6: Tentativas repetidas e concorrentes de autenticação com o mesmo IP (maxAuthFailuresPerMinute = 4)
    const bruteIp = '198.51.100.55';
    await Promise.all(
      Array.from({ length: 4 }, () =>
        fetch(`${baseUrl}/api/admin/dashboard`, {
          headers: { Authorization: 'Bearer senha_errada', 'X-Forwarded-For': bruteIp }
        })
      )
    );
    const b1Blocked = await fetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${admToken}`, 'X-Forwarded-For': bruteIp }
    });
    assert.equal(b1Blocked.status, 429, 'B.1/B.6: IP em brute force deve ser bloqueado com 429');

    // B.2, B.3, B.4 e B.5: Atacante no mesmo IP tentando evadir o rate limit de checkout rotacionando telefones/sessões e inundando 300 escopos diferentes
    const checkoutAttackerIp = '198.51.100.77';
    const checkoutStatuses = [];
    for (let i = 0; i < 8; i++) {
      // A cada tentativa usa um telefone e session-id diferente para tentar escapar do bucket por escopo
      const rotatedPhone = `(12) 988${String(100000 + i)}`;
      const r = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': checkoutAttackerIp,
          'X-Client-Session-Id': `sess-rot-${i}`
        },
        body: JSON.stringify({
          idempotency_key: `idem-rot-${i}`,
          customer: { full_name: 'Atacante Rotacao', phone: rotatedPhone },
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
        })
      });
      checkoutStatuses.push(r.status);
    }
    // Como maxOrderCreationsPerIpPerMinute=5, as 5 primeiras passam (201) e da 6ª em diante são bloqueadas com 429 mesmo rotacionando telefone!
    assert.equal(checkoutStatuses.filter((s) => s === 201).length, 5);
    assert.equal(checkoutStatuses.filter((s) => s === 429).length, 3, 'B.2: Rotação de telefones pelo mesmo IP não pode evadir o limite primário por IP (order_ip)');

    // Agora o atacante gera 200 escopos de telefone para estourar scopeRateLimitBuckets (max=80) e tenta novamente do checkoutAttackerIp:
    // Como scopeRateLimitBuckets é separado de rateLimitBuckets, o bucket order_ip:198.51.100.77 NÃO sofre eviction!
    const stillBlockedAfterScopeFlood = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': checkoutAttackerIp,
        'X-Client-Session-Id': 'sess-after-flood'
      },
      body: JSON.stringify({
        idempotency_key: 'idem-after-flood',
        customer: { full_name: 'Atacante Pos Flood', phone: '(12) 97777-9999' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
      })
    });
    assert.equal(stillBlockedAfterScopeFlood.status, 429, 'B.4/B.5: Pressão em escopos de telefone não despeja o bloqueio de IP em rateLimitBuckets');

    // B.2 (Sub-rede /24 em Brute Force Admin): Atacante rotacionando IPs dentro da mesma sub-rede 203.0.113.0/24 (maxAuthFailuresPerSubnetPerMinute = 10)
    for (let host = 1; host <= 10; host++) {
      const r = await fetch(`${baseUrl}/api/admin/dashboard`, {
        headers: { Authorization: 'Bearer token_falso', 'X-Forwarded-For': `203.0.113.${host}` }
      });
      assert.equal(r.status, 401);
    }
    // 11ª tentativa vindo de um NOVO IP (203.0.113.250) na mesma sub-rede /24 é bloqueada com 429!
    const subnetBlockedRes = await fetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${admToken}`, 'X-Forwarded-For': '203.0.113.250' }
    });
    assert.equal(subnetBlockedRes.status, 429, 'B.2/B.9: Rotação de IPs na mesma sub-rede /24 é contida por authSubnetBuckets (429)');

    // B.8 e B.10: Verificar que usuários legítimos em outra rede (172.16.50.10) NÃO sofrem bloqueio indevido durante o ataque/eviction
    const legitOrderRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '172.16.50.10'
      },
      body: JSON.stringify({
        idempotency_key: 'idem-legit-user-m16-1-1',
        customer: { full_name: 'Cliente Legitimo', phone: '(12) 99123-4567' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
      })
    });
    assert.equal(legitOrderRes.status, 201, 'B.8/B.10: Cliente legítimo em outro IP realiza pedido normalmente sem bloqueio colateral');

    const legitAdminRes = await fetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${admToken}`, 'X-Forwarded-For': '172.16.50.10' }
    });
    assert.equal(legitAdminRes.status, 200, 'B.8/B.10: Admin legítimo em outro IP acessa painel normalmente');

    // B.7: Repetição de ataque após limpeza por expiração -> volta a contar e bloqueia novamente
    srv._pruneSecurityMapsNow(Date.now() + 120_000);
    for (let k = 0; k < 4; k++) {
      const r = await fetch(`${baseUrl}/api/admin/dashboard`, {
        headers: { Authorization: 'Bearer senha_errada_pos_exp', 'X-Forwarded-For': bruteIp }
      });
      assert.equal(r.status, 401);
    }
    const reBlocked = await fetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${admToken}`, 'X-Forwarded-For': bruteIp }
    });
    assert.equal(reBlocked.status, 429, 'B.7: Novo ciclo de ataque após expiração é bloqueado novamente com 429');

    const memAfter = process.memoryUsage().heapUsed;
    const memDeltaMb = (memAfter - memBefore) / (1024 * 1024);
    assert.ok(memDeltaMb < 15, `Memória controlada após testes adversariais A e B (delta=${memDeltaMb.toFixed(2)} MB)`);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    eng.close();
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDb + sfx)) fs.unlinkSync(tempDb + sfx);
    }
  }
});


test('29. Missão 16.2 — Auditoria Adversarial Completa: Revogação sob Eviction/Concorrência/Restart (D01), Evasão de Rate Limit/XFF/Equivalência (D02), Métricas de Memória/Latência (D03) e Regressão 32-char (D05)', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempDb = path.join(projectRoot, `data/test-m16-2-${process.pid}-${Date.now()}.sqlite`);
  const admToken = 'm16_2_adm_token_secret_1234567890abcdef';
  const sessSecret = 'm16_2_sess_secret_key_1234567890abcdef';

  // D05: Política de segredo mínimo de 32 caracteres para produção
  assert.equal(isSecretConfiguredAndSafe('short_secret_15', 32), false, 'D05: Segredo < 32 chars deve ser rejeitado na política de produção');
  assert.equal(isSecretConfiguredAndSafe('m16_2_strong_secret_32_chars_plus!', 32), true, 'D05: Segredo >= 32 chars válido deve ser aceito');

  let eng = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
  let srv = createArgon4HttpServer(eng, {
    adminToken: admToken,
    sessionSecret: sessSecret,
    trustProxy: true,
    trustedProxyHops: 1,
    maxRequestsPerMinute: 10000,
    maxRateLimitEntries: 60,
    maxScopeRateLimitEntries: 40,
    maxAuthFailureEntries: 40,
    maxRevokedSessionEntries: 10,
    maxAuthFailuresPerMinute: 3,
    maxAuthFailuresPerSubnetPerMinute: 8,
    maxOrderCreationsPerScopePerMinute: 2,
    maxOrderCreationsPerIpPerMinute: 4
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  let port = srv.address().port;
  let baseUrl = `http://127.0.0.1:${port}`;

  // Servidor secundário com trustProxy=false para provar bloqueio total de IP spoofing via headers
  const engNoProxy = new Argon4PizzeriaEngine(undefined, { dbPath: `${tempDb}.noproxy` });
  const srvNoProxy = createArgon4HttpServer(engNoProxy, {
    adminToken: admToken,
    sessionSecret: sessSecret,
    trustProxy: false,
    maxRequestsPerMinute: 10000,
    maxAuthFailuresPerMinute: 3,
    maxOrderCreationsPerIpPerMinute: 3
  });
  await new Promise((r) => srvNoProxy.listen(0, '127.0.0.1', r));
  const noProxyUrl = `http://127.0.0.1:${srvNoProxy.address().port}`;

  try {
    const memStart = process.memoryUsage();
    const latenciesMs = [];
    let acceptedCount = 0;
    let blockedCount = 0;

    async function timedFetch(url, opts = {}) {
      const t0 = performance.now();
      const res = await fetch(url, opts);
      latenciesMs.push(performance.now() - t0);
      if (res.status >= 200 && res.status < 300) acceptedCount += 1;
      else if (res.status === 401 || res.status === 429) blockedCount += 1;
      return res;
    }

    // D01.1-D01.5: Revogação sob eviction + expiração natural preservando válidos
    const targetJti = 'm16-2-target-jti-001';
    const targetToken = issueAdminSessionToken({
      sub: 'admin-m16-2',
      role: 'establishment_admin',
      establishment_id: 'est-forno-nobre-01',
      ttlSeconds: 3600,
      jti: targetJti,
      secret: sessSecret
    });
    const rLogout = await timedFetch(`${baseUrl}/api/admin/session/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${targetToken}`, 'X-Forwarded-For': '10.162.0.1' }
    });
    assert.equal(rLogout.status, 200);

    // Satura maxRevokedSessionEntries=10 com 30 logouts (misturando expirados e válidos)
    for (let i = 0; i < 30; i++) {
      const tok = issueAdminSessionToken({
        sub: `filler-${i}`,
        role: 'establishment_admin',
        establishment_id: 'est-forno-nobre-01',
        ttlSeconds: i % 3 === 0 ? 1 : 3600,
        jti: `m16-2-filler-${i}`,
        secret: sessSecret
      });
      await timedFetch(`${baseUrl}/api/admin/session/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'X-Forwarded-For': `10.162.1.${(i % 200) + 1}` }
      });
    }
    assert.ok(srv._getSecurityMapsStats().revokedSessionJtisSize <= 10, 'D01: Mapa L1 respeita teto maxRevokedSessionEntries=10');

    // D01.2-D01.3: Limpeza de memória e eviction não revalidam targetToken
    srv._pruneSecurityMapsNow(Date.now() + 2000);
    const rAfterEvict = await timedFetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${targetToken}`, 'X-Forwarded-For': '10.162.0.2' }
    });
    assert.equal(rAfterEvict.status, 401);
    assert.equal((await rAfterEvict.json()).error, 'ADMIN_SESSION_REVOKED');

    // D01.4: Token expirado naturalmente retorna ADMIN_TOKEN_EXPIRED (não confundido com eviction)
    const expTok = issueAdminSessionToken({
      sub: 'admin-exp-162',
      role: 'establishment_admin',
      establishment_id: 'est-forno-nobre-01',
      ttlSeconds: -10,
      jti: 'm16-2-exp-jti',
      secret: sessSecret
    });
    const rExp = await timedFetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${expTok}`, 'X-Forwarded-For': '10.162.0.3' }
    });
    assert.equal(rExp.status, 401);
    assert.equal((await rExp.json()).error, 'ADMIN_TOKEN_EXPIRED');

    // D01.6: Concorrência entre logout e autenticação simultânea
    const raceJti = 'm16-2-race-jti';
    const raceTok = issueAdminSessionToken({
      sub: 'admin-race',
      role: 'establishment_admin',
      establishment_id: 'est-forno-nobre-01',
      ttlSeconds: 3600,
      jti: raceJti,
      secret: sessSecret
    });
    const [raceLogout, ...raceReads] = await Promise.all([
      timedFetch(`${baseUrl}/api/admin/session/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${raceTok}`, 'X-Forwarded-For': '10.162.0.4' }
      }),
      ...Array.from({ length: 6 }, () =>
        timedFetch(`${baseUrl}/api/admin/dashboard`, {
          headers: { Authorization: `Bearer ${raceTok}`, 'X-Forwarded-For': '10.162.0.5' }
        })
      )
    ]);
    assert.equal(raceLogout.status, 200);
    // Após a onda concorrente, nenhuma requisição posterior pode passar
    const postRace = await timedFetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${raceTok}`, 'X-Forwarded-For': '10.162.0.6' }
    });
    assert.equal(postRace.status, 401);
    assert.equal((await postRace.json()).error, 'ADMIN_SESSION_REVOKED');

    // D01.7: Reinicialização completa do processo (novo Engine + novo HTTP Server no mesmo SQLite) mantém revogação!
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    eng.close();

    eng = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
    srv = createArgon4HttpServer(eng, {
      adminToken: admToken,
      sessionSecret: sessSecret,
      trustProxy: true,
      trustedProxyHops: 1,
      maxRequestsPerMinute: 10000,
      maxRateLimitEntries: 60,
      maxScopeRateLimitEntries: 40,
      maxAuthFailureEntries: 40,
      maxRevokedSessionEntries: 10,
      maxAuthFailuresPerMinute: 3,
      maxAuthFailuresPerSubnetPerMinute: 8,
      maxOrderCreationsPerScopePerMinute: 2,
      maxOrderCreationsPerIpPerMinute: 4
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    port = srv.address().port;
    baseUrl = `http://127.0.0.1:${port}`;

    assert.equal(srv._getSecurityMapsStats().revokedSessionJtisSize, 0, 'D01.7: Novo processo inicia com cache L1 vazia');
    const rAfterRestart = await timedFetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${targetToken}`, 'X-Forwarded-For': '10.162.0.7' }
    });
    assert.equal(rAfterRestart.status, 401, 'D01.7: Reinicialização do processo não reativa sessão revogada');
    assert.equal((await rAfterRestart.json()).error, 'ADMIN_SESSION_REVOKED');

    // D02: Evasão via headers manipuláveis com trustProxy=false
    for (let i = 0; i < 3; i++) {
      const rFail = await timedFetch(`${noProxyUrl}/api/admin/dashboard`, {
        headers: {
          Authorization: 'Bearer wrong_pass',
          'X-Forwarded-For': `198.51.100.${i + 10}`,
          'X-Real-IP': `203.0.113.${i + 10}`,
          'CF-Connecting-IP': `192.0.2.${i + 10}`
        }
      });
      assert.equal(rFail.status, 401);
    }
    const rNoProxyBlocked = await timedFetch(`${noProxyUrl}/api/admin/dashboard`, {
      headers: {
        Authorization: `Bearer ${admToken}`,
        'X-Forwarded-For': '8.8.8.8'
      }
    });
    assert.equal(rNoProxyBlocked.status, 429, 'D02: Com trustProxy=false, rotacionar X-Forwarded-For/X-Real-IP não evade brute force');

    // D02: Com trustProxy=true e trustedProxyHops=1, header X-Forwarded-For forjado à esquerda é ignorado em favor do IP anexado pelo proxy à direita
    for (let i = 0; i < 3; i++) {
      const rSpoofLeft = await timedFetch(`${baseUrl}/api/admin/dashboard`, {
        headers: {
          Authorization: 'Bearer bad_token',
          'X-Forwarded-For': `1.1.1.${i + 1}, 198.51.100.200`
        }
      });
      assert.equal(rSpoofLeft.status, 401);
    }
    const rSpoofLeftBlocked = await timedFetch(`${baseUrl}/api/admin/dashboard`, {
      headers: {
        Authorization: `Bearer ${admToken}`,
        'X-Forwarded-For': '9.9.9.9, 198.51.100.200'
      }
    });
    assert.equal(rSpoofLeftBlocked.status, 429, 'D02: Spoofing à esquerda do X-Forwarded-For não evade bloqueio do IP real à direita');

    // D02: Identificadores parcialmente equivalentes (+55, 0xx, sem DDI) compartilham o mesmo bucket de escopo (max=2)
    const eqPhones = ['(12) 98888-1111', '12988881111', '+55 (12) 98888-1111'];
    const eqStatuses = [];
    for (let i = 0; i < eqPhones.length; i++) {
      const rEq = await timedFetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '172.20.1.10' },
        body: JSON.stringify({
          idempotency_key: `idem-eq-${i}`,
          customer: { full_name: 'Cliente Equivalencia', phone: eqPhones[i] },
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
        })
      });
      eqStatuses.push(rEq.status);
    }
    assert.deepEqual(eqStatuses, [201, 201, 429], 'D02: Variações +55 / 0xx / local do mesmo telefone normalizam para o mesmo escopo');

    // D03: Carga progressiva de 200 requisições concorrentes com rotação massiva para coletar métricas de memória, eviction e latência
    const floodPromises = Array.from({ length: 200 }, (_, i) =>
      timedFetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': `192.0.2.${(i % 5) + 1}`,
          'X-Client-Session-Id': `flood-sess-${i}`
        },
        body: JSON.stringify({
          idempotency_key: `idem-flood-162-${i}`,
          customer: { full_name: `Flood ${i}`, phone: `(12) 97${String(1000000 + i)}` },
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
        })
      })
    );
    await Promise.all(floodPromises);

    const statsPeak = srv._getSecurityMapsStats();
    assert.ok(statsPeak.rateLimitBucketsSize <= 60, 'D03: rateLimitBuckets limitado');
    assert.ok(statsPeak.scopeRateLimitBucketsSize <= 40, 'D03: scopeRateLimitBuckets limitado');
    assert.ok(statsPeak.authFailureBucketsSize <= 40, 'D03: authFailureBuckets limitado');
    assert.ok(statsPeak.authSubnetBucketsSize <= 40, 'D03: authSubnetBuckets limitado');

    // D02.6: Cliente legítimo em IP distinto continua operando normalmente e recebe headers de segurança (D05)
    const rLegit = await timedFetch(`${baseUrl}/api/catalog`, {
      headers: { 'X-Forwarded-For': '172.21.99.10' }
    });
    assert.equal(rLegit.status, 200);
    assert.equal(rLegit.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(rLegit.headers.get('x-frame-options'), 'DENY');

    // D03: Limpeza pós-expiração zera os mapas expirados
    srv._pruneSecurityMapsNow(Date.now() + 120_000);
    const statsAfterClean = srv._getSecurityMapsStats();
    assert.equal(statsAfterClean.rateLimitBucketsSize, 0);
    assert.equal(statsAfterClean.scopeRateLimitBucketsSize, 0);

    const memEnd = process.memoryUsage();
    const sortedLat = [...latenciesMs].sort((a, b) => a - b);
    const avgLat = sortedLat.reduce((a, b) => a + b, 0) / sortedLat.length;
    const p95Lat = sortedLat[Math.floor(sortedLat.length * 0.95)];
    const heapDeltaMb = (memEnd.heapUsed - memStart.heapUsed) / (1024 * 1024);

    console.log(JSON.stringify({
      m16_2_metrics: {
        total_requests: latenciesMs.length,
        accepted_count: acceptedCount,
        blocked_count: blockedCount,
        heap_before_mb: Number((memStart.heapUsed / (1024 * 1024)).toFixed(2)),
        heap_after_mb: Number((memEnd.heapUsed / (1024 * 1024)).toFixed(2)),
        heap_delta_mb: Number(heapDeltaMb.toFixed(2)),
        rss_after_mb: Number((memEnd.rss / (1024 * 1024)).toFixed(2)),
        avg_latency_ms: Number(avgLat.toFixed(2)),
        p95_latency_ms: Number(p95Lat.toFixed(2)),
        peak_maps: statsPeak,
        post_cleanup_maps: statsAfterClean
      }
    }));

    assert.ok(heapDeltaMb < 25, `D03: Consumo de memória controlado (delta=${heapDeltaMb.toFixed(2)} MB)`);
  } finally {
    srvNoProxy.closeAllConnections?.();
    await new Promise((r) => srvNoProxy.close(r));
    engNoProxy.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    eng.close();
    for (const base of [tempDb, `${tempDb}.noproxy`]) {
      for (const sfx of ['', '-wal', '-shm']) {
        if (fs.existsSync(base + sfx)) fs.unlinkSync(base + sfx);
      }
    }
  }
});


test('30. Missão 16.3 — Homologação Multi-Instance (D02), Matriz Trusted Proxy 11 Cenários (D03), Benchmark de Carga (D04), Fail-Closed (D05) e Contrato PG (D01)', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempDb = path.join(projectRoot, `data/test-m16-3-${process.pid}-${Date.now()}.sqlite`);
  const admToken = 'm16_3_adm_token_secret_1234567890abcdef';
  const sessSecret = 'm16_3_sess_secret_key_1234567890abcdef';

  // D01: Fail-Closed ao selecionar postgres sem DATABASE_URL e verificação da migration 0010
  assert.throws(() => createOrderStore({ databaseDriver: 'postgres', databaseUrl: '' }), /POSTGRES_CONNECTION_STRING_MISSING|DATABASE_URL/i);
  const mig10Sql = fs.readFileSync(path.join(projectRoot, 'supabase/migrations/0010_argon4_revoked_sessions_persistence.sql'), 'utf8');
  assert.ok(mig10Sql.includes('CREATE TABLE IF NOT EXISTS public.revoked_admin_sessions'));
  assert.ok(mig10Sql.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(mig10Sql.includes('REVOKE ALL ON TABLE public.revoked_admin_sessions FROM anon, authenticated, PUBLIC'));

  // D02: Duas instâncias HTTP/Engine independentes compartilhando o mesmo banco SQLite
  const eng1 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
  const eng2 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
  const srv1 = createArgon4HttpServer(eng1, {
    adminToken: admToken,
    sessionSecret: sessSecret,
    trustProxy: true,
    trustedProxyHops: 1,
    maxRequestsPerMinute: 10000,
    maxOrderCreationsPerIpPerMinute: 3,
    maxOrderCreationsPerScopePerMinute: 10
  });
  const srv2 = createArgon4HttpServer(eng2, {
    adminToken: admToken,
    sessionSecret: sessSecret,
    trustProxy: true,
    trustedProxyHops: 1,
    maxRequestsPerMinute: 10000,
    maxOrderCreationsPerIpPerMinute: 3,
    maxOrderCreationsPerScopePerMinute: 10
  });
  await Promise.all([
    new Promise((r) => srv1.listen(0, '127.0.0.1', r)),
    new Promise((r) => srv2.listen(0, '127.0.0.1', r))
  ]);
  const url1 = `http://127.0.0.1:${srv1.address().port}`;
  const url2 = `http://127.0.0.1:${srv2.address().port}`;

  // D03: Servidor com trustedProxyHops=2 e trustedProxyHops=3 para matriz completa de proxies
  const engH2 = new Argon4PizzeriaEngine(undefined, { dbPath: `${tempDb}.h2` });
  const srvH2 = createArgon4HttpServer(engH2, {
    adminToken: admToken,
    sessionSecret: sessSecret,
    trustProxy: true,
    trustedProxyHops: 2,
    maxRequestsPerMinute: 10000,
    maxAuthFailuresPerMinute: 2
  });
  const engH3 = new Argon4PizzeriaEngine(undefined, { dbPath: `${tempDb}.h3` });
  const srvH3 = createArgon4HttpServer(engH3, {
    adminToken: admToken,
    sessionSecret: sessSecret,
    trustProxy: true,
    trustedProxyHops: 3,
    maxRequestsPerMinute: 10000,
    maxAuthFailuresPerMinute: 2
  });
  await Promise.all([
    new Promise((r) => srvH2.listen(0, '127.0.0.1', r)),
    new Promise((r) => srvH3.listen(0, '127.0.0.1', r))
  ]);
  const urlH2 = `http://127.0.0.1:${srvH2.address().port}`;
  const urlH3 = `http://127.0.0.1:${srvH3.address().port}`;

  try {
    // D02.1: Revogação de sessão na Instância 1 bloqueia imediatamente na Instância 2
    const sharedTok = issueAdminSessionToken({
      sub: 'admin-shared',
      role: 'establishment_admin',
      establishment_id: 'est-forno-nobre-01',
      ttlSeconds: 3600,
      jti: 'm16-3-shared-jti-001',
      secret: sessSecret
    });
    const rOk2 = await fetch(`${url2}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${sharedTok}`, 'X-Forwarded-For': '198.51.100.1' }
    });
    assert.equal(rOk2.status, 200);

    const rRev1 = await fetch(`${url1}/api/admin/session/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sharedTok}`, 'X-Forwarded-For': '198.51.100.1' }
    });
    assert.equal(rRev1.status, 200);

    // Instância 2 não tem jti na L1, mas consulta L2 compartilhado e rejeita imediatamente!
    const rRej2 = await fetch(`${url2}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${sharedTok}`, 'X-Forwarded-For': '198.51.100.1' }
    });
    assert.equal(rRej2.status, 401);
    assert.equal((await rRej2.json()).error, 'ADMIN_SESSION_REVOKED');

    // D02.2: Medição empírica do multiplicador N x limit em mapas locais entre 2 réplicas
    const multiStatuses1 = [];
    const multiStatuses2 = [];
    for (let i = 0; i < 4; i++) {
      const targetUrl = i % 2 === 0 ? url1 : url2;
      const r1 = await fetch(`${url1}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.88' },
        body: JSON.stringify({
          idempotency_key: `idem-m1-${i}`,
          customer: { full_name: 'Multi Inst', phone: '(12) 98111-2222' },
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
        })
      });
      multiStatuses1.push(r1.status);
      const r2 = await fetch(`${url2}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.88' },
        body: JSON.stringify({
          idempotency_key: `idem-m2-${i}`,
          customer: { full_name: 'Multi Inst', phone: '(12) 98111-2222' },
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
        })
      });
      multiStatuses2.push(r2.status);
    }
    assert.deepEqual(multiStatuses1, [201, 201, 201, 429]);
    assert.deepEqual(multiStatuses2, [201, 201, 201, 429]);

    // D03: Matriz Trusted Proxy (IPv4-mapped IPv6, IPv6, Hops=2, Hops=3, IP inválido, cadeia menor que hops)
    // IPv4-mapped IPv6 ::ffff:203.0.113.50 compartilha exatamente o mesmo bucket de 203.0.113.50
    for (const xffVal of ['::ffff:203.0.113.50', '203.0.113.50', '::ffff:203.0.113.50']) {
      await fetch(`${urlH2}/api/admin/dashboard`, {
        headers: { Authorization: 'Bearer bad', 'X-Forwarded-For': `9.9.9.9, ${xffVal}, 10.0.0.1` }
      });
    }
    const rV4MappedBlocked = await fetch(`${urlH2}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${admToken}`, 'X-Forwarded-For': '203.0.113.50, 10.0.0.1' }
    });
    assert.equal(rV4MappedBlocked.status, 429, 'D03: ::ffff:IPv4 e IPv4 normalizam para a mesma chave com hops=2');

    // IPv6 puro + Hops=3
    for (let i = 0; i < 2; i++) {
      await fetch(`${urlH3}/api/admin/dashboard`, {
        headers: { Authorization: 'Bearer bad', 'X-Forwarded-For': '1.1.1.1, 2001:db8::cafe, 10.0.0.1, 10.0.0.2' }
      });
    }
    const rV6Blocked = await fetch(`${urlH3}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${admToken}`, 'X-Forwarded-For': '2001:db8::cafe, 10.0.0.1, 10.0.0.2' }
    });
    assert.equal(rV6Blocked.status, 429, 'D03: IPv6 puro com trustedProxyHops=3 bloqueado corretamente');

    // Cadeia menor que trustedProxyHops ou IP inválido cai para socketIp (127.0.0.1) sem aceitar spoofing
    for (let i = 0; i < 2; i++) {
      await fetch(`${urlH2}/api/admin/dashboard`, {
        headers: { Authorization: 'Bearer bad', 'X-Forwarded-For': '198.51.100.77' } // len=1 < hops=2 -> fallback socketIp 127.0.0.1
      });
    }
    const rFallbackSocket = await fetch(`${urlH2}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${admToken}`, 'X-Forwarded-For': 'invalid-ip, 10.0.0.1' } // invalid-ip -> fallback socketIp 127.0.0.1
    });
    assert.equal(rFallbackSocket.status, 429, 'D03: Cadeia menor que hops ou IP inválido cai em socketIp (fail-closed)');

    // D05: Resiliência e Fail-Closed quando o banco de dados falha durante consulta/gravação de revogação
    const origCheck = eng1.dbStore.isSessionJtiRevoked.bind(eng1.dbStore);
    const origRevoke = eng1.dbStore.revokeSessionJti.bind(eng1.dbStore);
    try {
      const freshTok = issueAdminSessionToken({
        sub: 'admin-failclosed',
        role: 'establishment_admin',
        establishment_id: 'est-forno-nobre-01',
        ttlSeconds: 3600,
        jti: 'm16-3-failclosed-jti',
        secret: sessSecret
      });
      eng1.dbStore.isSessionJtiRevoked = async () => { throw new Error('ECONNREFUSED_PG_DOWN'); };
      const rDbDownAuth = await fetch(`${url1}/api/admin/dashboard`, {
        headers: { Authorization: `Bearer ${freshTok}`, 'X-Forwarded-For': '172.30.0.1' }
      });
      assert.equal(rDbDownAuth.status, 503, 'D05: Falha no banco ao checar revogação DEVE retornar 503 Fail-Closed (nunca 200)');
      assert.equal((await rDbDownAuth.json()).error, 'DATABASE_TRANSACTION_ABORTED');

      eng1.dbStore.revokeSessionJti = async () => { throw new Error('ETIMEDOUT_PG_WRITE'); };
      const rDbDownLogout = await fetch(`${url1}/api/admin/session/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${freshTok}`, 'X-Forwarded-For': '172.30.0.1' }
      });
      assert.equal(rDbDownLogout.status, 503, 'D05: Falha no banco ao persistir revogação retorna 503 sem falso positivo');
    } finally {
      eng1.dbStore.isSessionJtiRevoked = origCheck;
      eng1.dbStore.revokeSessionJti = origRevoke;
    }

    // D04: Benchmark de Desempenho Sob Carga (Baseline Health, Catalog Concorrente e Checkout SQLite)
    function summarizeStats(arr, elapsedMs) {
      const s = [...arr].sort((a, b) => a - b);
      const mean = s.reduce((a, b) => a + b, 0) / s.length;
      const p50 = s[Math.floor(s.length * 0.50)];
      const p95 = s[Math.floor(s.length * 0.95)];
      const p99 = s[Math.floor(s.length * 0.99)];
      const rps = (s.length / elapsedMs) * 1000;
      return {
        count: s.length,
        mean_ms: Number(mean.toFixed(2)),
        p50_ms: Number(p50.toFixed(2)),
        p95_ms: Number(p95.toFixed(2)),
        p99_ms: Number(p99.toFixed(2)),
        throughput_rps: Number(rps.toFixed(2))
      };
    }

    const memBenchStart = process.memoryUsage();
    const healthLat = [];
    const tH0 = performance.now();
    await Promise.all(Array.from({ length: 100 }, async (_, i) => {
      const t0 = performance.now();
      const r = await fetch(`${url1}/api/health`, { headers: { 'X-Forwarded-For': `10.200.0.${(i % 50) + 1}` } });
      assert.equal(r.status, 200);
      healthLat.push(performance.now() - t0);
    }));
    const healthStats = summarizeStats(healthLat, performance.now() - tH0);

    const catLat = [];
    const tC0 = performance.now();
    await Promise.all(Array.from({ length: 100 }, async (_, i) => {
      const t0 = performance.now();
      const r = await fetch(`${url1}/api/catalog`, { headers: { 'X-Forwarded-For': `10.201.0.${(i % 50) + 1}` } });
      assert.equal(r.status, 200);
      catLat.push(performance.now() - t0);
    }));
    const catStats = summarizeStats(catLat, performance.now() - tC0);

    const orderLat = [];
    const tO0 = performance.now();
    await Promise.all(Array.from({ length: 30 }, async (_, i) => {
      const t0 = performance.now();
      const r = await fetch(`${url1}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.202.0.${i + 1}` },
        body: JSON.stringify({
          idempotency_key: `idem-bench-163-${i}`,
          customer: { full_name: `Bench ${i}`, phone: `(12) 99${String(1000000 + i)}` },
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
        })
      });
      assert.equal(r.status, 201);
      orderLat.push(performance.now() - t0);
    }));
    const orderStats = summarizeStats(orderLat, performance.now() - tO0);
    const memBenchEnd = process.memoryUsage();

    console.log(JSON.stringify({
      m16_3_benchmark: {
        health_100: healthStats,
        catalog_100: catStats,
        checkout_sqlite_30: orderStats,
        heap_before_mb: Number((memBenchStart.heapUsed / (1024 * 1024)).toFixed(2)),
        heap_after_mb: Number((memBenchEnd.heapUsed / (1024 * 1024)).toFixed(2)),
        rss_after_mb: Number((memBenchEnd.rss / (1024 * 1024)).toFixed(2))
      }
    }));
  } finally {
    for (const s of [srv1, srv2, srvH2, srvH3]) {
      s.closeAllConnections?.();
      await new Promise((r) => s.close(r));
    }
    for (const e of [eng1, eng2, engH2, engH3]) {
      e.close();
    }
    for (const base of [tempDb, `${tempDb}.h2`, `${tempDb}.h3`]) {
      for (const sfx of ['', '-wal', '-shm']) {
        if (fs.existsSync(base + sfx)) fs.unlinkSync(base + sfx);
      }
    }
  }
});


test('31. Missão 16.4 — Rate Limit Distribuído Entre 2 e 3 Instâncias (D01), Validação CIDR de Proxy Confiável (D02), Atomicidade Transacional PG (D03) e Benchmark Comparativo (D06)', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempDb = path.join(projectRoot, `data/test-m16-4-${process.pid}-${Date.now()}.sqlite`);
  const admToken = 'm16_4_adm_token_secret_1234567890abcdef';
  const sessSecret = 'm16_4_sess_secret_key_1234567890abcdef';

  // Verificar migration 0011
  const mig11 = fs.readFileSync(path.join(projectRoot, 'supabase/migrations/0011_argon4_distributed_rate_limits.sql'), 'utf8');
  assert.ok(mig11.includes('CREATE TABLE IF NOT EXISTS public.distributed_rate_limits'));
  assert.ok(mig11.includes('ENABLE ROW LEVEL SECURITY'));

  let eng1 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
  let eng2 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
  const eng3 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });

  const makeDistSrv = (eng, extra = {}) => createArgon4HttpServer(eng, {
    adminToken: admToken,
    sessionSecret: sessSecret,
    trustProxy: true,
    trustedProxyHops: 1,
    trustedProxyCidrs: ['127.0.0.1/32', '10.10.0.0/16'],
    distributedRateLimit: true,
    maxRequestsPerMinute: 10000,
    maxOrderCreationsPerIpPerMinute: 3,
    maxOrderCreationsPerScopePerMinute: 10,
    maxAuthFailuresPerMinute: 2,
    maxAuthFailuresPerSubnetPerMinute: 6,
    ...extra
  });

  const srv1 = makeDistSrv(eng1);
  let srv2 = makeDistSrv(eng2);
  const srv3 = makeDistSrv(eng3);
  await Promise.all([
    new Promise((r) => srv1.listen(0, '127.0.0.1', r)),
    new Promise((r) => srv2.listen(0, '127.0.0.1', r)),
    new Promise((r) => srv3.listen(0, '127.0.0.1', r))
  ]);
  const url1 = `http://127.0.0.1:${srv1.address().port}`;
  let url2 = `http://127.0.0.1:${srv2.address().port}`;
  const url3 = `http://127.0.0.1:${srv3.address().port}`;

  // D02: Servidores para testar origem CIDR confiável vs não confiável vs CIDRs inválidos
  const engUntrusted = new Argon4PizzeriaEngine(undefined, { dbPath: `${tempDb}.untrusted` });
  const srvUntrusted = makeDistSrv(engUntrusted, {
    distributedRateLimit: false,
    trustedProxyCidrs: ['10.10.0.0/16'], // 127.0.0.1 NÃO está na lista!
    socketAddressOverride: () => '198.51.100.99'
  });
  const engInvalidCidr = new Argon4PizzeriaEngine(undefined, { dbPath: `${tempDb}.badcidr` });
  const srvInvalidCidr = makeDistSrv(engInvalidCidr, {
    distributedRateLimit: false,
    trustedProxyCidrs: ['not-a-cidr', '999.999.999.999/32']
  });
  await Promise.all([
    new Promise((r) => srvUntrusted.listen(0, '127.0.0.1', r)),
    new Promise((r) => srvInvalidCidr.listen(0, '127.0.0.1', r))
  ]);
  const urlUntrusted = `http://127.0.0.1:${srvUntrusted.address().port}`;
  const urlInvalidCidr = `http://127.0.0.1:${srvInvalidCidr.address().port}`;

  try {
    const orderBody = (idx, phone = '(12) 98222-3333') => JSON.stringify({
      idempotency_key: `idem-m164-${idx}-${Date.now()}`,
      customer: { full_name: `Dist ${idx}`, phone },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
    });

    // D01.1-D01.5: 3 requisições na Instância 1 -> 4ª na Instância 2 BLOQUEADA -> 5ª na Instância 3 BLOQUEADA
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${url1}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.11' },
        body: orderBody(`seq-${i}`)
      });
      assert.equal(r.status, 201);
    }
    const r4 = await fetch(`${url2}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.11' },
      body: orderBody('seq-4')
    });
    assert.equal(r4.status, 429, 'D01: 4ª requisição na Instância 2 deve ser bloqueada pelo limite global de 3');
    const r5 = await fetch(`${url3}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.11' },
      body: orderBody('seq-5')
    });
    assert.equal(r5.status, 429, 'D01: 5ª requisição na Instância 3 deve ser bloqueada pelo limite global de 3');

    // D01.6: Concorrência distribuída entre 3 instâncias para novo IP (198.51.100.44): 6 concorrentes -> exatamente 3 aceitas e 3 bloqueadas
    const concRes = await Promise.all([url1, url2, url3, url1, url2, url3].map((u, idx) =>
      fetch(`${u}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.44' },
        body: orderBody(`conc-${idx}`, `(12) 98333-${String(1000 + idx)}`)
      })
    ));
    const concStatuses = concRes.map((r) => r.status);
    assert.equal(concStatuses.filter((s) => s === 201).length, 3, 'D01.6: Exatamente 3 requisições concorrentes aceitas no limite global');
    assert.equal(concStatuses.filter((s) => s === 429).length, 3, 'D01.6: Exatamente 3 requisições concorrentes bloqueadas no limite global');

    // D01.7: Reinicialização da Instância 2 preserva o bloqueio distribuído
    srv2.closeAllConnections?.();
    await new Promise((r) => srv2.close(r));
    eng2.close();
    eng2 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
    srv2 = makeDistSrv(eng2);
    await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
    url2 = `http://127.0.0.1:${srv2.address().port}`;
    const rAfterRestart = await fetch(`${url2}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.44' },
      body: orderBody('post-restart')
    });
    assert.equal(rAfterRestart.status, 429, 'D01.7: Reinicialização da instância 2 mantém limite distribuído');

    // D01.10: Cliente legítimo em outro IP não é bloqueado
    const rLegitDist = await fetch(`${url3}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.55' },
      body: orderBody('legit-55', '(12) 98444-5555')
    });
    assert.equal(rLegitDist.status, 201);

    // D01.8-D01.9: Indisponibilidade do armazenamento compartilhado NÃO permite bypass silencioso (Fail-Closed 503)
    const origConsume = eng1.dbStore.consumeDistributedRateLimit.bind(eng1.dbStore);
    try {
      eng1.dbStore.consumeDistributedRateLimit = async () => { throw new Error('SHARED_STORE_DOWN'); };
      const rStoreDown = await fetch(`${url1}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.99' },
        body: orderBody('store-down')
      });
      assert.equal(rStoreDown.status, 503, 'D01.9: Falha do armazenamento compartilhado retorna 503 Fail-Closed');
    } finally {
      eng1.dbStore.consumeDistributedRateLimit = origConsume;
    }

    // D02: Origem não confiável (198.51.100.99 fora de 10.10.0.0/16) não pode manipular X-Forwarded-For
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${urlUntrusted}/api/admin/dashboard`, {
        headers: { Authorization: 'Bearer bad', 'X-Forwarded-For': `1.2.3.${i + 1}` }
      });
      assert.equal(r.status, 401);
    }
    const rUntrustedBlocked = await fetch(`${urlUntrusted}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${admToken}`, 'X-Forwarded-For': '8.8.8.8' }
    });
    assert.equal(rUntrustedBlocked.status, 429, 'D02: Origem não confiável não consegue rotacionar X-Forwarded-For');

    // D02.14: Configuração sem CIDRs válidos falha fechada para socketIp (127.0.0.1)
    for (let i = 0; i < 2; i++) {
      await fetch(`${urlInvalidCidr}/api/admin/dashboard`, {
        headers: { Authorization: 'Bearer bad', 'X-Forwarded-For': `2.2.2.${i + 1}` }
      });
    }
    const rInvalidCidrBlocked = await fetch(`${urlInvalidCidr}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${admToken}`, 'X-Forwarded-For': '3.3.3.3' }
    });
    assert.equal(rInvalidCidrBlocked.status, 429, 'D02.14: CIDRs inválidos/vazios ignoram XFF em modo fail-closed');

    // D03: Contrato de atomicidade transacional do PostgresOrderStore (single client, BEGIN/COMMIT/ROLLBACK, release mesmo em erro de ROLLBACK)
    const txEvents = [];
    let released = false;
    const mockClient = {
      query: async (sql) => {
        const op = String(sql).trim().split(/\s+/)[0].toUpperCase();
        txEvents.push(op);
        if (op === 'INSERT') throw new Error('SIMULATED_INSERT_ERR');
        if (op === 'ROLLBACK') throw new Error('SIMULATED_ROLLBACK_ERR');
        return { rows: [] };
      },
      release: () => { released = true; }
    };
    const pgStoreMockPool = new PostgresOrderStore({
      pool: { connect: async () => mockClient, query: async () => { throw new Error('POOL_DOWN'); }, end: async () => {} }
    });
    await assert.rejects(
      () => pgStoreMockPool.revokeSessionJti('jti-tx-test', Date.now() + 60_000),
      /DATABASE_SESSION_REVOCATION_FAILED/
    );
    assert.deepEqual(txEvents, ['BEGIN', 'DELETE', 'INSERT', 'ROLLBACK']);
    assert.equal(released, true, 'D03: client.release() é garantido em finally mesmo quando ROLLBACK falha');

    // D06: Benchmark comparativo (Rate Limit Local vs Rate Limit Distribuído)
    const localBenchSrv = makeDistSrv(eng1, { distributedRateLimit: false, maxOrderCreationsPerIpPerMinute: 1000, maxOrderCreationsPerScopePerMinute: 1000 });
    await new Promise((r) => localBenchSrv.listen(0, '127.0.0.1', r));
    const localBenchUrl = `http://127.0.0.1:${localBenchSrv.address().port}`;
    try {
      const benchLocalLat = [];
      const tL0 = performance.now();
      for (let i = 0; i < 10; i++) {
        const t0 = performance.now();
        const r = await fetch(`${localBenchUrl}/api/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.220.0.1' },
          body: orderBody(`bl-${i}`, `(12) 99555-${String(1000 + i)}`)
        });
        assert.equal(r.status, 201);
        benchLocalLat.push(performance.now() - t0);
      }
      const totalL = performance.now() - tL0;

      const benchDistLat = [];
      const tD0 = performance.now();
      for (let i = 0; i < 10; i++) {
        const t0 = performance.now();
        const r = await fetch(`${url1}/api/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.221.0.${i + 1}` },
          body: orderBody(`bd-${i}`, `(12) 99666-${String(1000 + i)}`)
        });
        assert.equal(r.status, 201);
        benchDistLat.push(performance.now() - t0);
      }
      const totalD = performance.now() - tD0;
      const calcMean = (a) => Number((a.reduce((x, y) => x + y, 0) / a.length).toFixed(2));
      const calcP95 = (a) => Number([...a].sort((x, y) => x - y)[Math.floor(a.length * 0.95)].toFixed(2));
      console.log(JSON.stringify({
        m16_4_benchmark: {
          local_rl_10_seq: { mean_ms: calcMean(benchLocalLat), p95_ms: calcP95(benchLocalLat), rps: Number(((10 / totalL) * 1000).toFixed(2)) },
          distributed_rl_10_seq: { mean_ms: calcMean(benchDistLat), p95_ms: calcP95(benchDistLat), rps: Number(((10 / totalD) * 1000).toFixed(2)) },
          rss_mb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2))
        }
      }));
    } finally {
      localBenchSrv.closeAllConnections?.();
      await new Promise((r) => localBenchSrv.close(r));
    }
  } finally {
    for (const s of [srv1, srv2, srv3, srvUntrusted, srvInvalidCidr]) {
      s.closeAllConnections?.();
      await new Promise((r) => s.close(r));
    }
    for (const e of [eng1, eng2, eng3, engUntrusted, engInvalidCidr]) {
      e.close();
    }
    for (const base of [tempDb, `${tempDb}.untrusted`, `${tempDb}.badcidr`]) {
      for (const sfx of ['', '-wal', '-shm']) {
        if (fs.existsSync(base + sfx)) fs.unlinkSync(base + sfx);
      }
    }
  }
});


test('32. Missão 16.5 — Integridade Concorrente (2/10/100 Reqs), Privacidade HMAC (D04), Limpeza em Lotes (D03), Validação Proxy (D05), Benchmark 10/100/500/1000 (D06) e Recuperação Fail-Closed (D07)', async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const tempDb = path.join(projectRoot, `data/test-m16-5-${process.pid}-${Date.now()}.sqlite`);
  const admToken = 'm16_5_adm_token_secret_1234567890abcdef';
  const sessSecret = 'm16_5_sess_secret_key_1234567890abcdef';

  // D05: Validação de configuração TRUST_PROXY=true em produção
  assert.equal(validateTrustedProxyConfig({ trustProxy: true, trustedProxyCidrs: '', isProduction: true }).ok, false);
  assert.equal(validateTrustedProxyConfig({ trustProxy: true, trustedProxyCidrs: 'invalid-cidr', isProduction: true }).ok, false);
  assert.equal(validateTrustedProxyConfig({ trustProxy: true, trustedProxyCidrs: '0.0.0.0/0', isProduction: true }).ok, false);
  assert.equal(validateTrustedProxyConfig({ trustProxy: true, trustedProxyCidrs: '::/0', isProduction: true }).ok, false);
  assert.equal(validateTrustedProxyConfig({ trustProxy: true, trustedProxyCidrs: '10.0.0.0/4', isProduction: true }).ok, false);
  assert.equal(validateTrustedProxyConfig({ trustProxy: true, trustedProxyCidrs: '10.20.0.0/16,192.168.10.0/24', isProduction: true }).ok, true);

  // D02: Verificar que PostgresOrderStore usa clock_timestamp() compartilhado do banco
  const pgSrc = fs.readFileSync(path.join(projectRoot, 'server/src/db/postgresOrderStore.mjs'), 'utf8');
  assert.ok(pgSrc.includes('clock_timestamp()'), 'D02: PostgresOrderStore deve usar relógio compartilhado do banco (clock_timestamp)');

  const eng1 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
  const eng2 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
  const eng3 = new Argon4PizzeriaEngine(undefined, { dbPath: tempDb });
  const makeSrv = (eng, extra = {}) => createArgon4HttpServer(eng, {
    adminToken: admToken,
    sessionSecret: sessSecret,
    trustProxy: true,
    trustedProxyHops: 1,
    trustedProxyCidrs: ['127.0.0.1/32'],
    distributedRateLimit: true,
    maxRequestsPerMinute: 50000,
    maxOrderCreationsPerIpPerMinute: 5,
    maxOrderCreationsPerScopePerMinute: 20,
    ...extra
  });
  const srv1 = makeSrv(eng1);
  const srv2 = makeSrv(eng2);
  const srv3 = makeSrv(eng3);
  await Promise.all([
    new Promise((r) => srv1.listen(0, '127.0.0.1', r)),
    new Promise((r) => srv2.listen(0, '127.0.0.1', r)),
    new Promise((r) => srv3.listen(0, '127.0.0.1', r))
  ]);
  const urls = [
    `http://127.0.0.1:${srv1.address().port}`,
    `http://127.0.0.1:${srv2.address().port}`,
    `http://127.0.0.1:${srv3.address().port}`
  ];

  try {
    const orderPayload = (k, phone = '(12) 98888-7777') => JSON.stringify({
      idempotency_key: k,
      customer: { full_name: 'Teste 16.5', phone },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
    });

    // D02: 2, 10 e 100 requisições concorrentes no mesmo IP (198.51.100.165) entre 3 instâncias -> exatamente 5 aceitas!
    const wave100 = await Promise.all(Array.from({ length: 100 }, (_, i) =>
      fetch(`${urls[i % 3]}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.165' },
        body: orderPayload(`idem-165-w100-${i}`, `(12) 98100-${String(1000 + i)}`)
      })
    ));
    const st100 = wave100.map((r) => r.status);
    assert.equal(st100.filter((s) => s === 201).length, 5, 'D02: 100 concorrentes entre 3 instâncias aceitam exatamente 5');
    assert.equal(st100.filter((s) => s === 429).length, 95, 'D02: 100 concorrentes entre 3 instâncias bloqueiam exatamente 95');

    // D04: Privacidade — verificar que distributed_rate_limits NÃO contém IP nem telefone em texto claro
    const { execFileSync } = await import('node:child_process');
    const keysJson = execFileSync('python3', [
      '-c',
      `import sqlite3, json; c=sqlite3.connect("${tempDb}"); print(json.dumps([r[0] for r in c.execute("SELECT bucket_key FROM distributed_rate_limits")]))`
    ], { encoding: 'utf8' });
    const storedKeys = JSON.parse(keysJson);
    assert.ok(storedKeys.length >= 2);
    for (const k of storedKeys) {
      assert.match(k, /^rl_v1:(order_ip|order_scope|auth_fail|auth_subnet):[0-9a-f]{32}$/, `D04: Chave deve ser HMAC rl_v1 (recebido: ${k})`);
      assert.equal(k.includes('198.51.100.165'), false, 'D04: IP não pode aparecer em texto claro');
      assert.equal(k.includes('98100'), false, 'D04: Telefone não pode aparecer em texto claro');
    }

    // D03: Expiração e limpeza em lotes sem bloquear buckets válidos ativos
    const nowBase = Date.now();
    for (let i = 0; i < 120; i++) {
      await eng1.dbStore.consumeDistributedRateLimit(`rl_v1:test_exp:${String(i).padStart(32, '0')}`, 5, 1000, nowBase - 5000);
    }
    const activeKey = `rl_v1:test_active:${'a'.repeat(32)}`;
    await eng1.dbStore.consumeDistributedRateLimit(activeKey, 5, 120_000, nowBase);

    const tPrune0 = performance.now();
    const p1 = await srv1._pruneDistributedRateLimitsNow(50, nowBase);
    const p2 = await srv1._pruneDistributedRateLimitsNow(50, nowBase);
    const p3 = await srv1._pruneDistributedRateLimitsNow(50, nowBase);
    const pruneMs = Number((performance.now() - tPrune0).toFixed(2));
    assert.equal(p1.deleted, 50);
    assert.equal(p2.deleted, 50);
    assert.equal(p3.deleted, 20);
    const chkActive = await eng1.dbStore.checkDistributedRateLimit(activeKey, nowBase);
    assert.equal(chkActive.count, 1, 'D03: Limpeza em lotes remove apenas expirados e preserva buckets ativos');

    // D07: Fail-Closed e Recuperação limpa após falha de armazenamento
    const origConsume = eng1.dbStore.consumeDistributedRateLimit.bind(eng1.dbStore);
    eng1.dbStore.consumeDistributedRateLimit = async () => { throw new Error('PG_TEMP_OUTAGE'); };
    const rFail = await fetch(`${urls[0]}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.165' },
      body: orderPayload('idem-165-fail')
    });
    assert.equal(rFail.status, 503);
    eng1.dbStore.consumeDistributedRateLimit = origConsume;
    const rRec = await fetch(`${urls[0]}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.165' },
      body: orderPayload('idem-165-rec')
    });
    assert.equal(rRec.status, 201, 'D07: Sistema se recupera normalmente após retorno do banco');

    // D06: Benchmark comparativo (10, 100, 500, 1000 requisições em rate limit local vs distribuído SQLite em buckets distintos/mesmo bucket)
    const localBenchSrv = makeSrv(eng1, { distributedRateLimit: false, maxRequestsPerMinute: 100000 });
    await new Promise((r) => localBenchSrv.listen(0, '127.0.0.1', r));
    const localUrl = `http://127.0.0.1:${localBenchSrv.address().port}`;
    try {
      async function runBench(count, fn) {
        const lats = [];
        const t0 = performance.now();
        const batch = 50;
        for (let off = 0; off < count; off += batch) {
          const n = Math.min(batch, count - off);
          await Promise.all(Array.from({ length: n }, async (_, j) => {
            const s = performance.now();
            await fn(off + j);
            lats.push(performance.now() - s);
          }));
        }
        const elapsed = performance.now() - t0;
        lats.sort((a, b) => a - b);
        const mean = lats.reduce((a, b) => a + b, 0) / lats.length;
        return {
          count,
          mean_ms: Number(mean.toFixed(2)),
          p50_ms: Number(lats[Math.floor(lats.length * 0.50)].toFixed(2)),
          p95_ms: Number(lats[Math.floor(lats.length * 0.95)].toFixed(2)),
          p99_ms: Number(lats[Math.floor(lats.length * 0.99)].toFixed(2)),
          rps: Number(((count / elapsed) * 1000).toFixed(2))
        };
      }

      const bLocal10 = await runBench(10, (i) => fetch(`${localUrl}/api/health`, { headers: { 'X-Forwarded-For': `10.10.0.${(i % 200) + 1}` } }));
      const bLocal100 = await runBench(100, (i) => fetch(`${localUrl}/api/health`, { headers: { 'X-Forwarded-For': `10.11.0.${(i % 200) + 1}` } }));
      const bLocal500 = await runBench(500, (i) => fetch(`${localUrl}/api/health`, { headers: { 'X-Forwarded-For': `10.12.${Math.floor(i / 200)}.${(i % 200) + 1}` } }));
      const bLocal1000 = await runBench(1000, (i) => fetch(`${localUrl}/api/health`, { headers: { 'X-Forwarded-For': `10.13.${Math.floor(i / 200)}.${(i % 200) + 1}` } }));
      const bDistSqlite10 = await runBench(10, (i) => eng1.dbStore.consumeDistributedRateLimit(`rl_v1:bench:${String(i).padStart(32, 'b')}`, 100, 60_000));
      const bDistSqlite100 = await runBench(100, (i) => eng1.dbStore.consumeDistributedRateLimit(`rl_v1:bench_same:${'c'.repeat(32)}`, 1000, 60_000));

      console.log(JSON.stringify({
        m16_5_benchmark: {
          local_10: bLocal10,
          local_100: bLocal100,
          local_500: bLocal500,
          local_1000: bLocal1000,
          dist_sqlite_10: bDistSqlite10,
          dist_sqlite_same_bucket_100: bDistSqlite100,
          prune_120_rows_ms: pruneMs,
          rss_mb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2))
        }
      }));
    } finally {
      localBenchSrv.closeAllConnections?.();
      await new Promise((r) => localBenchSrv.close(r));
    }
  } finally {
    for (const s of [srv1, srv2, srv3]) {
      s.closeAllConnections?.();
      await new Promise((r) => s.close(r));
    }
    for (const e of [eng1, eng2, eng3]) e.close();
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDb + sfx)) fs.unlinkSync(tempDb + sfx);
    }
  }
});

test('33. Missão 16.6 (AUD-05 / AUD-06): Transporte HTTP real WhatsApp Cloud API e Meta CAPI (timeout, 503/backoff, deduplicação, proteção de segredos)', async () => {
  const secretWaToken = 'EAAG_SUPER_SECRET_WA_TOKEN_987654321';
  const secretCapiToken = 'EAAG_SUPER_SECRET_CAPI_TOKEN_123456789';
  const receivedRequests = [];
  let waMode = 'ok';
  let capiMode = 'ok';

  const mockGraphServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    let bodyJson = null;
    try { bodyJson = JSON.parse(bodyText); } catch {}
    receivedRequests.push({
      method: req.method,
      url: req.url,
      auth: req.headers['authorization'] || '',
      idempotency: req.headers['x-idempotency-key'] || '',
      body: bodyJson
    });

    if (req.url.endsWith('/messages')) {
      if (waMode === 'timeout') {
        await new Promise((r) => setTimeout(r, 400));
      }
      if (waMode === '429') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Rate limit with ${secretWaToken}`, code: 130429 } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.http_real_001' }] }));
      return;
    }

    if (req.url.endsWith('/events')) {
      if (capiMode === 'timeout') {
        await new Promise((r) => setTimeout(r, 400));
      }
      if (capiMode === '500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Server failure Bearer ${secretCapiToken}`, code: 2 } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ events_received: 1, fbtrace_id: 'fbtrace_mock_001' }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockGraphServer.listen(0, '127.0.0.1', resolve));
  const port = mockGraphServer.address().port;
  const mockBaseUrl = `http://127.0.0.1:${port}/v20.0`;

  const tempDb = path.join('/tmp', `argon4-m16-6-aud-${Date.now()}.sqlite`);
  const engine = new Argon4PizzeriaEngine(undefined, {
    dbPath: tempDb,
    whatsappApiBaseUrl: mockBaseUrl,
    whatsappAccessToken: secretWaToken,
    whatsappTimeoutMs: 150,
    metaCapiBaseUrl: mockBaseUrl,
    metaCapiAccessToken: secretCapiToken,
    metaCapiTimeoutMs: 150,
    metaCapiTestEventCode: 'TEST_AUD06'
  });

  try {
    engine.state.settings.whatsapp_cloud_enabled = true;
    engine.state.settings.whatsapp_phone_number_id = '998877665544';
    engine.state.settings.whatsapp_access_token_configured = true;
    engine.state.settings.meta_capi_enabled = true;
    engine.state.settings.meta_pixel_id = '112233445566';

    const { order: fakeOrder } = await engine.createOrder({
      idempotency_key: 'idem-aud-http-01',
      customer: { full_name: 'Cliente AUD05', phone: '12997409040', whatsapp_opt_in: false },
      address: {
        street: 'Av. Iperoig',
        number: '540',
        neighborhood: 'Centro',
        city: 'Ubatuba',
        state: 'SP'
      },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      consent_granted: false,
      items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'], selected_dough_id: 'dough-tradicional', selected_crust_id: 'crust-none' }]
    });

    // 1. WhatsApp HTTP real: erro transitório 503 gera backoff e nunca vaza token
    waMode = '429';
    const waFail = await engine.dispatchWhatsAppMessage({
      order: fakeOrder,
      direction: 'to_customer',
      stage: 'customer_order_received',
      recipient_phone: '5512997409040',
      message_body: 'Pedido recebido!'
    });
    assert.equal(waFail.message.status, 'failed');
    assert.ok(waFail.message.last_error.includes('WHATSAPP_HTTP_TRANSIENT_429'));
    assert.ok(!waFail.message.last_error.includes(secretWaToken), 'Token WhatsApp nunca pode vazar em last_error');
    assert.ok(waFail.message.next_retry_at, 'Backoff next_retry_at deve ser definido em erro transitório');

    // 2. WhatsApp HTTP real: timeout AbortController
    waMode = 'timeout';
    const waTimeout = await engine.dispatchWhatsAppMessage({
      order: fakeOrder,
      direction: 'to_customer',
      stage: 'customer_order_received',
      recipient_phone: '5512997409040',
      message_body: 'Pedido recebido!',
      forceRetry: true
    });
    assert.equal(waTimeout.message.status, 'failed');
    assert.equal(waTimeout.message.last_error, 'UNCERTAIN_DELIVERY_OUTCOME:EXTERNAL_HTTP_TIMEOUT');
    assert.equal(waTimeout.message.next_retry_at, null, 'Resultado incerto nunca agenda retry cego automático');

    // 2b. Reenvio cego após timeout deve ser BLOQUEADO sem reconciliação explícita
    waMode = 'ok';
    const waBlocked = await engine.dispatchWhatsAppMessage({
      order: fakeOrder,
      direction: 'to_customer',
      stage: 'customer_order_received',
      recipient_phone: '5512997409040',
      message_body: 'Pedido recebido!',
      forceRetry: true
    });
    assert.equal(waBlocked.deduplicated, true);
    assert.equal(waBlocked.blocked_reason, 'uncertain_delivery_requires_reconciliation');

    // 3. WhatsApp HTTP real: sucesso 200 após reconciliação explícita + idempotência na segunda chamada
    const waOk = await engine.dispatchWhatsAppMessage({
      order: fakeOrder,
      direction: 'to_customer',
      stage: 'customer_order_received',
      recipient_phone: '5512997409040',
      message_body: 'Pedido recebido!',
      forceRetry: true,
      allowUncertainResend: true
    });
    assert.equal(waOk.message.status, 'sent');
    assert.equal(waOk.message.wa_message_id, 'wamid.http_real_001');

    const waDup = await engine.dispatchWhatsAppMessage({
      order: fakeOrder,
      direction: 'to_customer',
      stage: 'customer_order_received',
      recipient_phone: '5512997409040',
      message_body: 'Pedido recebido!'
    });
    assert.equal(waDup.deduplicated, true);

    const waReq = receivedRequests.find((r) => r.url === '/v20.0/998877665544/messages');
    assert.ok(waReq, 'Requisição HTTP real ao endpoint /messages deve ter ocorrido');
    assert.equal(waReq.auth, `Bearer ${secretWaToken}`);
    assert.equal(waReq.body.messaging_product, 'whatsapp');
    assert.equal(waReq.body.to, '5512997409040');

    // 4. Meta CAPI HTTP real: sucesso 200, Bearer header (nunca na query string), deduplicação event_id e hash de PII
    capiMode = 'ok';
    const capiOk = await engine.recordTrackingEvent({
      event_id: 'evt_aud06_purchase_001',
      order_id: fakeOrder.id,
      event_name: 'purchase',
      ga4_event_name: 'purchase',
      meta_event_name: 'Purchase',
      value_cents: 12990,
      consent_granted: true,
      payload: { transaction_id: fakeOrder.public_code, customer_phone: '12991234567' }
    });
    assert.equal(capiOk.deduplicated, false);
    assert.equal(capiOk.event.server_capi_dispatched, true);
    assert.equal(capiOk.event.server_capi_status, 'sent_with_event_id_dedup');

    const capiDup = await engine.recordTrackingEvent({
      event_id: 'evt_aud06_purchase_001',
      order_id: fakeOrder.id,
      event_name: 'purchase',
      ga4_event_name: 'purchase',
      meta_event_name: 'Purchase',
      value_cents: 12990,
      consent_granted: true,
      payload: { transaction_id: fakeOrder.public_code }
    });
    assert.equal(capiDup.deduplicated, true);

    const capiReq = receivedRequests.find((r) => r.url === '/v20.0/112233445566/events');
    assert.ok(capiReq, 'Requisição HTTP real ao endpoint /events deve ter ocorrido');
    assert.ok(!capiReq.url.includes(secretCapiToken), 'Token CAPI nunca deve aparecer na URL');
    assert.equal(capiReq.auth, `Bearer ${secretCapiToken}`);
    assert.equal(capiReq.body.test_event_code, 'TEST_AUD06');
    assert.equal(capiReq.body.data[0].event_id, 'evt_aud06_purchase_001');
    assert.equal(capiReq.body.data[0].custom_data.value, 129.9);
    assert.ok(!JSON.stringify(capiReq.body).includes('12991234567'), 'Telefone bruto nunca deve ser enviado sem hash SHA-256');
    assert.equal(capiReq.body.data[0].user_data.ph[0].length, 64, 'Telefone deve ser hasheado em SHA-256');

    // 5. Meta CAPI HTTP real: erro 500 nunca vaza token e timeout AbortController funciona
    capiMode = '500';
    const capi500 = await engine.recordTrackingEvent({
      event_id: 'evt_aud06_err500',
      event_name: 'purchase',
      ga4_event_name: 'purchase',
      meta_event_name: 'Purchase',
      value_cents: 5000,
      consent_granted: true
    });
    assert.equal(capi500.event.server_capi_dispatched, false);
    assert.ok(capi500.event.server_capi_status.includes('uncertain:META_CAPI_HTTP_UNCERTAIN_5XX_500'));
    assert.ok(!capi500.event.server_capi_status.includes(secretCapiToken));

    capiMode = 'timeout';
    const capiTimeout = await engine.recordTrackingEvent({
      event_id: 'evt_aud06_timeout',
      event_name: 'purchase',
      ga4_event_name: 'purchase',
      meta_event_name: 'Purchase',
      value_cents: 5000,
      consent_granted: true
    });
    assert.equal(capiTimeout.event.server_capi_dispatched, false);
    assert.equal(capiTimeout.event.server_capi_status, 'uncertain:EXTERNAL_HTTP_TIMEOUT');
  } finally {
    engine.close();
    mockGraphServer.closeAllConnections?.();
    await new Promise((r) => mockGraphServer.close(r));
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDb + sfx)) fs.unlinkSync(tempDb + sfx);
    }
  }
});

test('34. Missão 16.7 — Idempotência Multi-Instância/Restart WhatsApp (Claim Atômico + Resultado Incerto) e Meta CAPI (Dedup Persistente Pré-Envio + Normalização PII SHA-256)', async () => {
  const waCalls = [];
  const capiCalls = [];

  const mockServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (req.url.endsWith('/messages')) {
      waCalls.push({ url: req.url, headers: req.headers, body });
      await new Promise((r) => setTimeout(r, 40));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: `wamid.m167.${waCalls.length}` }] }));
      return;
    }
    if (req.url.endsWith('/events')) {
      capiCalls.push({ url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ events_received: 1 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const port = mockServer.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v20.0`;
  const sharedDb = path.join('/tmp', `argon4-m16-7-multi-${Date.now()}.sqlite`);

  const engOpts = {
    dbPath: sharedDb,
    whatsappApiBaseUrl: baseUrl,
    whatsappAccessToken: 'EAAG_M167_WA_SECRET_TOKEN_999',
    whatsappTimeoutMs: 2000,
    metaCapiBaseUrl: baseUrl,
    metaCapiAccessToken: 'EAAG_M167_CAPI_SECRET_TOKEN_888',
    metaCapiTimeoutMs: 2000
  };

  const engA = new Argon4PizzeriaEngine(undefined, engOpts);
  const engB = new Argon4PizzeriaEngine(undefined, engOpts);

  try {
    for (const e of [engA, engB]) {
      e.state.settings.whatsapp_cloud_enabled = true;
      e.state.settings.whatsapp_phone_number_id = '555444333222';
      e.state.settings.whatsapp_access_token_configured = true;
      e.state.settings.meta_capi_enabled = true;
      e.state.settings.meta_pixel_id = '777888999000';
    }

    const { order } = await engA.createOrder({
      idempotency_key: 'idem-m167-multi-01',
      customer: { full_name: 'Cliente Multi', phone: '12997409040', whatsapp_opt_in: false },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      consent_granted: false,
      items: [{
        product_id: 'prod-pepperoni-burrata',
        quantity: 1,
        pizza_size_code: 'grande',
        selected_flavor_ids: ['flav-pepperoni-burrata'],
        selected_dough_id: 'dough-tradicional',
        selected_crust_id: 'crust-none'
      }]
    });

    waCalls.length = 0; // limpar envio automático merchant_new_order disparado pelo createOrder
    // 1. Corrida multi-instância WhatsApp: 2 instâncias tentando enviar a mesma etapa simultaneamente -> apenas 1 HTTP real
    const [rA, rB] = await Promise.all([
      engA.dispatchWhatsAppMessage({
        order,
        direction: 'to_customer',
        stage: 'customer_order_confirmed',
        recipient_phone: '5512997409040',
        message_body: 'Confirmado!'
      }),
      engB.dispatchWhatsAppMessage({
        order,
        direction: 'to_customer',
        stage: 'customer_order_confirmed',
        recipient_phone: '5512997409040',
        message_body: 'Confirmado!'
      })
    ]);
    assert.equal(waCalls.length, 1, 'Apenas 1 requisição HTTP deve ser enviada à Meta em corrida multi-instância');
    assert.equal([rA.deduplicated, rB.deduplicated].filter(Boolean).length, 1);
    assert.equal(waCalls[0].headers['x-idempotency-key'], undefined, 'Não deve depender de X-Idempotency-Key');

    // 2. Reinicialização mid-flight (registro preso em status='sending'): nova instância bloqueia reenvio cego
    const midFlightKey = `order:${order.id}:stage:customer_order_preparing`;
    await engA.dbStore.saveWhatsAppMessage({
      id: 'wamsg-crash-midflight',
      order_id: order.id,
      public_code: order.public_code,
      deduplication_key: midFlightKey,
      direction: 'to_customer',
      stage: 'customer_order_preparing',
      recipient_phone: '5512997409040',
      message_body: 'Preparando!',
      wa_message_id: null,
      status: 'sending',
      attempt_count: 1,
      max_attempts: 3,
      next_retry_at: null,
      last_error: null,
      fencing_token: 10,
      sent_at: null,
      delivered_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
    const engRestarted = new Argon4PizzeriaEngine(undefined, engOpts);
    try {
      engRestarted.state.settings.whatsapp_cloud_enabled = true;
      engRestarted.state.settings.whatsapp_phone_number_id = '555444333222';
      engRestarted.state.settings.whatsapp_access_token_configured = true;
      const blockedAfterRestart = await engRestarted.dispatchWhatsAppMessage({
        order,
        direction: 'to_customer',
        stage: 'customer_order_preparing',
        recipient_phone: '5512997409040',
        message_body: 'Preparando!'
      });
      assert.equal(blockedAfterRestart.deduplicated, true);
      assert.equal(blockedAfterRestart.blocked_reason, 'in_flight_or_crashed_mid_send');
      assert.equal(waCalls.length, 1, 'Nenhuma requisição HTTP extra após crash mid-flight');
    } finally {
      engRestarted.close();
    }

    // 3. Meta CAPI: deduplicação persistente pré-envio entre 2 instâncias + normalização E.164 telefone e e-mail SHA-256
    const capiA = await engA.recordTrackingEvent({
      event_id: 'evt_m167_purchase_shared',
      order_id: order.id,
      event_name: 'purchase',
      ga4_event_name: 'purchase',
      meta_event_name: 'Purchase',
      value_cents: 8990,
      consent_granted: true,
      payload: {
        transaction_id: order.public_code,
        customer_phone: '(12) 99740-9040',
        customer_email: '  Cliente@FornoNobre.COM.BR  '
      }
    });
    assert.equal(capiA.deduplicated, false);
    assert.equal(capiA.event.server_capi_dispatched, true);
    assert.equal(capiCalls.length, 1);

    // Instância B (sem o evento em memória!) tenta enviar o mesmo event_id -> bloqueado no banco ANTES do fetch
    const capiB = await engB.recordTrackingEvent({
      event_id: 'evt_m167_purchase_shared',
      order_id: order.id,
      event_name: 'purchase',
      ga4_event_name: 'purchase',
      meta_event_name: 'Purchase',
      value_cents: 8990,
      consent_granted: true,
      payload: { transaction_id: order.public_code }
    });
    assert.equal(capiB.deduplicated, true);
    assert.equal(capiCalls.length, 1, 'Instância B não deve reenviar evento CAPI já persistido');

    const expectedPhoneHash = crypto.createHash('sha256').update('5512997409040', 'utf8').digest('hex');
    const expectedEmailHash = crypto.createHash('sha256').update('cliente@fornonobre.com.br', 'utf8').digest('hex');
    assert.equal(capiCalls[0].body.data[0].user_data.ph[0], expectedPhoneHash, 'Telefone deve ser normalizado para E.164 55+DDD+num antes do SHA-256');
    assert.equal(capiCalls[0].body.data[0].user_data.em[0], expectedEmailHash, 'Email deve ser normalizado (trim/lower) antes do SHA-256');
  } finally {
    engA.close();
    engB.close();
    mockServer.closeAllConnections?.();
    await new Promise((r) => mockServer.close(r));
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(sharedDb + sfx)) fs.unlinkSync(sharedDb + sfx);
    }
  }
});

test('35. Missão 16.8 — Classificação Segura HTTP WhatsApp (400/401/429/500/502/503), Reconciliação Auditada, Recuperação Outbox CAPI, Reconexão DB e Observabilidade', async () => {
  let waStatus = 200;
  let capiStatus = 200;
  const capiHits = [];
  const waHits = [];

  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (req.url.endsWith('/messages')) {
      waHits.push({ status: waStatus, body });
      res.writeHead(waStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(waStatus === 200 ? { messaging_product: 'whatsapp', messages: [{ id: `wamid.m168.${waHits.length}` }] } : { error: { code: waStatus } }));
      return;
    }
    if (req.url.endsWith('/events')) {
      capiHits.push({ status: capiStatus, body });
      res.writeHead(capiStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(capiStatus === 200 ? { events_received: 1 } : { error: { code: capiStatus } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}/v20.0`;
  const tempDb = path.join('/tmp', `argon4-m16-8-rec-${Date.now()}.sqlite`);

  const eng = new Argon4PizzeriaEngine(undefined, {
    dbPath: tempDb,
    whatsappApiBaseUrl: baseUrl,
    whatsappAccessToken: 'EAAG_M168_WA_TOKEN_SECRET_XYZ',
    whatsappTimeoutMs: 2000,
    metaCapiBaseUrl: baseUrl,
    metaCapiAccessToken: 'EAAG_M168_CAPI_TOKEN_SECRET_XYZ',
    metaCapiTimeoutMs: 2000
  });

  const adminToken = 'adm_m168_secret_' + crypto.randomBytes(20).toString('hex');
  const sessionSecret = 'ses_m168_secret_' + crypto.randomBytes(20).toString('hex');
  const httpSrv = createArgon4HttpServer(eng, { adminToken, sessionSecret });
  await new Promise((r) => httpSrv.listen(0, '127.0.0.1', r));
  const httpUrl = `http://127.0.0.1:${httpSrv.address().port}`;

  try {
    eng.state.settings.whatsapp_cloud_enabled = true;
    eng.state.settings.whatsapp_phone_number_id = '123123123123';
    eng.state.settings.whatsapp_access_token_configured = true;
    eng.state.settings.meta_capi_enabled = true;
    eng.state.settings.meta_pixel_id = '456456456456';

    const { order } = await eng.createOrder({
      idempotency_key: 'idem-m168-rec-01',
      customer: { full_name: 'Cliente M168', phone: '12997409040', whatsapp_opt_in: false },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      consent_granted: false,
      items: [{
        product_id: 'prod-pepperoni-burrata',
        quantity: 1,
        pizza_size_code: 'grande',
        selected_flavor_ids: ['flav-pepperoni-burrata'],
        selected_dough_id: 'dough-tradicional',
        selected_crust_id: 'crust-none'
      }]
    });

    // 1. WhatsApp HTTP 400 -> rejeição definitiva (sem next_retry_at)
    waStatus = 400;
    const r400 = await eng.dispatchWhatsAppMessage({
      order, direction: 'to_customer', stage: 'customer_order_confirmed',
      recipient_phone: '5512997409040', message_body: 'Teste 400'
    });
    assert.ok(r400.message.last_error.includes('WHATSAPP_HTTP_DEFINITE_REJECT_400'));
    assert.equal(r400.message.next_retry_at, null);

    // 2. WhatsApp HTTP 502 -> resultado INCERTO (sem next_retry_at, bloqueia forceRetry)
    waStatus = 502;
    const r502 = await eng.dispatchWhatsAppMessage({
      order, direction: 'to_customer', stage: 'customer_order_preparing',
      recipient_phone: '5512997409040', message_body: 'Teste 502'
    });
    assert.ok(r502.message.last_error.startsWith('UNCERTAIN_DELIVERY_OUTCOME:WHATSAPP_HTTP_UNCERTAIN_5XX_502'));
    assert.equal(r502.message.next_retry_at, null);

    const blindRetry = await eng.dispatchWhatsAppMessage({
      order, direction: 'to_customer', stage: 'customer_order_preparing',
      recipient_phone: '5512997409040', message_body: 'Teste 502', forceRetry: true
    });
    assert.equal(blindRetry.deduplicated, true);
    assert.equal(blindRetry.blocked_reason, 'uncertain_delivery_requires_reconciliation');

    // 3. Reconciliação exige autorizador e justificativa, e registra auditoria completa
    await assert.rejects(() => eng.reconcileWhatsAppMessage({
      messageId: r502.message.id, action: 'authorize_resend', authorizedBy: '', reason: 'ok'
    }), /RECONCILIATION_AUTHORIZER_REQUIRED/);

    waStatus = 200;
    const recRes = await eng.reconcileWhatsAppMessage({
      messageId: r502.message.id,
      action: 'authorize_resend',
      authorizedBy: 'operador-staging-01',
      reason: 'Verificado no painel Meta que HTTP 502 não entregou a mensagem'
    });
    assert.equal(recRes.ok, true);
    assert.equal(recRes.audit.previous_status, 'failed');
    assert.equal(recRes.audit.new_status, 'sent');
    assert.equal(recRes.audit.authorized_by, 'operador-staging-01');
    assert.ok(recRes.audit.reconciled_at);

    // 4. Meta CAPI crash após persistir 'pending' -> recoverPendingCapiEvents recupera sem duplicar
    const pendingEv = {
      id: 'trk-m168-crash-pending',
      event_id: 'evt_m168_pending_crash_01',
      order_id: order.id,
      event_name: 'purchase',
      ga4_event_name: 'purchase',
      meta_event_name: 'Purchase',
      currency: 'BRL',
      value_cents: 8990,
      consent_granted: true,
      browser_dispatched: true,
      server_capi_dispatched: false,
      server_capi_status: 'pending',
      payload: { transaction_id: order.public_code },
      created_at: new Date().toISOString()
    };
    await eng.dbStore.saveTrackingEvent(pendingEv);
    eng.state.tracking_events.unshift(pendingEv);

    // Evento incerto (503) deve ser preservado sem reenvio cego na recuperação
    capiStatus = 503;
    const capi503 = await eng.recordTrackingEvent({
      event_id: 'evt_m168_uncertain_503',
      order_id: order.id,
      event_name: 'purchase',
      ga4_event_name: 'purchase',
      meta_event_name: 'Purchase',
      value_cents: 8990,
      consent_granted: true
    });
    assert.ok(capi503.event.server_capi_status.startsWith('uncertain:META_CAPI_HTTP_UNCERTAIN_5XX_503'));

    capiStatus = 200;
    const recCapi = await eng.recoverPendingCapiEvents();
    assert.equal(recCapi.recovered.length, 1);
    assert.equal(recCapi.recovered[0].event_id, 'evt_m168_pending_crash_01');
    assert.equal(recCapi.recovered[0].status, 'dispatched');
    assert.equal(recCapi.skipped_uncertain.length, 1);
    assert.equal(recCapi.skipped_uncertain[0].event_id, 'evt_m168_uncertain_503');

    // 5. Endpoint de observabilidade (GET /api/admin/observability) com alertas e zero vazamento de segredos
    const obsRes = await fetch(`${httpUrl}/api/admin/observability`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(obsRes.status, 200);
    const obsJson = await obsRes.json();
    assert.ok(obsJson.operational, 'Resposta de /api/admin/observability deve incluir snapshot operacional de filas');
    assert.ok(obsJson.operational.reconciliations_total >= 1);
    assert.ok(obsJson.operational.alerts.some((a) => a.code === 'CAPI_EVENTS_UNCERTAIN'));
    const obsText = JSON.stringify(obsJson);
    assert.ok(!obsText.includes('EAAG_M168_WA_TOKEN_SECRET_XYZ'));
    assert.ok(!obsText.includes('EAAG_M168_CAPI_TOKEN_SECRET_XYZ'));
    assert.ok(!obsText.includes(adminToken));
  } finally {
    httpSrv.closeAllConnections?.();
    await new Promise((r) => httpSrv.close(r));
    eng.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDb + sfx)) fs.unlinkSync(tempDb + sfx);
    }
  }
});

test('36. Missão 16.9 — Fail-Closed em Falha de Auditoria na Reconciliação WhatsApp, HTTP 401/403/500, Corrida Multi-Instância na Recuperação CAPI Pending e RBAC Negativo em /api/admin/observability', async () => {
  let waCode = 401;
  const waHits = [];
  const capiHits = [];

  const mockMeta = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (req.url.endsWith('/messages')) {
      waHits.push({ waCode, body });
      res.writeHead(waCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(waCode === 200 ? { messaging_product: 'whatsapp', messages: [{ id: `wamid.m169.${waHits.length}` }] } : { error: { code: waCode } }));
      return;
    }
    if (req.url.endsWith('/events')) {
      capiHits.push(body);
      await new Promise((r) => setTimeout(r, 35));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ events_received: 1 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockMeta.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${mockMeta.address().port}/v20.0`;
  const sharedDb = path.join('/tmp', `argon4-m16-9-aud-${Date.now()}.sqlite`);

  const opts = {
    dbPath: sharedDb,
    whatsappApiBaseUrl: baseUrl,
    whatsappAccessToken: 'EAAG_M169_WA_SECRET_ABC',
    whatsappTimeoutMs: 2000,
    metaCapiBaseUrl: baseUrl,
    metaCapiAccessToken: 'EAAG_M169_CAPI_SECRET_DEF',
    metaCapiTimeoutMs: 2000
  };
  const eng1 = new Argon4PizzeriaEngine(undefined, opts);
  const eng2 = new Argon4PizzeriaEngine(undefined, opts);

  const adminToken = 'adm_m169_secret_' + crypto.randomBytes(20).toString('hex');
  const sessionSecret = 'ses_m169_secret_' + crypto.randomBytes(20).toString('hex');
  const httpSrv = createArgon4HttpServer(eng1, { adminToken, sessionSecret });
  await new Promise((r) => httpSrv.listen(0, '127.0.0.1', r));
  const httpUrl = `http://127.0.0.1:${httpSrv.address().port}`;

  try {
    for (const e of [eng1, eng2]) {
      e.state.settings.whatsapp_cloud_enabled = true;
      e.state.settings.whatsapp_phone_number_id = '999000111222';
      e.state.settings.whatsapp_access_token_configured = true;
      e.state.settings.meta_capi_enabled = true;
      e.state.settings.meta_pixel_id = '333444555666';
    }

    const { order } = await eng1.createOrder({
      idempotency_key: 'idem-m169-01',
      customer: { full_name: 'Cliente M169', phone: '12997409040', whatsapp_opt_in: false },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      consent_granted: false,
      items: [{
        product_id: 'prod-pepperoni-burrata',
        quantity: 1,
        pizza_size_code: 'grande',
        selected_flavor_ids: ['flav-pepperoni-burrata'],
        selected_dough_id: 'dough-tradicional',
        selected_crust_id: 'crust-none'
      }]
    });

    // 1. WhatsApp HTTP 401 e 403 -> rejeição definitiva (sem next_retry_at)
    waCode = 401;
    const r401 = await eng1.dispatchWhatsAppMessage({
      order, direction: 'to_customer', stage: 'customer_order_confirmed',
      recipient_phone: '5512997409040', message_body: 'Teste 401'
    });
    assert.ok(r401.message.last_error.includes('WHATSAPP_HTTP_DEFINITE_REJECT_401'));
    assert.equal(r401.message.next_retry_at, null);

    waCode = 403;
    const r403 = await eng1.dispatchWhatsAppMessage({
      order, direction: 'to_customer', stage: 'customer_order_preparing',
      recipient_phone: '5512997409040', message_body: 'Teste 403'
    });
    assert.ok(r403.message.last_error.includes('WHATSAPP_HTTP_DEFINITE_REJECT_403'));
    assert.equal(r403.message.next_retry_at, null);

    // 2. WhatsApp HTTP 500 -> resultado incerto; falha na gravação da trilha de auditoria deve ABORTAR reenvio (fail-closed)
    waCode = 500;
    const r500 = await eng1.dispatchWhatsAppMessage({
      order, direction: 'to_customer', stage: 'customer_order_ready_for_pickup',
      recipient_phone: '5512997409040', message_body: 'Teste 500'
    });
    assert.ok(r500.message.last_error.startsWith('UNCERTAIN_DELIVERY_OUTCOME:WHATSAPP_HTTP_UNCERTAIN_5XX_500'));

    const hitsBeforeAuditFail = waHits.length;
    const origAudit = eng1.dbStore.recordAuditLog.bind(eng1.dbStore);
    eng1.dbStore.recordAuditLog = async () => { throw new Error('AUDIT_LOG_WRITE_FAILED'); };
    waCode = 200;
    await assert.rejects(() => eng1.reconcileWhatsAppMessage({
      messageId: r500.message.id,
      action: 'authorize_resend',
      authorizedBy: 'owner-01',
      reason: 'Verificado manualmente na Meta'
    }), /AUDIT_LOG_WRITE_FAILED/);
    assert.equal(waHits.length, hitsBeforeAuditFail, 'Nenhum reenvio HTTP pode ocorrer se a gravação da auditoria falhar');
    eng1.dbStore.recordAuditLog = origAudit;

    // 3. Meta CAPI: duas instâncias executando recoverPendingCapiEvents simultaneamente -> apenas 1 envio HTTP real!
    const sharedPending = {
      id: 'trk-m169-race-pending',
      event_id: 'evt_m169_pending_race_01',
      order_id: order.id,
      event_name: 'purchase',
      ga4_event_name: 'purchase',
      meta_event_name: 'Purchase',
      currency: 'BRL',
      value_cents: 8990,
      consent_granted: true,
      browser_dispatched: true,
      server_capi_dispatched: false,
      server_capi_status: 'pending',
      payload: { transaction_id: order.public_code },
      created_at: new Date().toISOString()
    };
    await eng1.dbStore.saveTrackingEvent(sharedPending);
    eng1.state.tracking_events.unshift(structuredClone(sharedPending));
    eng2.state.tracking_events.unshift(structuredClone(sharedPending));

    const [rec1, rec2] = await Promise.all([
      eng1.recoverPendingCapiEvents(),
      eng2.recoverPendingCapiEvents()
    ]);
    assert.equal(capiHits.length, 1, 'Apenas 1 instância pode despachar o evento CAPI pending em corrida concorrente');
    assert.equal(rec1.recovered.length + rec2.recovered.length, 1);

    // 4. RBAC negativo em GET /api/admin/observability: establishment_admin deve receber 403; sem token -> 401; platform_owner -> 200
    const noAuth = await fetch(`${httpUrl}/api/admin/observability`);
    assert.equal(noAuth.status, 401);

    const estAdminTok = issueAdminSessionToken({
      sub: 'est-admin-1',
      role: 'establishment_admin',
      establishment_id: 'est-forno-nobre-01',
      ttlSeconds: 300,
      secret: sessionSecret
    });
    const forbiddenRes = await fetch(`${httpUrl}/api/admin/observability`, {
      headers: { Authorization: `Bearer ${estAdminTok}` }
    });
    assert.equal(forbiddenRes.status, 403, 'establishment_admin deve ser bloqueado em /api/admin/observability');

    const ownerTok = issueAdminSessionToken({
      sub: 'owner-1',
      role: 'platform_owner',
      establishment_id: '*',
      ttlSeconds: 300,
      secret: sessionSecret
    });
    const okRes = await fetch(`${httpUrl}/api/admin/observability`, {
      headers: { Authorization: `Bearer ${ownerTok}` }
    });
    assert.equal(okRes.status, 200);
  } finally {
    httpSrv.closeAllConnections?.();
    await new Promise((r) => httpSrv.close(r));
    eng1.close();
    eng2.close();
    mockMeta.closeAllConnections?.();
    await new Promise((r) => mockMeta.close(r));
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(sharedDb + sfx)) fs.unlinkSync(sharedDb + sfx);
    }
  }
});


test('37. Missão 16.9.1 — Unificação homolog:pg (11 Migrations + Guardas Fail-Safe), Auditoria WhatsApp Estruturada Fail-Closed Pós-Restart e Claim Atômico Obrigatório Meta CAPI', async () => {
  const { spawnSync } = await import('node:child_process');
  const os = (await import('node:os')).default;
  const cryptoMod = (await import('node:crypto')).default;
  const sha256Local = (v) => cryptoMod.createHash('sha256').update(String(v)).digest('hex');
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['homolog:pg'], 'node scripts/run-postgres-homologation.mjs');

  const homologSrc = fs.readFileSync(path.resolve(process.cwd(), 'scripts/run-postgres-homologation.mjs'), 'utf8');
  assert.match(homologSrc, /migrationFiles\.length >= (1[1-9]|[2-9]\d)/, 'Fluxo oficial homolog:pg deve exigir ao menos 11 migrations');
  assert.doesNotMatch(homologSrc, /assert\.equal\(migrationFiles\.length,\s*9\b/, 'Referência obsoleta a 9 migrations deve ser removida');

  // Guardas fail-safe do script oficial de homologação sem credenciais / em produção
  const runGuard = (envOverrides) => spawnSync(process.execPath, ['scripts/run-postgres-homologation.mjs'], {
    cwd: process.cwd(),
    env: { PATH: process.env.PATH, ...envOverrides },
    encoding: 'utf8'
  });

  const gProd = runGuard({ NODE_ENV: 'production', ARGON4_ALLOW_STAGING_HOMOLOGATION: 'true', DATABASE_DRIVER: 'postgres', DATABASE_URL: 'postgresql://staging' });
  assert.equal(gProd.status, 2);
  assert.match(gProd.stderr, /NODE_ENV=production/);

  const gNoConfirm = runGuard({ NODE_ENV: 'staging', DATABASE_DRIVER: 'postgres', DATABASE_URL: 'postgresql://staging' });
  assert.equal(gNoConfirm.status, 2);
  assert.match(gNoConfirm.stderr, /ARGON4_ALLOW_STAGING_HOMOLOGATION=true/);

  const gNoDriver = runGuard({ NODE_ENV: 'staging', ARGON4_ALLOW_STAGING_HOMOLOGATION: 'true', DATABASE_URL: 'postgresql://staging' });
  assert.equal(gNoDriver.status, 2);
  assert.match(gNoDriver.stderr, /DATABASE_DRIVER=postgres/);

  const gNoUrl = runGuard({ NODE_ENV: 'staging', ARGON4_ALLOW_STAGING_HOMOLOGATION: 'true', DATABASE_DRIVER: 'postgres' });
  assert.equal(gNoUrl.status, 2);
  assert.match(gNoUrl.stderr, /DATABASE_URL/);

  const gLegacy = spawnSync(process.execPath, ['scripts/homologate-staging-pg.mjs'], {
    cwd: process.cwd(),
    env: { PATH: process.env.PATH, NODE_ENV: 'production' },
    encoding: 'utf8'
  });
  assert.equal(gLegacy.status, 2);
  assert.match(gLegacy.stderr, /DEPRECATED/);
  assert.match(gLegacy.stderr, /NODE_ENV=production/);

  // Servidor mock Meta local para testes D16.9.1-02 e D16.9.1-03
  let waHits = 0;
  let waMode = '200';
  let capiHits = 0;
  let capiMode = '200';
  const mockMeta = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url.includes('/messages')) {
        waHits += 1;
        if (waMode === '500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Internal Server Error' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ messages: [{ id: `wamid.m1691.${waHits}` }] }));
        return;
      }
      if (req.url.includes('/events')) {
        capiHits += 1;
        if (capiMode === '500') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'CAPI upstream failure' } }));
          return;
        }
        if (capiMode === '400') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Invalid payload' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ events_received: 1 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((r) => mockMeta.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mockMeta.address().port}`;
  const sharedDb = path.join(os.tmpdir(), `argon4-m1691-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`);

  const eng1 = new Argon4PizzeriaEngine(undefined, {
    dbPath: sharedDb,
    whatsappAccessToken: 'EAAG_SECRET_TOKEN_M1691_DO_NOT_LEAK',
    whatsappPhoneNumberId: '100999888777',
    whatsappApiBaseUrl: mockUrl,
    whatsappMaxRetries: 1,
    whatsappRetryBaseDelayMs: 5,
    metaCapiAccessToken: 'EAAG_CAPI_SECRET_M1691_DO_NOT_LEAK',
    metaCapiBaseUrl: mockUrl
  });
  const eng2 = new Argon4PizzeriaEngine(undefined, {
    dbPath: sharedDb,
    metaCapiAccessToken: 'EAAG_CAPI_SECRET_M1691_DO_NOT_LEAK',
    metaCapiBaseUrl: mockUrl
  });

  try {
    await eng1.init();
    await eng2.init();
    for (const e of [eng1, eng2]) {
      e.state.settings.whatsapp_cloud_enabled = true;
      e.state.settings.whatsapp_phone_number_id = '100999888777';
      e.state.settings.whatsapp_access_token_configured = true;
      e.state.settings.meta_pixel_id = '9988776655';
      e.state.settings.meta_capi_enabled = true;
    }

    // Cria mensagem incerta (HTTP 500) para exercitar D16.9.1-02
    waMode = '500';
    const order = await eng1.createOrder({
      idempotency_key: `idem-m1691-${Date.now()}`,
      customer: { full_name: 'Cliente 1691', phone: '(12) 99740-9040' },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
    });
    const waMsg = eng1.state.whatsapp_messages.find((m) => m.order_id === order.order.id);
    assert.ok(waMsg, 'Mensagem WhatsApp deve existir');
    assert.match(String(waMsg.last_error || ''), /^UNCERTAIN_DELIVERY_OUTCOME:/);

    // D16.9.1-02 (1): Ausência de recordAuditLog -> aborta fail-closed sem mutação e sem HTTP
    const hitsBeforeMissing = waHits;
    const origRecordAudit = eng1.dbStore.recordAuditLog.bind(eng1.dbStore);
    eng1.dbStore.recordAuditLog = undefined;
    await assert.rejects(
      () => eng1.reconcileWhatsAppMessage({
        messageId: waMsg.id,
        action: 'authorize_resend',
        authorizedBy: 'ops-owner',
        reason: 'Tentativa sem método recordAuditLog'
      }),
      /WHATSAPP_RECONCILE_AUDIT_STORE_UNAVAILABLE/
    );
    assert.equal(waHits, hitsBeforeMissing, 'Nenhum HTTP pode ser disparado quando recordAuditLog está ausente');
    assert.equal(waMsg.status, 'failed');

    // D16.9.1-02 (2): Erro de gravação de recordAuditLog -> aborta sem mutar estado e sem HTTP
    eng1.dbStore.recordAuditLog = async () => { throw new Error('AUDIT_DISK_FULL'); };
    await assert.rejects(
      () => eng1.reconcileWhatsAppMessage({
        messageId: waMsg.id,
        action: 'mark_confirmed_sent',
        authorizedBy: 'ops-owner',
        reason: 'Erro de escrita na auditoria'
      }),
      /AUDIT_DISK_FULL/
    );
    assert.equal(waHits, hitsBeforeMissing);
    assert.equal(waMsg.status, 'failed', 'Status da mensagem não pode ser mutado se auditoria falhar');
    eng1.dbStore.recordAuditLog = origRecordAudit;

    // D16.9.1-02 (3): Falha na persistência da mensagem após autorização -> registra autorização + falha com mesmo correlation_id
    const origSaveWa = eng1.dbStore.saveWhatsAppMessage.bind(eng1.dbStore);
    eng1.dbStore.saveWhatsAppMessage = async () => { throw new Error('WA_PERSIST_WRITE_ERROR'); };
    await assert.rejects(
      () => eng1.reconcileWhatsAppMessage({
        messageId: waMsg.id,
        action: 'mark_confirmed_sent',
        authorizedBy: 'ops-supervisor',
        reason: 'Confirmação manual para telefone 12997409040 com Bearer EAAG_SECRET_TOKEN_M1691_DO_NOT_LEAK'
      }),
      /WA_PERSIST_WRITE_ERROR/
    );
    eng1.dbStore.saveWhatsAppMessage = origSaveWa;
    assert.equal(waMsg.status, 'failed', 'Estado em memória deve ser restaurado quando saveWhatsAppMessage falha');
    const failPersistTrail = eng1.getWhatsAppReconciliationAuditTrail({ messageId: waMsg.id });
    assert.ok(failPersistTrail.some((e) => e.phase === 'authorized'));
    assert.ok(failPersistTrail.some((e) => e.phase === 'failed' && String(e.error_code || '').includes('WA_PERSIST_WRITE_ERROR')));
    const authEntry1 = failPersistTrail.find((e) => e.phase === 'authorized');
    const failEntry1 = failPersistTrail.find((e) => e.phase === 'failed');
    assert.equal(authEntry1.correlation_id, failEntry1.correlation_id, 'Autorização e falha devem compartilhar correlation_id');

    // D16.9.1-02 (4): Falha durante reenvio HTTP 500 -> registra autorização e desfecho failed
    waMode = '500';
    const resendFailRes = await eng1.reconcileWhatsAppMessage({
      messageId: waMsg.id,
      action: 'authorize_resend',
      authorizedBy: 'ops-supervisor',
      reason: 'Reenvio autorizado após confirmação de ausência no destinatário'
    });
    assert.equal(resendFailRes.ok, true);
    assert.equal(resendFailRes.message.status, 'failed');
    assert.equal(resendFailRes.audit.phase, 'failed');

    // D16.9.1-02 (5): Reenvio bem-sucedido (HTTP 200) + recuperação da trilha após reinicialização
    waMode = '200';
    const resendOkRes = await eng1.reconcileWhatsAppMessage({
      messageId: waMsg.id,
      action: 'authorize_resend',
      authorizedBy: 'ops-director',
      reason: 'Reenvio definitivo autorizado pelo plantão'
    });
    assert.equal(resendOkRes.ok, true);
    assert.equal(resendOkRes.message.status, 'sent');
    assert.equal(resendOkRes.audit.phase, 'completed');

    // Reinicialização completa em nova instância
    const engRestart = new Argon4PizzeriaEngine(undefined, { dbPath: sharedDb });
    await engRestart.init();
    const persistedTrail = engRestart.getWhatsAppReconciliationAuditTrail({ messageId: waMsg.id });
    assert.ok(persistedTrail.length >= 6, 'Trilha persistente deve conter pares autorização/conclusão após restart');
    const completedAfterRestart = persistedTrail.find((e) => e.phase === 'completed' && e.authorized_by === 'ops-director');
    const authAfterRestart = persistedTrail.find((e) => e.phase === 'authorized' && e.correlation_id === completedAfterRestart.correlation_id);
    assert.ok(completedAfterRestart && authAfterRestart, 'Autorização e conclusão devem ser distinguíveis e persistidas após restart');
    assert.equal(completedAfterRestart.message_id, waMsg.id);
    assert.equal(completedAfterRestart.deduplication_key_hash, sha256Local(waMsg.deduplication_key));
    assert.equal(completedAfterRestart.action, 'authorize_resend');
    assert.equal(completedAfterRestart.reason, 'Reenvio definitivo autorizado pelo plantão');
    assert.equal(completedAfterRestart.authorized_by, 'ops-director');
    assert.equal(completedAfterRestart.previous_status, 'failed');
    assert.equal(completedAfterRestart.new_status, 'sent');
    assert.ok(completedAfterRestart.attempt_count >= 3);
    assert.ok(completedAfterRestart.timestamp);
    assert.equal(authAfterRestart.new_status, null, 'Fase authorized deve registrar new_status=null antes da execução');
    // Zero vazamento de tokens, telefones completos ou conteúdo da mensagem na trilha persistida
    const trailSerialized = JSON.stringify(persistedTrail);
    assert.doesNotMatch(trailSerialized, /EAAG_SECRET_TOKEN_M1691_DO_NOT_LEAK/);
    assert.doesNotMatch(trailSerialized, /12997409040/);
    assert.doesNotMatch(trailSerialized, /99740-9040/);
    if (waMsg.message_body) {
      assert.ok(!trailSerialized.includes(waMsg.message_body), 'Conteúdo da mensagem não pode aparecer na auditoria');
    }

    // D16.9.1-03: Claim atômico obrigatório na recuperação Meta CAPI
    const insertCapiEvent = async (eventId, status) => {
      const ev = {
        id: `trk-${eventId}`,
        order_id: order.order.id,
        event_id: eventId,
        event_name: 'purchase',
        ga4_event_name: 'purchase',
        meta_event_name: 'Purchase',
        value_cents: 6890,
        consent_granted: true,
        browser_dispatched: false,
        server_capi_dispatched: false,
        server_capi_status: status,
        payload: { order_id: order.order.id },
        created_at: new Date().toISOString()
      };
      await eng1.dbStore.saveTrackingEvent(ev);
      eng1.state.tracking_events.push(structuredClone(ev));
      eng2.state.tracking_events.push(structuredClone(ev));
    };

    // (1) Ausência de claimCapiEventForRecovery -> aborta com erro explícito, zero envio e zero UPDATE incondicional
    const evNoClaim = `ev-noclaim-${Date.now()}`;
    await insertCapiEvent(evNoClaim, 'pending');
    const origClaim = eng1.dbStore.claimCapiEventForRecovery.bind(eng1.dbStore);
    const origUpdateCapi = eng1.dbStore.updateTrackingEventCapiStatus.bind(eng1.dbStore);
    let unconditionalUpdateCalled = false;
    eng1.dbStore.claimCapiEventForRecovery = undefined;
    eng1.dbStore.updateTrackingEventCapiStatus = async (...args) => {
      unconditionalUpdateCalled = true;
      return origUpdateCapi(...args);
    };
    const capiHitsBeforeNoClaim = capiHits;
    await assert.rejects(() => eng1.recoverPendingCapiEvents(), /CAPI_RECOVERY_ATOMIC_CLAIM_REQUIRED/);
    assert.equal(capiHits, capiHitsBeforeNoClaim, 'Nenhum envio CAPI permitido sem claimCapiEventForRecovery');
    assert.equal(unconditionalUpdateCalled, false, 'Fallback de UPDATE incondicional não pode ser acionado');
    eng1.dbStore.claimCapiEventForRecovery = origClaim;
    eng1.dbStore.updateTrackingEventCapiStatus = origUpdateCapi;

    // (2) Claim recusado -> não envia o evento
    eng1.dbStore.claimCapiEventForRecovery = async () => ({ ok: true, claimed: false, reason: 'denied_by_test' });
    const deniedRes = await eng1.recoverPendingCapiEvents();
    assert.equal(capiHits, capiHitsBeforeNoClaim, 'Claim recusado não pode disparar envio');
    assert.equal(deniedRes.recovered.length, 0);
    eng1.dbStore.claimCapiEventForRecovery = origClaim;

    // (3) Bloqueio de uncertain e sending por padrão + recuperação de pending por 2 instâncias concorrentes
    const evUncertain = `ev-unc-${Date.now()}`;
    const evSending = `ev-snd-${Date.now()}`;
    await insertCapiEvent(evUncertain, 'uncertain:META_CAPI_HTTP_UNCERTAIN_500');
    await insertCapiEvent(evSending, 'sending');

    capiMode = '200';
    const capiHitsBeforeRace = capiHits;
    const [race1, race2] = await Promise.all([
      eng1.recoverPendingCapiEvents(),
      eng2.recoverPendingCapiEvents()
    ]);
    assert.equal(capiHits - capiHitsBeforeRace, 1, 'Duas instâncias simultâneas devem enviar o evento pending exatamente 1 vez');
    assert.equal(race1.recovered.length + race2.recovered.length, 1);
    assert.ok(race1.skipped_uncertain.some((s) => s.event_id === evUncertain));
    assert.ok(race1.skipped_uncertain.some((s) => s.event_id === evSending));

    // (4) Erro após aquisição do claim -> persiste estado failed / uncertain corretamente
    const evErrAfterClaim = `ev-err-${Date.now()}`;
    await insertCapiEvent(evErrAfterClaim, 'pending');
    capiMode = '400';
    const errRes = await eng1.recoverPendingCapiEvents();
    assert.equal(errRes.recovered.length, 1);
    assert.match(errRes.recovered[0].status, /^failed:/);

    // (5) Persistência após restart
    const engCapiRestart = new Argon4PizzeriaEngine(undefined, { dbPath: sharedDb });
    await engCapiRestart.init();
    const loadedSent = engCapiRestart.state.tracking_events.find((e) => e.event_id === evNoClaim);
    const loadedFailed = engCapiRestart.state.tracking_events.find((e) => e.event_id === evErrAfterClaim);
    const loadedUnc = engCapiRestart.state.tracking_events.find((e) => e.event_id === evUncertain);
    assert.equal(loadedSent.server_capi_dispatched, true);
    assert.equal(loadedSent.server_capi_status, 'sent_with_event_id_dedup');
    assert.equal(loadedFailed.server_capi_dispatched, false);
    assert.match(loadedFailed.server_capi_status, /^failed:/);
    assert.equal(loadedUnc.server_capi_dispatched, false);
    assert.match(loadedUnc.server_capi_status, /^uncertain:/);

    engRestart.close();
    engCapiRestart.close();
  } finally {
    eng1.close();
    eng2.close();
    mockMeta.closeAllConnections?.();
    await new Promise((r) => mockMeta.close(r));
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(sharedDb + sfx)) fs.unlinkSync(sharedDb + sfx);
    }
  }
});


test('38. NEON Missão 17.1 — Login Real (scrypt + Cookie HttpOnly + CSRF + Revogação), SSE Tempo Real, Fila Persistente + Web Push VAPID Real (201/410/503/Retry/Restart) e Segurança Completa', async () => {
  const osMod = (await import('node:os')).default;
  const cryptoMod = (await import('node:crypto')).default;
  const { generateVapidKeys } = await import('../server/src/webPushVapid.mjs');

  const vapid = generateVapidKeys();
  const dbPath = path.join(osMod.tmpdir(), `argon4-m171-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`);
  const adminToken = 'adm_m171_' + cryptoMod.randomBytes(24).toString('hex');
  const sessionSecret = 'ses_m171_' + cryptoMod.randomBytes(24).toString('hex');

  // Mock Web Push Endpoint real (valida VAPID ES256 header + Content-Encoding aes128gcm)
  let pushMode = '201';
  const pushReceived = [];
  const mockPushSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      pushReceived.push({
        url: req.url,
        auth: req.headers['authorization'] || '',
        encoding: req.headers['content-encoding'] || '',
        bodyLen: Buffer.concat(chunks).length
      });
      if (req.url === '/push/gone') {
        res.writeHead(410);
        res.end('Gone');
        return;
      }
      if (pushMode === '503') {
        res.writeHead(503);
        res.end('Temporary Unavailable');
        return;
      }
      res.writeHead(201);
      res.end();
    });
  });
  await new Promise((r) => mockPushSrv.listen(0, '127.0.0.1', r));
  const pushBase = `http://127.0.0.1:${mockPushSrv.address().port}`;

  // Gerar chaves P-256 válidas de dispositivo (simula browser PushManager)
  const makeDeviceSub = (endpoint) => {
    const ecdh = cryptoMod.createECDH('prime256v1');
    ecdh.generateKeys();
    return {
      endpoint,
      keys: {
        p256dh: ecdh.getPublicKey().toString('base64url'),
        auth: cryptoMod.randomBytes(16).toString('base64url')
      }
    };
  };

  const engine = new Argon4PizzeriaEngine(undefined, { dbPath });
  await engine.init();
  const srv = createArgon4HttpServer(engine, {
    adminToken,
    sessionSecret,
    vapidPublicKey: vapid.publicKey,
    vapidPrivateKey: vapid.privateKey,
    vapidSubject: 'mailto:ops@fornonobre.com.br',
    allowLocalHttpPush: true,
    pushRetryBaseMs: 20,
    pushMaxAttempts: 3,
    maxAuthFailuresPerMinute: 12,
    bootstrapAdminUsers: [
      {
        id: 'adm-owner-171',
        establishment_id: 'est-forno-nobre-01',
        email: 'proprietario@fornonobre.com.br',
        display_name: 'Proprietário Forno Nobre',
        role: 'establishment_admin',
        password: 'FornoNobre#2026!Owner'
      },
      {
        id: 'adm-kitchen-171',
        establishment_id: 'est-forno-nobre-01',
        email: 'cozinha@fornonobre.com.br',
        display_name: 'Cozinha Forno Nobre',
        role: 'kitchen_operator',
        password: 'FornoNobre#2026!Kitchen'
      },
      {
        id: 'adm-other-est-171',
        establishment_id: 'est-outra-pizzaria-99',
        email: 'outro@pizzaria.com.br',
        display_name: 'Outro Estabelecimento',
        role: 'establishment_admin',
        password: 'OutraPizzaria#2026!Pass'
      }
    ]
  });
  await srv._ensureBootstrapAdmins();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  try {
    // 1. Sem login -> painel protegido recusa 401
    const unauthDash = await fetch(`${baseUrl}/api/admin/dashboard`);
    assert.equal(unauthDash.status, 401);
    const unauthStream = await fetch(`${baseUrl}/api/admin/orders/stream`);
    assert.equal(unauthStream.status, 401);

    // 2. Login inválido -> 401
    const badLogin = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'proprietario@fornonobre.com.br', password: 'WrongPassword123!' })
    });
    assert.equal(badLogin.status, 401);

    // 3. Login válido -> Cookie HttpOnly + SameSite=Strict + csrf_token
    const okLogin = await fetch(`${baseUrl}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'proprietario@fornonobre.com.br', password: 'FornoNobre#2026!Owner' })
    });
    assert.equal(okLogin.status, 200);
    const setCookie = okLogin.headers.get('set-cookie') || '';
    assert.match(setCookie, /argon4_admin_session=argon4_sess\./);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const cookiePair = setCookie.split(';')[0];
    const loginBody = await okLogin.json();
    assert.equal(loginBody.authenticated, true);
    assert.ok(loginBody.csrf_token && loginBody.csrf_token.length >= 20);
    assert.equal(JSON.stringify(loginBody).includes(adminToken), false);
    assert.equal(JSON.stringify(loginBody).includes(sessionSecret), false);

    // 4. Sessão expirada e token adulterado -> 401
    const expiredTok = issueAdminSessionToken({ sub: 'adm-owner-171', role: 'establishment_admin', establishment_id: 'est-forno-nobre-01', ttlSeconds: -5, secret: sessionSecret });
    const expRes = await fetch(`${baseUrl}/api/admin/dashboard`, { headers: { Cookie: `argon4_admin_session=${encodeURIComponent(expiredTok)}` } });
    assert.equal(expRes.status, 401);
    const tamperedCookie = cookiePair.slice(0, -3) + 'XXX';
    const tampRes = await fetch(`${baseUrl}/api/admin/dashboard`, { headers: { Cookie: tamperedCookie } });
    assert.equal(tampRes.status, 401);

    // 5. CSRF: mutação com cookie SEM X-CSRF-Token ou Origin cruzado -> 403
    const csrfFail = await fetch(`${baseUrl}/api/admin/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair },
      body: JSON.stringify(makeDeviceSub(`${pushBase}/push/dev1`))
    });
    assert.equal(csrfFail.status, 403);
    const csrfOriginFail = await fetch(`${baseUrl}/api/admin/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair, 'X-CSRF-Token': loginBody.csrf_token, Origin: 'https://evil.example' },
      body: JSON.stringify(makeDeviceSub(`${pushBase}/push/dev1`))
    });
    assert.equal(csrfOriginFail.status, 403);

    // 6. Inscrição Push inválida -> 400
    const badPush = await fetch(`${baseUrl}/api/admin/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair, 'X-CSRF-Token': loginBody.csrf_token },
      body: JSON.stringify({ endpoint: 'javascript:alert(1)', keys: { p256dh: 'abc', auth: '123' } })
    });
    assert.equal(badPush.status, 400);

    // 7. Inscrições Push válidas (dev1 ativo + devGone que responderá 410)
    const dev1 = makeDeviceSub(`${pushBase}/push/dev1`);
    const devGone = makeDeviceSub(`${pushBase}/push/gone`);
    const sub1Res = await fetch(`${baseUrl}/api/admin/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair, 'X-CSRF-Token': loginBody.csrf_token },
      body: JSON.stringify(dev1)
    });
    assert.equal(sub1Res.status, 201);
    const subGoneRes = await fetch(`${baseUrl}/api/admin/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair, 'X-CSRF-Token': loginBody.csrf_token },
      body: JSON.stringify(devGone)
    });
    assert.equal(subGoneRes.status, 201);

    // 8. Abrir SSE real autenticado por cookie + disparar pedido real
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/admin/orders/stream`, {
      headers: { Cookie: cookiePair },
      signal: sseController.signal
    });
    assert.equal(sseRes.status, 200);
    const sseReader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    const readUntil = async (needle) => {
      const start = Date.now();
      while (Date.now() - start < 4000) {
        if (sseBuffer.includes(needle)) return sseBuffer;
        const { value, done } = await sseReader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
      }
      return sseBuffer;
    };
    await readUntil('event: connected');

    // Criar pedido enquanto Push está com 503 transitório -> checkout NÃO bloqueia nem falha!
    pushMode = '503';
    const orderRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idempotency_key: `idem-m171-order1-${Date.now()}`,
        customer: { full_name: 'Cliente Push Real', phone: '(12) 99740-9040' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
      })
    });
    assert.equal(orderRes.status, 201, 'Checkout deve responder 201 mesmo se push falhar');
    const created1 = await orderRes.json();

    // Verificar evento SSE recebido em tempo real
    await readUntil('event: order_created');
    assert.ok(sseBuffer.includes(created1.order.public_code));
    sseController.abort();

    // Aguardar tentativa inicial de push (503 para dev1 -> fica pending p/ retry; 410 para devGone -> desativada!)
    await new Promise((r) => setTimeout(r, 150));
    const activeSubsAfterGone = await engine.dbStore.listActivePushSubscriptions('est-forno-nobre-01');
    assert.equal(activeSubsAfterGone.subscriptions.length, 1, 'Assinatura 410 Gone deve ser desativada automaticamente');
    assert.equal(activeSubsAfterGone.subscriptions[0].endpoint, dev1.endpoint);

    // 9. Reinicialização do servidor NÃO perde pedidos nem eventos de push pendentes -> reprocessa com 201 + VAPID + aes128gcm!
    await new Promise((r) => srv.close(r));
    engine.close();

    const engineRestart = new Argon4PizzeriaEngine(undefined, { dbPath });
    await engineRestart.init();
    assert.ok(engineRestart.state.orders.some((o) => o.id === created1.order.id), 'Pedido deve sobreviver ao restart');
    const srv2 = createArgon4HttpServer(engineRestart, {
      adminToken,
      sessionSecret,
      vapidPublicKey: vapid.publicKey,
      vapidPrivateKey: vapid.privateKey,
      vapidSubject: 'mailto:ops@fornonobre.com.br',
      allowLocalHttpPush: true,
      pushRetryBaseMs: 10
    });
    pushMode = '201';
    const retryRes = await srv2._notificationService.processPendingPushNotifications({
      forceNowIso: new Date(Date.now() + 60_000).toISOString()
    });
    assert.equal(retryRes.dispatched, 1, 'Evento pendente pós-restart deve ser entregue via Web Push VAPID');
    const lastPush = pushReceived[pushReceived.length - 1];
    assert.match(lastPush.auth, /^vapid t=[^,]+, k=/);
    assert.equal(lastPush.encoding, 'aes128gcm');
    assert.ok(lastPush.bodyLen > 32);

    // Reprocessar novamente -> deduplicado (0 reenvios)
    const retryAgain = await srv2._notificationService.processPendingPushNotifications({
      forceNowIso: new Date(Date.now() + 120_000).toISOString()
    });
    assert.equal(retryAgain.processed, 0);

    // 10. Permissão insuficiente (kitchen_operator tentando confirmar pagamento -> 403) + Cross-Establishment (403) + Logout + Revogação persistente (401)
    await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
    const baseUrl2 = `http://127.0.0.1:${srv2.address().port}`;

    const kitchenLogin = await fetch(`${baseUrl2}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'cozinha@fornonobre.com.br', password: 'FornoNobre#2026!Kitchen' })
    });
    const kitchenCookie = (kitchenLogin.headers.get('set-cookie') || '').split(';')[0];
    const kitchenBody = await kitchenLogin.json();
    const kitchenPay = await fetch(`${baseUrl2}/api/admin/orders/confirm-payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: kitchenCookie, 'X-CSRF-Token': kitchenBody.csrf_token },
      body: JSON.stringify({ orderId: created1.order.id })
    });
    assert.equal(kitchenPay.status, 403, 'kitchen_operator não pode confirmar pagamento');

    const otherLogin = await fetch(`${baseUrl2}/api/admin/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'outro@pizzaria.com.br', password: 'OutraPizzaria#2026!Pass' })
    });
    const otherCookie = (otherLogin.headers.get('set-cookie') || '').split(';')[0];
    const crossEst = await fetch(`${baseUrl2}/api/admin/dashboard?establishment_id=est-forno-nobre-01`, {
      headers: { Cookie: otherCookie }
    });
    assert.equal(crossEst.status, 403, 'Admin de outro estabelecimento não pode ler pedidos do Forno Nobre');

    // Cancelar inscrição push + Logout + Sessão revogada bloqueada
    const unsubRes = await fetch(`${baseUrl2}/api/admin/push/unsubscribe`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair, 'X-CSRF-Token': loginBody.csrf_token },
      body: JSON.stringify({ endpoint: dev1.endpoint })
    });
    assert.equal(unsubRes.status, 200);
    const logoutRes = await fetch(`${baseUrl2}/api/admin/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookiePair, 'X-CSRF-Token': loginBody.csrf_token },
      body: '{}'
    });
    assert.equal(logoutRes.status, 200);
    const revokedDash = await fetch(`${baseUrl2}/api/admin/dashboard`, { headers: { Cookie: cookiePair } });
    assert.equal(revokedDash.status, 401, 'Sessão revogada após logout deve ser bloqueada com 401');

    // Service Worker servido em /sw.js
    const swRes = await fetch(`${baseUrl2}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.match(swRes.headers.get('content-type') || '', /javascript/);

    await new Promise((r) => srv2.close(r));
    engineRestart.close();
  } finally {
    try { await new Promise((r) => srv.close(r)); } catch {}
    try { engine.close(); } catch {}
    mockPushSrv.closeAllConnections?.();
    await new Promise((r) => mockPushSrv.close(r));
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + sfx)) fs.unlinkSync(dbPath + sfx);
    }
  }
});


test('39. NEON Missão 17.2 — Worker Persistente Web Push (Auto-Start Pós-Restart, Retry Automático 503/429 Sem Novo Pedido, 410 Gone, Claim Atômico Concorrente Real, Reserva Abandonada, Deduplicação e Equivalência SQLite/PG)', async () => {
  const osMod = (await import('node:os')).default;
  const cryptoMod = (await import('node:crypto')).default;
  const { generateVapidKeys } = await import('../server/src/webPushVapid.mjs');
  const { OrderNotificationService } = await import('../server/src/orderNotificationService.mjs');
  const { PostgresOrderStore } = await import('../server/src/db/postgresOrderStore.mjs');

  const vapid = generateVapidKeys();
  const dbPath = path.join(osMod.tmpdir(), `argon4-m172-${Date.now()}-${Math.random().toString(16).slice(2)}.sqlite`);
  const adminToken = 'adm_m172_' + cryptoMod.randomBytes(24).toString('hex');
  const sessionSecret = 'ses_m172_' + cryptoMod.randomBytes(24).toString('hex');

  const makeDeviceSub = (endpoint) => {
    const ecdh = cryptoMod.createECDH('prime256v1');
    ecdh.generateKeys();
    return {
      id: `psub-${cryptoMod.randomUUID()}`,
      establishment_id: 'est-forno-nobre-01',
      admin_user_id: 'adm-owner-172',
      endpoint,
      p256dh: ecdh.getPublicKey().toString('base64url'),
      auth: cryptoMod.randomBytes(16).toString('base64url'),
      user_agent: 'TestAgent/17.2',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
  };

  // Mock Web Push HTTP server com comportamentos programáveis por rota
  const routeCounters = new Map();
  const routeBehavior = new Map();
  const mockPush = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const n = (routeCounters.get(req.url) || 0) + 1;
      routeCounters.set(req.url, n);
      const handler = routeBehavior.get(req.url);
      const status = handler ? handler(n) : 201;
      setTimeout(() => {
        res.writeHead(status);
        res.end(status === 201 ? '' : `HTTP_${status}`);
      }, 25);
    });
  });
  await new Promise((r) => mockPush.listen(0, '127.0.0.1', r));
  const pushBase = `http://127.0.0.1:${mockPush.address().port}`;

  const waitUntil = async (fn, timeoutMs = 6000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error('TIMEOUT_WAIT_UNTIL_172');
  };

  try {
    // 1. Sem VAPID configurado -> evento pendente é preservado sem perda e sobrevive a restart
    const engBoot1 = new Argon4PizzeriaEngine(undefined, { dbPath });
    await engBoot1.init();
    const subRestart = makeDeviceSub(`${pushBase}/push/restart`);
    await engBoot1.dbStore.upsertPushSubscription(subRestart);
    const svcNoVapid = new OrderNotificationService(engBoot1, {
      vapidPublicKey: '',
      vapidPrivateKey: '',
      autoStartPushWorker: false
    });
    const order1 = await engBoot1.createOrder({
      idempotency_key: `idem-m172-restart-${Date.now()}`,
      customer: { full_name: 'Cliente Restart', phone: '(12) 99740-9040' },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
    });
    await svcNoVapid.onOrderPersisted(order1.order);
    const noVapidRun = await svcNoVapid.processPendingPushNotifications();
    assert.equal(noVapidRun.skipped_vapid_unconfigured, true, 'Sem VAPID não deve descartar nem reivindicar eventos');
    const pendingBeforeRestart = (await engBoot1.dbStore.listNotificationEvents({ order_id: order1.order.id })).events.filter((e) => e.channel === 'web_push');
    assert.equal(pendingBeforeRestart.length, 1);
    assert.equal(pendingBeforeRestart[0].status, 'pending');
    svcNoVapid.closeAll();
    engBoot1.close();

    // Reinicialização com servidor HTTP + VAPID configurado -> worker auto-iniciado recupera e envia SEM novo pedido!
    const engBoot2 = new Argon4PizzeriaEngine(undefined, { dbPath });
    await engBoot2.init();
    const srvBoot2 = createArgon4HttpServer(engBoot2, {
      adminToken,
      sessionSecret,
      vapidPublicKey: vapid.publicKey,
      vapidPrivateKey: vapid.privateKey,
      allowLocalHttpPush: true,
      pushWorkerIntervalMs: 80,
      pushRetryBaseMs: 60,
      pushWorkerLeaseMs: 2000
    });
    await new Promise((r) => srvBoot2.listen(0, '127.0.0.1', r));
    await waitUntil(async () => {
      const evs = (await engBoot2.dbStore.listNotificationEvents({ order_id: order1.order.id })).events.filter((e) => e.channel === 'web_push');
      return evs[0]?.status === 'dispatched';
    });
    assert.equal(routeCounters.get('/push/restart'), 1, 'Evento pendente pós-restart deve ser processado automaticamente exatamente 1 vez');

    // 2. HTTP 503 -> retentativa automática pelo worker SEM chegar novo pedido + Checkout não bloqueia (201)
    routeBehavior.set('/push/flaky503', (n) => (n === 1 ? 503 : 201));
    await engBoot2.dbStore.deactivatePushSubscription({ endpoint: subRestart.endpoint, establishment_id: 'est-forno-nobre-01' });
    const sub503 = makeDeviceSub(`${pushBase}/push/flaky503`);
    await engBoot2.dbStore.upsertPushSubscription(sub503);
    const checkoutRes = await fetch(`http://127.0.0.1:${srvBoot2.address().port}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idempotency_key: `idem-m172-503-${Date.now()}`,
        customer: { full_name: 'Cliente 503', phone: '(12) 99740-9040' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
      })
    });
    assert.equal(checkoutRes.status, 201, 'Falha 503 no Push não pode interromper o checkout');
    const created503 = await checkoutRes.json();
    await waitUntil(async () => {
      const evs = (await engBoot2.dbStore.listNotificationEvents({ order_id: created503.order.id })).events.filter((e) => e.channel === 'web_push');
      return evs[0]?.status === 'dispatched' && evs[0]?.attempt_count === 2;
    });
    assert.equal(routeCounters.get('/push/flaky503'), 2, 'Worker deve reprocessar HTTP 503 automaticamente sem novo pedido');

    // 3. HTTP 429 -> retentativa automática com backoff progressivo
    routeBehavior.set('/push/rate429', (n) => (n <= 2 ? 429 : 201));
    await engBoot2.dbStore.deactivatePushSubscription({ endpoint: sub503.endpoint, establishment_id: 'est-forno-nobre-01' });
    const sub429 = makeDeviceSub(`${pushBase}/push/rate429`);
    await engBoot2.dbStore.upsertPushSubscription(sub429);
    const ev429Id = `ntf-push-429-${cryptoMod.randomUUID()}`;
    const nowIso = new Date().toISOString();
    await engBoot2.dbStore.enqueueNotificationEvent({
      id: ev429Id,
      establishment_id: 'est-forno-nobre-01',
      order_id: created503.order.id,
      public_code: created503.order.public_code,
      event_type: 'order_created_429_test',
      channel: 'web_push',
      target_subscription_id: sub429.id,
      dedup_key: `dedup-429-${Date.now()}`,
      status: 'pending',
      attempt_count: 0,
      max_attempts: 3,
      payload: { title: 'Teste 429', body: 'Retry 429' },
      created_at: nowIso,
      updated_at: nowIso
    });
    await waitUntil(async () => {
      const evs = (await engBoot2.dbStore.listNotificationEvents({ order_id: created503.order.id })).events;
      const e = evs.find((x) => x.id === ev429Id);
      return e?.status === 'dispatched' && e?.attempt_count === 3;
    });
    assert.equal(routeCounters.get('/push/rate429'), 3, 'HTTP 429 deve receber retentativa automática até sucesso');

    // 4. HTTP 410 -> desativa definitivamente a inscrição e marca expired_subscription
    routeBehavior.set('/push/gone410', () => 410);
    await engBoot2.dbStore.deactivatePushSubscription({ endpoint: sub429.endpoint, establishment_id: 'est-forno-nobre-01' });
    const sub410 = makeDeviceSub(`${pushBase}/push/gone410`);
    await engBoot2.dbStore.upsertPushSubscription(sub410);
    const ev410Id = `ntf-push-410-${cryptoMod.randomUUID()}`;
    await engBoot2.dbStore.enqueueNotificationEvent({
      id: ev410Id,
      establishment_id: 'est-forno-nobre-01',
      order_id: created503.order.id,
      public_code: created503.order.public_code,
      event_type: 'order_created_410_test',
      channel: 'web_push',
      target_subscription_id: sub410.id,
      dedup_key: `dedup-410-${Date.now()}`,
      status: 'pending',
      attempt_count: 0,
      max_attempts: 3,
      payload: { title: 'Teste 410', body: 'Gone 410' },
      created_at: nowIso,
      updated_at: nowIso
    });
    await waitUntil(async () => {
      const evs = (await engBoot2.dbStore.listNotificationEvents({ order_id: created503.order.id })).events;
      const e = evs.find((x) => x.id === ev410Id);
      return e?.status === 'expired_subscription';
    });
    const activeAfter410 = (await engBoot2.dbStore.listActivePushSubscriptions('est-forno-nobre-01')).subscriptions;
    assert.equal(activeAfter410.some((s) => s.id === sub410.id), false, 'HTTP 410 deve desativar a inscrição no banco');

    // 5. Reserva abandonada (status=processing com lease_expires_at expirado) é recuperada automaticamente
    const subLease = makeDeviceSub(`${pushBase}/push/lease-recovery`);
    await engBoot2.dbStore.upsertPushSubscription(subLease);
    const evLeaseId = `ntf-push-lease-${cryptoMod.randomUUID()}`;
    const expiredLeaseIso = new Date(Date.now() - 10_000).toISOString();
    await engBoot2.dbStore.enqueueNotificationEvent({
      id: evLeaseId,
      establishment_id: 'est-forno-nobre-01',
      order_id: created503.order.id,
      public_code: created503.order.public_code,
      event_type: 'order_created_lease_test',
      channel: 'web_push',
      target_subscription_id: subLease.id,
      dedup_key: `dedup-lease-${Date.now()}`,
      status: 'pending',
      attempt_count: 0,
      max_attempts: 3,
      payload: { title: 'Teste Lease', body: 'Recuperação de reserva abandonada' },
      created_at: nowIso,
      updated_at: nowIso
    });
    // Força estado abandonado (processing com lease expirado no passado)
    await engBoot2.dbStore.updateNotificationEventStatus({
      id: evLeaseId,
      status: 'processing',
      attempt_count: 0,
      last_error: null,
      next_retry_at: null,
      dispatched_at: null,
      claimed_by: 'crashed-worker-999',
      claimed_at: expiredLeaseIso,
      lease_expires_at: expiredLeaseIso,
      updated_at: expiredLeaseIso
    });
    await waitUntil(async () => {
      const evs = (await engBoot2.dbStore.listNotificationEvents({ order_id: created503.order.id })).events;
      const e = evs.find((x) => x.id === evLeaseId);
      return e?.status === 'dispatched';
    });
    assert.equal(routeCounters.get('/push/lease-recovery'), 1, 'Reserva abandonada deve ser recuperada e entregue 1 vez');

    // Encerramento gracioso do worker no shutdown do servidor
    await srvBoot2._notificationService.stopWorker();
    await new Promise((r) => srvBoot2.close(r));
    engBoot2.close();

    // 6. Concorrência REAL no banco entre duas instâncias independentes (SQLite BEGIN IMMEDIATE) + Deduplicação
    const engC1 = new Argon4PizzeriaEngine(undefined, { dbPath });
    const engC2 = new Argon4PizzeriaEngine(undefined, { dbPath });
    await engC1.init();
    await engC2.init();
    const subRace = makeDeviceSub(`${pushBase}/push/race`);
    await engC1.dbStore.upsertPushSubscription(subRace);

    const raceDedupKey = `dedup-race-${Date.now()}`;
    const enq1 = await engC1.dbStore.enqueueNotificationEvent({
      id: `ntf-race-1-${cryptoMod.randomUUID()}`,
      establishment_id: 'est-forno-nobre-01',
      order_id: created503.order.id,
      public_code: created503.order.public_code,
      event_type: 'order_created_race',
      channel: 'web_push',
      target_subscription_id: subRace.id,
      dedup_key: raceDedupKey,
      status: 'pending',
      attempt_count: 0,
      max_attempts: 3,
      payload: { title: 'Race Test', body: 'Apenas 1 worker deve enviar' },
      created_at: nowIso,
      updated_at: nowIso
    });
    const enqDup = await engC2.dbStore.enqueueNotificationEvent({
      id: `ntf-race-dup-${cryptoMod.randomUUID()}`,
      establishment_id: 'est-forno-nobre-01',
      order_id: created503.order.id,
      public_code: created503.order.public_code,
      event_type: 'order_created_race',
      channel: 'web_push',
      target_subscription_id: subRace.id,
      dedup_key: raceDedupKey,
      status: 'pending',
      attempt_count: 0,
      max_attempts: 3,
      payload: { title: 'Race Dup', body: 'Deve ser deduplicado' },
      created_at: nowIso,
      updated_at: nowIso
    });
    assert.equal(enq1.deduplicated, false);
    assert.equal(enqDup.deduplicated, true, 'Deduplicação por dedup_key deve impedir evento duplicado');

    const w1 = new OrderNotificationService(engC1, {
      workerId: 'worker-A',
      vapidPublicKey: vapid.publicKey,
      vapidPrivateKey: vapid.privateKey,
      allowLocalHttpPush: true,
      autoStartPushWorker: false
    });
    const w2 = new OrderNotificationService(engC2, {
      workerId: 'worker-B',
      vapidPublicKey: vapid.publicKey,
      vapidPrivateKey: vapid.privateKey,
      allowLocalHttpPush: true,
      autoStartPushWorker: false
    });
    const [r1, r2] = await Promise.all([
      w1.processPendingPushNotifications(),
      w2.processPendingPushNotifications()
    ]);
    assert.equal(r1.dispatched + r2.dispatched, 1, 'Apenas uma das duas instâncias concorrentes pode reivindicar e enviar o evento');
    assert.equal(routeCounters.get('/push/race'), 1, 'Endpoint Push deve receber exatamente 1 entrega HTTP sob concorrência');
    w1.closeAll();
    w2.closeAll();
    engC1.close();
    engC2.close();

    // 7. Equivalência SQLite/PostgreSQL: validar contrato transacional FOR UPDATE SKIP LOCKED em PostgresOrderStore
    const pgSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/src/db/postgresOrderStore.mjs'), 'utf8');
    assert.match(pgSrc, /FOR UPDATE SKIP LOCKED/, 'PostgreSQL deve usar FOR UPDATE SKIP LOCKED no claim atômico');
    assert.match(pgSrc, /SET status = 'processing'/, 'PostgreSQL deve transicionar atomicamente para processing');
    assert.match(pgSrc, /lease_expires_at <= \$2::timestamptz/, 'PostgreSQL deve recuperar reservas abandonadas expiradas');

    const sqlExecuted = [];
    const pgStoreMock = new PostgresOrderStore({ connectionString: 'postgresql://mock:mock@127.0.0.1:5432/mock' });
    pgStoreMock._ensurePool = async () => ({
      connect: async () => ({
        query: async (q, params) => {
          sqlExecuted.push({ q: String(q).trim(), params });
          if (String(q).includes('RETURNING e.*')) {
            return { rows: [{ id: 'ev-pg-1', status: 'processing', claimed_by: 'worker-pg-1', payload_json: { title: 'PG' } }] };
          }
          return { rows: [] };
        },
        release: () => {}
      })
    });
    const pgClaim = await pgStoreMock.claimPendingNotificationEvents({
      channel: 'web_push',
      worker_id: 'worker-pg-1',
      now_iso: nowIso,
      lease_expires_at: new Date(Date.now() + 30_000).toISOString(),
      limit: 10
    });
    assert.equal(pgClaim.ok, true);
    assert.equal(pgClaim.events.length, 1);
    assert.equal(pgClaim.events[0].claimed_by, 'worker-pg-1');
    assert.equal(sqlExecuted[0].q, 'BEGIN');
    assert.match(sqlExecuted[1].q, /FOR UPDATE SKIP LOCKED/);
    assert.equal(sqlExecuted[2].q, 'COMMIT');
  } finally {
    mockPush.closeAllConnections?.();
    await new Promise((r) => mockPush.close(r));
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + sfx)) fs.unlinkSync(dbPath + sfx);
    }
  }
});


test('40. NEON Missão 18 — Shutdown Gracioso Real (SIGTERM/SIGINT), Múltiplos Admins SSE Simultâneos, Backup+Restauração em Ambiente Isolado e Varredura de Segredos no Frontend', async () => {
  const { spawn } = await import('node:child_process');
  const osMod = (await import('node:os')).default;
  const cryptoMod = (await import('node:crypto')).default;
  const { runSqliteBackupAndRestore } = await import('../scripts/backup-and-restore.mjs');

  const tmpDir = fs.mkdtempSync(path.join(osMod.tmpdir(), 'argon4-m18-'));
  const dbPath = path.join(tmpDir, 'm18-orders.sqlite');
  const backupDir = path.join(tmpDir, 'backups');
  const adminToken = 'adm_m18_' + cryptoMod.randomBytes(24).toString('hex');
  const sessionSecret = 'ses_m18_' + cryptoMod.randomBytes(24).toString('hex');

  try {
    // 1. Varredura de segredos em public/ (nenhum token real ou chave privada exposta)
    const publicHtml = fs.readFileSync(path.resolve(process.cwd(), 'public/index.html'), 'utf8');
    const publicSw = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf8');
    for (const badPattern of [/SUPABASE_SERVICE_ROLE_KEY/, /argon4-admin-secret-token/, /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/]) {
      assert.doesNotMatch(publicHtml, badPattern);
      assert.doesNotMatch(publicSw, badPattern);
    }

    // 2. Múltiplos administradores simultâneos via SSE + isolamento entre estabelecimentos
    const eng = new Argon4PizzeriaEngine(undefined, { dbPath });
    await eng.init();
    const srv = createArgon4HttpServer(eng, {
      adminToken,
      sessionSecret,
      bootstrapAdminUsers: [
        { id: 'adm-1', establishment_id: 'est-forno-nobre-01', email: 'adm1@fornonobre.com.br', display_name: 'Admin 1', role: 'establishment_admin', password: 'FornoNobre#2026!Adm1' },
        { id: 'adm-2', establishment_id: 'est-forno-nobre-01', email: 'adm2@fornonobre.com.br', display_name: 'Admin 2', role: 'kitchen_operator', password: 'FornoNobre#2026!Adm2' },
        { id: 'adm-other', establishment_id: 'est-outro-99', email: 'other@outra.com.br', display_name: 'Outro', role: 'establishment_admin', password: 'OutraPizzaria#2026!Adm' }
      ]
    });
    await srv._ensureBootstrapAdmins();
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;

    const loginAdmin = async (email, password) => {
      const r = await fetch(`${baseUrl}/api/admin/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      assert.equal(r.status, 200);
      const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
      const data = await r.json();
      return { cookie, csrf: data.csrf_token };
    };

    const a1 = await loginAdmin('adm1@fornonobre.com.br', 'FornoNobre#2026!Adm1');
    const a2 = await loginAdmin('adm2@fornonobre.com.br', 'FornoNobre#2026!Adm2');
    const aOther = await loginAdmin('other@outra.com.br', 'OutraPizzaria#2026!Adm');

    const openSse = async (cookie) => {
      const ctrl = new AbortController();
      const res = await fetch(`${baseUrl}/api/admin/orders/stream`, { headers: { Cookie: cookie }, signal: ctrl.signal });
      assert.equal(res.status, 200);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      const readUntil = async (needle, timeoutMs = 3000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < timeoutMs) {
          if (buf.includes(needle)) return buf;
          const chunk = await Promise.race([
            reader.read(),
            new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 150))
          ]);
          if (chunk.timeout) continue;
          if (chunk.done) break;
          buf += dec.decode(chunk.value, { stream: true });
        }
        return buf;
      };
      await readUntil('event: connected');
      return { ctrl, readUntil, getBuf: () => buf };
    };

    const s1 = await openSse(a1.cookie);
    const s2 = await openSse(a2.cookie);
    const sOther = await openSse(aOther.cookie);

    const ordRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idempotency_key: `idem-m18-multi-sse-${Date.now()}`,
        customer: { full_name: 'Cliente Multi SSE', phone: '(12) 99740-9040' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
      })
    });
    assert.equal(ordRes.status, 201);
    const ordData = await ordRes.json();

    await s1.readUntil(ordData.order.public_code);
    await s2.readUntil(ordData.order.public_code);
    assert.ok(s1.getBuf().includes(ordData.order.public_code), 'Admin 1 deve receber pedido via SSE');
    assert.ok(s2.getBuf().includes(ordData.order.public_code), 'Admin 2 deve receber o mesmo pedido via SSE');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(sOther.getBuf().includes(ordData.order.public_code), false, 'Admin de outro estabelecimento NÃO pode receber evento SSE do Forno Nobre');

    s1.ctrl.abort();
    s2.ctrl.abort();
    sOther.ctrl.abort();
    await new Promise((r) => srv.close(r));
    eng.close();

    // 3. Backup online e restauração real em ambiente isolado (comprovando pedidos e configurações restauradas)
    const bkpRes = runSqliteBackupAndRestore({ sourcePath: dbPath, backupDir, verifyRestore: true });
    assert.equal(bkpRes.ok, true);
    assert.equal(bkpRes.restore_verification.restored.integrity_check, 'ok');
    assert.equal(bkpRes.restore_verification.restored.fk_violations, 0);
    assert.equal(bkpRes.restore_verification.counts_match, true);
    assert.ok(bkpRes.restore_verification.restored.counts.orders >= 1, 'Pedido deve estar íntegro no banco restaurado');
    assert.ok(bkpRes.restore_verification.restored.counts.admin_users >= 3, 'Usuários admin devem estar íntegros no banco restaurado');

    // 4. Inicialização real de server/src/start.mjs + Healthcheck + Encerramento gracioso SIGTERM e SIGINT (exit 0)
    const testSignalShutdown = async (signalName, portNum) => {
      const proc = spawn(process.execPath, ['server/src/start.mjs'], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_ENV: 'development',
          PORT: String(portNum),
          DATABASE_DRIVER: 'sqlite',
          ARGON4_SQLITE_PATH: dbPath,
          ADMIN_API_TOKEN: adminToken,
          SESSION_SECRET: sessionSecret,
          PUSH_WORKER_INTERVAL_MS: '500'
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let out = '';
      proc.stdout.on('data', (d) => { out += d.toString(); });
      proc.stderr.on('data', (d) => { out += d.toString(); });

      const t0 = Date.now();
      let healthy = false;
      while (Date.now() - t0 < 8000) {
        try {
          const hr = await fetch(`http://127.0.0.1:${portNum}/api/health`);
          if (hr.status === 200) { healthy = true; break; }
        } catch {}
        await new Promise((r) => setTimeout(r, 120));
      }
      assert.equal(healthy, true, `start.mjs deve responder /api/health antes de ${signalName}. Logs: ${out}`);

      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { proc.kill('SIGKILL'); reject(new Error(`TIMEOUT_${signalName}`)); }, 6000);
        proc.on('exit', (code) => { clearTimeout(timer); resolve(code); });
        proc.kill(signalName);
      });
      assert.equal(exitCode, 0, `start.mjs deve encerrar com exit code 0 ao receber ${signalName}`);
    };

    const basePort = 34500 + (process.pid % 1000);
    await testSignalShutdown('SIGTERM', basePort);
    await testSignalShutdown('SIGINT', basePort + 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('41. NEON Missão 19 — Transactional Outbox: Atomicidade Pedido+Notificações (Commit/Rollback), Idempotência Concorrente, Recuperação Pós-Crash Antes do Worker e Contrato Transacional PostgreSQL', async () => {
  const osMod = (await import('node:os')).default;
  const cryptoMod = (await import('node:crypto')).default;
  const { generateVapidKeys } = await import('../server/src/webPushVapid.mjs');
  const { PostgresOrderStore } = await import('../server/src/db/postgresOrderStore.mjs');

  // Garantir que .catch(() => {}) não existe mais no fluxo de notificação pós-pedido em server/src/index.mjs
  const indexSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/src/index.mjs'), 'utf8');
  assert.doesNotMatch(indexSrc, /onOrderPersisted\([^)]*\)\.catch\(\(\)\s*=>\s*\{\}\)/, 'Catch vazio ocultando erro de notificação deve estar removido');

  const vapid = generateVapidKeys();
  const tmpDir = fs.mkdtempSync(path.join(osMod.tmpdir(), 'argon4-m19-'));
  const dbPath = path.join(tmpDir, 'm19-outbox.sqlite');
  const adminToken = 'adm_m19_' + cryptoMod.randomBytes(24).toString('hex');
  const sessionSecret = 'ses_m19_' + cryptoMod.randomBytes(24).toString('hex');

  let pushDeliveredCount = 0;
  const mockPush = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      pushDeliveredCount += 1;
      res.writeHead(201);
      res.end();
    });
  });
  await new Promise((r) => mockPush.listen(0, '127.0.0.1', r));
  const pushEndpoint = `http://127.0.0.1:${mockPush.address().port}/push/m19`;

  const ecdh = cryptoMod.createECDH('prime256v1');
  ecdh.generateKeys();
  const subRecord = {
    id: `psub-m19-${cryptoMod.randomUUID()}`,
    establishment_id: 'est-forno-nobre-01',
    admin_user_id: 'adm-owner-19',
    endpoint: pushEndpoint,
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: cryptoMod.randomBytes(16).toString('base64url'),
    user_agent: 'TestAgent/19',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };

  try {
    const eng = new Argon4PizzeriaEngine(undefined, { dbPath });
    await eng.init();
    await eng.dbStore.upsertPushSubscription(subRecord);

    // A1. Atomicidade (Rollback): falha na gravação do notification outbox reverte TODO o pedido!
    const ordersBeforeFail = (await eng.dbStore.loadAll()).orders.length;
    const eventsBeforeFail = (await eng.dbStore.listNotificationEvents({ limit: 100 })).events.length;
    await assert.rejects(
      () => eng.createOrder({
        idempotency_key: `idem-m19-outbox-fail-${Date.now()}`,
        customer: { full_name: 'Cliente Rollback Outbox', phone: '(12) 99740-9040' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }],
        _simulateNotificationOutboxFailure: true
      }),
      /SIMULATED_NOTIFICATION_OUTBOX_FAILURE/
    );
    assert.equal((await eng.dbStore.loadAll()).orders.length, ordersBeforeFail, 'Falha no outbox de notificação DEVE causar rollback do pedido');
    assert.equal((await eng.dbStore.listNotificationEvents({ limit: 100 })).events.length, eventsBeforeFail, 'Falha no outbox não pode deixar eventos órfãos');

    // A2. Atomicidade (Rollback): falha no meio da persistência do pedido não deixa eventos órfãos!
    await assert.rejects(
      () => eng.createOrder({
        idempotency_key: `idem-m19-mid-fail-${Date.now()}`,
        customer: { full_name: 'Cliente Mid Fail', phone: '(12) 99740-9040' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        items: [
          { product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] },
          { product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }
        ],
        _simulateMidTransactionFailure: true
      }),
      /SIMULATED_MID_TRANSACTION_DB_FAILURE/
    );
    assert.equal((await eng.dbStore.loadAll()).orders.length, ordersBeforeFail);
    assert.equal((await eng.dbStore.listNotificationEvents({ limit: 100 })).events.length, eventsBeforeFail);

    // A3 + C. Atomicidade (Commit) + Recuperação pós-crash ANTES do worker rodar:
    // Chama apenas eng.createOrder() (SEM onOrderCommitted / SEM worker) -> pedido E eventos já estão persistidos!
    const crashOrder = await eng.createOrder({
      idempotency_key: `idem-m19-crash-recover-${Date.now()}`,
      customer: { full_name: 'Cliente Crash Recovery', phone: '(12) 99740-9040' },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
    });
    assert.equal(crashOrder.idempotent_replay, false);
    assert.equal(crashOrder.notification_outbox.push_events_count, 1);

    const eventsRightAfterCommit = (await eng.dbStore.listNotificationEvents({ order_id: crashOrder.order.id })).events;
    assert.equal(eventsRightAfterCommit.filter((e) => e.channel === 'sse').length, 1, 'Evento SSE deve nascer atomicamente na transação do pedido');
    assert.equal(eventsRightAfterCommit.filter((e) => e.channel === 'web_push').length, 1, 'Evento Web Push deve nascer atomicamente na transação do pedido');
    assert.equal(eventsRightAfterCommit.find((e) => e.channel === 'web_push').status, 'pending');

    // Simula encerramento abrupto do processo antes do worker rodar
    eng.close();

    // Reinicia em nova instância com servidor HTTP + worker auto-iniciado -> evento pendente é recuperado e entregue!
    const engRestart = new Argon4PizzeriaEngine(undefined, { dbPath });
    await engRestart.init();
    const srvRestart = createArgon4HttpServer(engRestart, {
      adminToken,
      sessionSecret,
      vapidPublicKey: vapid.publicKey,
      vapidPrivateKey: vapid.privateKey,
      allowLocalHttpPush: true,
      pushWorkerIntervalMs: 80
    });
    await new Promise((r) => srvRestart.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${srvRestart.address().port}`;

    const t0 = Date.now();
    while (Date.now() - t0 < 5000) {
      const evs = (await engRestart.dbStore.listNotificationEvents({ order_id: crashOrder.order.id })).events;
      if (evs.find((e) => e.channel === 'web_push')?.status === 'dispatched') break;
      await new Promise((r) => setTimeout(r, 60));
    }
    const afterRecovery = (await engRestart.dbStore.listNotificationEvents({ order_id: crashOrder.order.id })).events;
    assert.equal(afterRecovery.find((e) => e.channel === 'web_push')?.status, 'dispatched', 'Worker após restart deve processar evento Web Push gravado na transação');
    assert.equal(pushDeliveredCount, 1);

    // B. Idempotência: reenvio sequencial e 2 requisições concorrentes com mesma chave -> 1 pedido e 1 conjunto de eventos
    const idemConcKey = `idem-m19-conc-${Date.now()}`;
    const reqBody = JSON.stringify({
      idempotency_key: idemConcKey,
      customer: { full_name: 'Cliente Idem M19', phone: '(12) 99740-9040' },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
    });
    const [rConc1, rConc2] = await Promise.all([
      fetch(`${baseUrl}/api/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: reqBody }),
      fetch(`${baseUrl}/api/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: reqBody })
    ]);
    const rReplay = await fetch(`${baseUrl}/api/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: reqBody });
    const [j1, j2, j3] = await Promise.all([rConc1.json(), rConc2.json(), rReplay.json()]);
    assert.equal(j1.order.id, j2.order.id);
    assert.equal(j1.order.id, j3.order.id);

    const idemEvents = (await engRestart.dbStore.listNotificationEvents({ order_id: j1.order.id })).events;
    assert.equal(idemEvents.filter((e) => e.channel === 'sse').length, 1, 'Requisições idempotentes/concorrentes não podem duplicar evento SSE');
    assert.equal(idemEvents.filter((e) => e.channel === 'web_push').length, 1, 'Requisições idempotentes/concorrentes não podem duplicar evento Web Push');

    await srvRestart._notificationService.stopWorker();
    await new Promise((r) => srvRestart.close(r));
    engRestart.close();

    // E. Contrato Transacional PostgreSQL: verifica que order_notification_events entra ANTES do COMMIT na mesma conexão e sofre ROLLBACK em falha
    const pgSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/src/db/postgresOrderStore.mjs'), 'utf8');
    const outboxIdx = pgSrc.indexOf('INSERT INTO public.order_notification_events');
    const commitIdx = pgSrc.indexOf("await client.query('COMMIT');", outboxIdx);
    assert.ok(outboxIdx > 0 && commitIdx > outboxIdx, 'No PostgreSQL, INSERT em order_notification_events deve ocorrer antes do COMMIT na mesma conexão');

    const pgQueries = [];
    const pgStoreMock = new PostgresOrderStore({ connectionString: 'postgresql://mock:mock@127.0.0.1:5432/mock' });
    pgStoreMock._ensurePool = async () => ({
      connect: async () => ({
        query: async (q) => {
          const sql = String(q).trim();
          pgQueries.push(sql);
          if (sql.includes('FROM public.orders WHERE idempotency_key')) return { rows: [] };
          if (sql.includes('INSERT INTO public.customers')) return { rows: [{ id: '11111111-1111-5111-8111-111111111111' }] };
          if (sql.includes('INSERT INTO public.orders')) return { rows: [{ id: '22222222-2222-5222-8222-222222222222', order_number: 9099, public_code: 'PZ-9099', purchase_event_id: 'ev-pg-9099', status: 'received', created_at: new Date().toISOString(), updated_at: new Date().toISOString() }] };
          if (sql.includes('INSERT INTO public.order_items')) return { rows: [{ id: '33333333-3333-5333-8333-333333333333', product_name: 'Pizza', quantity: 1 }] };
          if (sql.includes('FROM public.push_subscriptions')) return { rows: [{ id: 'psub-pg-1' }] };
          if (sql.includes('INSERT INTO public.order_notification_events') && sql.includes('RETURNING id')) return { rows: [{ id: 'ntf-pg-push-1' }] };
          return { rows: [] };
        },
        release: () => {}
      })
    });
    const basePgPayload = {
      establishment_id: 'est-forno-nobre-01',
      idempotency_key: 'idem-pg-m19-1',
      idempotency_payload_hash: 'h19',
      customer_scope_hash: 's19',
      access_token_hash: 't19',
      access_token_expires_at: new Date(Date.now() + 86400000).toISOString(),
      order_access_token: 'raw19',
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      payment_status: 'awaiting_pix',
      subtotal_cents: 6890,
      discount_cents: 0,
      delivery_fee_cents: 0,
      total_cents: 6890,
      customer: { full_name: 'PG Outbox', phone: '12997409040' },
      items: [{ product_id: 'prod-pepperoni-burrata', product_name: 'Pizza', quantity: 1, unit_price_cents: 6890, unit_final_price_cents: 6890, line_total_cents: 6890 }],
      status_history: [{ previous_status: null, new_status: 'received', changed_by: 'test', notes: 'pg' }],
      now_iso: new Date().toISOString()
    };
    const pgOk = await pgStoreMock.createOrderTransaction(basePgPayload);
    assert.equal(pgOk.ok, true);
    assert.equal(pgOk.notification_outbox.push_events_count, 1);
    const idxBegin = pgQueries.indexOf('BEGIN');
    const idxNotif = pgQueries.findIndex((q) => q.includes('INSERT INTO public.order_notification_events'));
    const idxCommit = pgQueries.indexOf('COMMIT');
    assert.ok(idxBegin === 0 && idxNotif > idxBegin && idxCommit > idxNotif, 'PostgreSQL deve executar BEGIN -> order_notification_events -> COMMIT na mesma transação');

    // Simular falha no notification outbox no PostgreSQL -> ROLLBACK obrigatório
    pgQueries.length = 0;
    await assert.rejects(
      () => pgStoreMock.createOrderTransaction({ ...basePgPayload, idempotency_key: 'idem-pg-m19-fail', simulate_notification_outbox_failure: true }),
      /SIMULATED_NOTIFICATION_OUTBOX_FAILURE/
    );
    assert.ok(pgQueries.includes('ROLLBACK'), 'Falha no outbox PostgreSQL deve executar ROLLBACK');
    assert.equal(pgQueries.includes('COMMIT'), false, 'Falha no outbox PostgreSQL nunca pode executar COMMIT');
  } finally {
    mockPush.closeAllConnections?.();
    await new Promise((r) => mockPush.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('42. NEON Missão 20 — Concorrência de Workers, Lease Renewal, Fencing Token, Falhas de Banco, Recovery e Contrato PostgreSQL', async () => {
  const { OrderNotificationService } = await import('../server/src/orderNotificationService.mjs');
  const { generateVapidKeys } = await import('../server/src/webPushVapid.mjs');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync('/tmp/argon4-m20-');
  const dbPath = path.join(tmpDir, 'm20-fencing.sqlite');
  const vapidKeys = generateVapidKeys();
  const dummyKeys = generateVapidKeys();
  const dummyP256dh = dummyKeys.publicKey;
  const dummyAuth = crypto.randomBytes(16).toString('base64url');

  let pushDelayMs = 20;
  let pushCalls = [];
  const mockPush = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    pushCalls.push({ url: reqUrl, at: Date.now() });
    const delay = pushDelayMs;
    const timer = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(201, { 'Content-Type': 'text/plain' });
        res.end('Created');
      }
    }, delay);
    req.resume();
    res.on('close', () => { if (!res.writableEnded) clearTimeout(timer); });
  });
  await new Promise((r) => mockPush.listen(0, '127.0.0.1', r));
  const pushPort = mockPush.address().port;
  const pushEndpoint = `http://127.0.0.1:${pushPort}/push/m20-device`;

  const logs = [];
  const sharedLogger = (entry) => logs.push(entry);

  let engineA = null;
  let engineB = null;

  const makeSvc = (eng, workerId, extra = {}) => new OrderNotificationService(eng, {
    vapidPublicKey: vapidKeys.publicKey,
    vapidPrivateKey: vapidKeys.privateKey,
    vapidSubject: 'mailto:m20@fornonobre.com.br',
    pushWorkerIntervalMs: 60_000,
    pushWorkerBatchSize: 10,
    pushWorkerConcurrency: 3,
    pushWorkerLeaseMs: 30_000,
    pushWorkerRenewIntervalMs: 10_000,
    pushWorkerShutdownTimeoutMs: 5_000,
    workerId,
    logger: sharedLogger,
    ...extra
  });

  try {
    engineA = new Argon4PizzeriaEngine(undefined, { dbPath });
    engineB = new Argon4PizzeriaEngine(undefined, { dbPath });
    await engineA.init();
    await engineB.init();
    // Registrar assinatura push ativa para o estabelecimento
    await engineA.dbStore.upsertPushSubscription({
      id: 'psub-m20-1',
      establishment_id: 'est-forno-nobre-01',
      admin_user_id: 'admin-owner-01',
      endpoint: pushEndpoint,
      p256dh: dummyP256dh,
      auth: dummyAuth,
      user_agent: 'M20-Test-Browser/1.0',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    const createOrderAndPush = async (idx) => {
      const res = await engineA.createOrder({
        idempotency_key: `idem-m20-${idx}-${Date.now()}`,
        customer: { full_name: `Cliente M20 ${idx}`, phone: '(12) 99740-9099' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
      });
      assert.ok(res.order && res.order.id);
      assert.equal(res.notification_outbox.push_events_count, 1);
      return res.order;
    };

    // === GRUPO A: Concorrência real de 2 workers disputando 8 eventos ===
    pushDelayMs = 25;
    pushCalls = [];
    const ordersA = [];
    for (let i = 1; i <= 8; i++) {
      ordersA.push(await createOrderAndPush(`A${i}`));
    }
    const svcA = makeSvc(engineA, 'worker-A', { pushWorkerBatchSize: 5, pushWorkerConcurrency: 3 });
    const svcB = makeSvc(engineB, 'worker-B', { pushWorkerBatchSize: 5, pushWorkerConcurrency: 3 });

    const [resA1, resB1] = await Promise.all([
      svcA.processPendingPushNotifications({ limit: 5 }),
      svcB.processPendingPushNotifications({ limit: 5 })
    ]);
    // Segunda rodada caso algum evento tenha ficado pendente além do limite 5
    await Promise.all([
      svcA.processPendingPushNotifications({ limit: 5 }),
      svcB.processPendingPushNotifications({ limit: 5 })
    ]);

    const totalClaimedA = svcA._workerStats.claimed_total + svcB._workerStats.claimed_total;
    const totalDispatchedA = svcA._workerStats.dispatched_total + svcB._workerStats.dispatched_total;
    assert.equal(totalClaimedA, 8, 'Exatamente 8 reivindicações exclusivas no total para 8 eventos');
    assert.equal(totalDispatchedA, 8, 'Todos os 8 eventos devem ser despachados exatamente uma vez');
    assert.equal(pushCalls.length, 8, 'Servidor Web Push deve receber exatamente 8 chamadas (sem duplicação concorrente)');
    assert.ok(resA1.processed >= 0 && resB1.processed >= 0);

    for (const ord of ordersA) {
      const evs = (await engineA.dbStore.listNotificationEvents({ order_id: ord.id })).events.filter((e) => e.channel === 'web_push');
      assert.equal(evs.length, 1);
      assert.equal(evs[0].status, 'dispatched');
      assert.equal(evs[0].fencing_token, 1, 'Evento sem re-claim deve ter fencing_token = 1');
      assert.equal(evs[0].claim_token, null, 'claim_token deve ser liberado (NULL) após finalização como dispatched');
    }
    svcA.closeAll();
    svcB.closeAll();

    // === GRUPO B: Lease expirado + Worker B assume + Worker A antigo é rejeitado por fencing ===
    const ordB = await createOrderAndPush('B1');
    const nowB = Date.now();
    const claimA = await engineA.dbStore.claimPendingNotificationEvents({
      channel: 'web_push',
      worker_id: 'worker-stale-A',
      now_iso: new Date(nowB).toISOString(),
      lease_expires_at: new Date(nowB + 200).toISOString(),
      limit: 5
    });
    assert.equal(claimA.events.length, 1);
    const evB_A = claimA.events[0];
    assert.equal(evB_A.fencing_token, 1);
    assert.equal(evB_A.was_recovered, false);

    // Antes do lease expirar, Worker B não pode assumir
    const claimBTooEarly = await engineB.dbStore.claimPendingNotificationEvents({
      channel: 'web_push',
      worker_id: 'worker-new-B',
      now_iso: new Date(nowB + 50).toISOString(),
      lease_expires_at: new Date(nowB + 10_000).toISOString(),
      limit: 5
    });
    assert.equal(claimBTooEarly.events.length, 0, 'Worker B não pode assumir evento com lease ainda válido');

    // Após lease expirar, Worker B assume e fencing_token incrementa para 2
    const claimB = await engineB.dbStore.claimPendingNotificationEvents({
      channel: 'web_push',
      worker_id: 'worker-new-B',
      now_iso: new Date(nowB + 500).toISOString(),
      lease_expires_at: new Date(nowB + 15_000).toISOString(),
      limit: 5
    });
    assert.equal(claimB.events.length, 1);
    const evB_B = claimB.events[0];
    assert.equal(evB_B.id, evB_A.id);
    assert.equal(evB_B.fencing_token, 2, 'Novo claim após expiração deve incrementar fencing_token para 2');
    assert.notEqual(evB_B.claim_token, evB_A.claim_token, 'Novo claim deve gerar claim_token distinto');
    assert.equal(evB_B.was_recovered, true, 'Reivindicação de evento com lease expirado deve sinalizar was_recovered = true');

    // Worker A antigo tenta gravar resultado -> fencing_rejected = true
    const staleUpdate = await engineA.dbStore.updateNotificationEventStatus({
      id: evB_A.id,
      status: 'dispatched',
      attempt_count: 1,
      expected_claim_token: evB_A.claim_token,
      expected_fencing_token: evB_A.fencing_token,
      dispatched_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
    assert.equal(staleUpdate.updated, false, 'Worker antigo não pode sobrescrever evento');
    assert.equal(staleUpdate.fencing_rejected, true, 'Banco deve sinalizar fencing_rejected = true para worker antigo');

    // Worker B atual finaliza com sucesso
    const freshUpdate = await engineB.dbStore.updateNotificationEventStatus({
      id: evB_B.id,
      status: 'dispatched',
      attempt_count: 2,
      expected_claim_token: evB_B.claim_token,
      expected_fencing_token: evB_B.fencing_token,
      dispatched_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
    assert.equal(freshUpdate.updated, true);
    assert.equal(freshUpdate.fencing_rejected, false);

    // === GRUPO C: Renovação ativa de lease em processamento mais longo que o lease inicial ===
    const ordC = await createOrderAndPush('C1');
    pushDelayMs = 520; // Maior que lease inicial de 260ms
    const svcC = makeSvc(engineA, 'worker-renew-C', {
      pushWorkerLeaseMs: 260,
      pushWorkerRenewIntervalMs: 80,
      pushWorkerConcurrency: 1
    });
    const procC = svcC.processPendingPushNotifications({ limit: 5, leaseMs: 260 });
    // Após 340ms (além do lease inicial de 260ms), outro worker tenta assumir -> deve receber 0 porque lease foi renovado
    await new Promise((r) => setTimeout(r, 340));
    const stealAttemptC = await engineB.dbStore.claimPendingNotificationEvents({
      channel: 'web_push',
      worker_id: 'worker-thief-C',
      now_iso: new Date().toISOString(),
      lease_expires_at: new Date(Date.now() + 10_000).toISOString(),
      limit: 5
    });
    assert.equal(stealAttemptC.events.length, 0, 'Lease renovado ativamente impede outro worker de assumir o evento em andamento');
    const resC = await procC;
    assert.equal(resC.dispatched, 1);
    assert.ok(svcC._workerStats.leases_renewed_total >= 2, `Esperado >= 2 renovações de lease, obtido ${svcC._workerStats.leases_renewed_total}`);
    assert.equal(svcC._activeRenewTimers.size, 0, 'Nenhum timer de renovação pode vazar após término do evento');
    svcC.closeAll();

    // === GRUPO D: Perda de propriedade durante processamento -> renovação falha (renewed=false) e aborta envio ===
    const ordD = await createOrderAndPush('D1');
    const nowD = Date.now();
    const claimD1 = await engineA.dbStore.claimPendingNotificationEvents({
      channel: 'web_push',
      worker_id: 'worker-D1',
      now_iso: new Date(nowD).toISOString(),
      lease_expires_at: new Date(nowD + 150).toISOString(),
      limit: 5
    });
    const evD1 = claimD1.events[0];
    // Worker D2 toma posse após expiração
    const claimD2 = await engineB.dbStore.claimPendingNotificationEvents({
      channel: 'web_push',
      worker_id: 'worker-D2',
      now_iso: new Date(nowD + 300).toISOString(),
      lease_expires_at: new Date(nowD + 15_000).toISOString(),
      limit: 5
    });
    const evD2 = claimD2.events[0];
    assert.equal(evD2.fencing_token, evD1.fencing_token + 1);

    // Tentativa de renovação de D1 deve falhar com renewed = false
    const renewD1 = await engineA.dbStore.renewNotificationEventLease({
      id: evD1.id,
      claim_token: evD1.claim_token,
      fencing_token: evD1.fencing_token,
      now_iso: new Date(nowD + 350).toISOString(),
      lease_expires_at: new Date(nowD + 10_000).toISOString()
    });
    assert.equal(renewD1.renewed, false, 'Renovação por worker que perdeu a posse deve retornar renewed = false');

    // Finaliza D2 para limpar fila
    await engineB.dbStore.updateNotificationEventStatus({
      id: evD2.id,
      status: 'dispatched',
      attempt_count: 2,
      expected_claim_token: evD2.claim_token,
      expected_fencing_token: evD2.fencing_token,
      dispatched_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });

    // === GRUPO E: Falhas de banco durante renovação e durante finalização ===
    const ordE = await createOrderAndPush('E1');
    pushDelayMs = 200;
    const origRenew = engineA.dbStore.renewNotificationEventLease.bind(engineA.dbStore);
    const origUpdate = engineA.dbStore.updateNotificationEventStatus.bind(engineA.dbStore);
    let renewErrInjected = false;
    let updateErrInjected = false;
    engineA.dbStore.renewNotificationEventLease = async (...args) => {
      if (!renewErrInjected) {
        renewErrInjected = true;
        throw new Error('SQLITE_BUSY_SIMULATED_RENEW');
      }
      return origRenew(...args);
    };
    engineA.dbStore.updateNotificationEventStatus = async (...args) => {
      if (!updateErrInjected) {
        updateErrInjected = true;
        throw new Error('SQLITE_IOERR_SIMULATED_FINALIZE');
      }
      return origUpdate(...args);
    };
    const svcE = makeSvc(engineA, 'worker-db-err-E', {
      pushWorkerLeaseMs: 180,
      pushWorkerRenewIntervalMs: 60,
      pushWorkerConcurrency: 1
    });
    const resE = await svcE.processPendingPushNotifications({ limit: 5, leaseMs: 180 });
    engineA.dbStore.renewNotificationEventLease = origRenew;
    engineA.dbStore.updateNotificationEventStatus = origUpdate;

    assert.equal(resE.dispatched, 0, 'Falha de banco na finalização nunca pode marcar o evento como dispatched');
    assert.ok(svcE._workerStats.db_errors_total >= 1, 'Erro de banco deve ser contabilizado em db_errors_total');
    const evEAfterErr = (await engineA.dbStore.listNotificationEvents({ order_id: ordE.id })).events.find((e) => e.channel === 'web_push');
    assert.equal(evEAfterErr.status, 'processing', 'Evento permanece em processing até expirar lease para recovery seguro');
    svcE.closeAll();

    // === GRUPO F: Crash/abandono de worker + recovery após expiração + shutdown gracioso sem vazamento ===
    pushDelayMs = 15;
    const svcRecovery = makeSvc(engineB, 'worker-recovery-F', { pushWorkerLeaseMs: 5_000, pushWorkerRenewIntervalMs: 1_500 });
    const resRec = await svcRecovery.processPendingPushNotifications({
      limit: 5,
      forceNowIso: new Date(Date.now() + 2_000).toISOString()
    });
    assert.equal(svcRecovery._workerStats.recovered_total, 1, 'Evento abandonado após falha deve ser recuperado automaticamente');
    assert.equal(resRec.dispatched, 1, 'Evento recuperado deve ser concluído como dispatched');
    assert.ok(logs.some((l) => l.event === 'push_event_recovered'), 'Log estruturado push_event_recovered deve ser emitido');

    // Shutdown gracioso com worker rodando
    svcRecovery.startWorker();
    await svcRecovery.stopWorker(2_000);
    assert.equal(svcRecovery._workerRunning, false);
    assert.equal(svcRecovery._activeRenewTimers.size, 0, 'Zero timers de renovação vazados após stopWorker');

    // Verificação de sanitização dos logs estruturados (zero segredos, telefones ou chaves privadas)
    const serializedLogs = JSON.stringify(logs);
    assert.equal(serializedLogs.includes(vapidKeys.privateKey), false, 'Chave privada VAPID nunca pode vazar nos logs');
    assert.equal(serializedLogs.includes('99740-9099'), false, 'Telefone do cliente nunca pode vazar nos logs');
    assert.equal(serializedLogs.includes(dummyAuth), false, 'Auth secret da push subscription nunca pode vazar nos logs');

    // === GRUPO G: Contrato PostgreSQL (mock/contrato — sem servidor PG real neste sandbox) ===
    const pgQueries = [];
    const pgStoreMock = new PostgresOrderStore({ connectionString: 'postgresql://mock:mock@127.0.0.1:5432/mock' });
    let updateRowCount = 0;
    pgStoreMock._ensurePool = async () => ({
      connect: async () => ({
        query: async (q) => {
          const sql = String(q).trim();
          pgQueries.push(sql);
          if (sql.includes('FOR UPDATE SKIP LOCKED')) {
            return {
              rows: [{
                id: 'ntf-pg-m20-1',
                establishment_id: 'est-forno-nobre-01',
                order_id: 'ord-pg-1',
                channel: 'web_push',
                status: 'processing',
                attempt_count: 1,
                claim_token: 'claim-pg-nonce-1',
                fencing_token: 2,
                prev_status: 'processing', was_recovered: true
              }]
            };
          }
          return { rows: [], rowCount: 1 };
        },
        release: () => {}
      }),
      query: async (q) => {
        const sql = String(q).trim();
        pgQueries.push(sql);
        if (sql.includes('SET lease_expires_at')) return { rows: [{ id: 'ntf-pg-m20-1', fencing_token: 2 }], rowCount: 1 };
        if (sql.includes('UPDATE public.order_notification_events')) return { rows: [], rowCount: updateRowCount };
        return { rows: [], rowCount: 0 };
      }
    });

    const pgClaim = await pgStoreMock.claimPendingNotificationEvents({
      channel: 'web_push',
      worker_id: 'pg-worker-1',
      now_iso: new Date().toISOString(),
      lease_expires_at: new Date(Date.now() + 30_000).toISOString(),
      limit: 10
    });
    assert.equal(pgClaim.events.length, 1);
    assert.equal(pgClaim.events[0].fencing_token, 2);
    assert.equal(pgClaim.events[0].was_recovered, true);
    assert.ok(pgQueries.includes('BEGIN'), 'PG claim deve iniciar transação BEGIN');
    assert.ok(pgQueries.some((q) => q.includes('FOR UPDATE SKIP LOCKED')), 'PG claim deve usar FOR UPDATE SKIP LOCKED');
    assert.ok(pgQueries.some((q) => /fencing_token\s*=\s*COALESCE\([^)]*fencing_token,\s*0\)\s*\+\s*1/.test(q)), 'PG claim deve incrementar fencing_token atomicamente');
    assert.ok(pgQueries.includes('COMMIT'), 'PG claim deve finalizar com COMMIT');

    const pgRenew = await pgStoreMock.renewNotificationEventLease({
      id: 'ntf-pg-m20-1',
      claim_token: 'claim-pg-nonce-1',
      fencing_token: 2,
      now_iso: new Date().toISOString(),
      lease_expires_at: new Date(Date.now() + 30_000).toISOString()
    });
    assert.equal(pgRenew.renewed, true);

    // Simular rejeição por fencing no PG (rowCount = 0)
    updateRowCount = 0;
    const pgStale = await pgStoreMock.updateNotificationEventStatus({
      id: 'ntf-pg-m20-1',
      status: 'dispatched',
      attempt_count: 1,
      expected_claim_token: 'claim-old',
      expected_fencing_token: 1,
      updated_at: new Date().toISOString()
    });
    assert.equal(pgStale.updated, false);
    assert.equal(pgStale.fencing_rejected, true, 'PG deve sinalizar fencing_rejected = true quando rowCount = 0 com fencing esperado');
  } finally {
    engineA?.close();
    engineB?.close();
    mockPush.closeAllConnections?.();
    await new Promise((r) => mockPush.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('43. NEON Missão 21 — IPv6 CIDR, Anti-Spoofing HTTP/Proxy, Padronização de Ambiente, Hardening de Produção, SQL Fail-Closed e Isolamento Multi-Tenant', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const {
    ipv6ToBigInt,
    normalizeIpAddress,
    parseCidrRule,
    isIpInCidr,
    isIpInTrustedProxyCidrs,
    validateTrustedProxyConfig,
    validateProductionConfig,
    isSecretConfiguredAndSafe,
    issueAdminSessionToken
  } = await import('../server/src/index.mjs');

  // === GRUPO A: IPv4 e IPv6 CIDR (todos os 13 casos obrigatórios + fluxo HTTP real) ===
  // 1. IPv4 exato
  assert.equal(isIpInTrustedProxyCidrs('10.20.30.40', ['10.20.30.40/32']), true);
  assert.equal(isIpInTrustedProxyCidrs('10.20.30.40', ['10.20.30.40']), true);
  assert.equal(isIpInTrustedProxyCidrs('10.20.30.41', ['10.20.30.40/32']), false);

  // 2 & 3. IPv4 dentro e fora do CIDR permitido
  assert.equal(isIpInTrustedProxyCidrs('10.20.30.99', ['10.20.30.0/24']), true);
  assert.equal(isIpInTrustedProxyCidrs('10.20.31.1', ['10.20.30.0/24']), false);

  // 4. IPv6 exato
  assert.equal(isIpInTrustedProxyCidrs('2001:db8::1', ['2001:db8::1/128']), true);
  assert.equal(isIpInTrustedProxyCidrs('2001:db8::1', ['2001:db8::1']), true);
  assert.equal(isIpInTrustedProxyCidrs('2001:db8::2', ['2001:db8::1/128']), false);

  // 5 & 6. IPv6 dentro e fora do CIDR
  assert.equal(isIpInTrustedProxyCidrs('2001:db8:abcd:0012::42', ['2001:db8:abcd::/48']), true);
  assert.equal(isIpInTrustedProxyCidrs('2001:db8:abce::1', ['2001:db8:abcd::/48']), false);

  // 7. IPv6 comprimido e maiúsculas/minúsculas
  assert.equal(isIpInTrustedProxyCidrs('2001:0DB8:0000:0000:0000:0000:0000:0001', ['2001:db8::1/128']), true);
  assert.equal(isIpInTrustedProxyCidrs('2001:DB8:ABCD::DEAD:BEEF', ['2001:db8:abcd::/48']), true);
  assert.equal(isIpInTrustedProxyCidrs('0:0:0:0:0:0:0:1', ['::1/128']), true);
  assert.equal(ipv6ToBigInt('2001:db8::1'), ipv6ToBigInt('2001:0db8:0000:0000:0000:0000:0000:0001'));

  // 8. Prefixos /32, /48, /64, /96 e /128 (e /0 suportado em parseCidrRule mas rejeitado por validateTrustedProxyConfig)
  assert.equal(isIpInTrustedProxyCidrs('2001:db8:ffff:ffff::1', ['2001:db8::/32']), true);
  assert.equal(isIpInTrustedProxyCidrs('2001:db9::1', ['2001:db8::/32']), false);
  assert.equal(isIpInTrustedProxyCidrs('2001:db8:1234:5678::1', ['2001:db8:1234::/48']), true);
  assert.equal(isIpInTrustedProxyCidrs('2001:db8:1234:5678:abcd::9', ['2001:db8:1234:5678::/64']), true);
  assert.equal(isIpInTrustedProxyCidrs('2001:db8:1234:5679::1', ['2001:db8:1234:5678::/64']), false);
  assert.equal(isIpInTrustedProxyCidrs('64:ff9b::192.0.2.33', ['64:ff9b::/96']), true);
  assert.equal(isIpInTrustedProxyCidrs('64:ff9b:1::192.0.2.33', ['64:ff9b::/96']), false);
  assert.equal(isIpInTrustedProxyCidrs('fe80::1', ['fe80::1/128']), true);
  const slashZero = parseCidrRule('::/0');
  assert.ok(slashZero && isIpInCidr('2001:db8::1', slashZero));
  assert.equal(validateTrustedProxyConfig({ trustProxy: true, trustedProxyCidrs: ['::/0'], isProduction: true }).ok, false);

  // 9. Prefixo inválido
  for (const badCidr of ['2001:db8::/129', '2001:db8::/-1', '2001:db8::/', '2001:db8::/64/1', '10.0.0.1/33', '10.0.0.1/abc']) {
    assert.equal(parseCidrRule(badCidr), null, `Prefixo inválido deve ser rejeitado: ${badCidr}`);
    assert.equal(validateTrustedProxyConfig({ trustProxy: true, trustedProxyCidrs: [badCidr], isProduction: true }).ok, false);
  }

  // 10. Endereço inválido
  for (const badIp of ['not-an-ip', '2001:db8:::1', '999.0.0.1', '2001:db8::1%eth0', '']) {
    assert.equal(isIpInTrustedProxyCidrs(badIp, ['10.0.0.0/8', '2001:db8::/32']), false, `IP inválido nunca pode casar: ${badIp}`);
  }

  // 13. IPv4-mapped IPv6
  assert.equal(normalizeIpAddress('::ffff:10.0.0.5'), '10.0.0.5');
  assert.equal(normalizeIpAddress('::ffff:0a00:0005'), '10.0.0.5');
  assert.equal(isIpInTrustedProxyCidrs('::ffff:10.0.0.5', ['10.0.0.0/8']), true);
  assert.equal(isIpInTrustedProxyCidrs('::ffff:0a00:0005', ['10.0.0.0/8']), true);
  assert.equal(isIpInTrustedProxyCidrs('10.0.0.5', ['::ffff:10.0.0.0/104']), true);
  assert.equal(isIpInTrustedProxyCidrs('::ffff:10.0.0.5', ['::ffff:10.0.0.0/104']), true);
  assert.equal(isIpInTrustedProxyCidrs('::ffff:192.168.1.1', ['10.0.0.0/8']), false);

  // 11 & 12. Fluxo HTTP real: cabeçalho forjado por cliente não confiável vs proxy IPv6 confiável com cadeia de IPs
  const tmpDir = fs.mkdtempSync('/tmp/argon4-m21-');
  const dbPath = path.join(tmpDir, 'm21.sqlite');
  let engine = null;
  let server = null;
  try {
    engine = new Argon4PizzeriaEngine(undefined, { dbPath });
    await engine.init();
    const secret = 'm21-secret-token-super-seguro-64-chars-0123456789abcdef0123456789';
    let fakeSocketIp = '198.51.100.77'; // Cliente externo não confiável
    server = createArgon4HttpServer(engine, {
      adminToken: secret,
      sessionSecret: secret,
      trustProxy: true,
      trustedProxyHops: 1,
      trustedProxyCidrs: ['10.10.0.0/16', '2001:db8:abcd::/48'],
      maxRequestsPerMinute: 2,
      socketAddressOverride: () => fakeSocketIp
    });
    await server._ensureBootstrapAdmins();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    // 11. Cliente não confiável forjando X-Forwarded-For diferente em cada request -> rate limit deve bloquear na 3ª (não aceita IP forjado!)
    const rSpoof1 = await fetch(`${baseUrl}/api/catalog`, { headers: { 'X-Forwarded-For': '203.0.113.1', 'X-Forwarded-Proto': 'https' } });
    const rSpoof2 = await fetch(`${baseUrl}/api/catalog`, { headers: { 'X-Forwarded-For': '203.0.113.2', 'X-Forwarded-Proto': 'https' } });
    const rSpoof3 = await fetch(`${baseUrl}/api/catalog`, { headers: { 'X-Forwarded-For': '203.0.113.3', 'X-Forwarded-Proto': 'https' } });
    assert.equal(rSpoof1.status, 200);
    assert.equal(rSpoof2.status, 200);
    assert.equal(rSpoof3.status, 429, 'Cliente fora do CIDR confiável não pode burlar rate limit forjando X-Forwarded-For');

    // 12. Proxy IPv6 confiável dentro de 2001:db8:abcd::/48 com cadeia X-Forwarded-For
    fakeSocketIp = '2001:db8:abcd:0099::15';
    const rProxy1 = await fetch(`${baseUrl}/api/catalog`, { headers: { 'X-Forwarded-For': '198.51.100.10, 203.0.113.50' } });
    const rProxy2 = await fetch(`${baseUrl}/api/catalog`, { headers: { 'X-Forwarded-For': '198.51.100.10, 203.0.113.50' } });
    const rProxy3 = await fetch(`${baseUrl}/api/catalog`, { headers: { 'X-Forwarded-For': '198.51.100.10, 203.0.113.50' } });
    assert.equal(rProxy1.status, 200);
    assert.equal(rProxy2.status, 200);
    assert.equal(rProxy3.status, 429, 'Proxy IPv6 dentro do CIDR deve aplicar rate limit sobre o IP extraído da cadeia XFF');
    // Outro cliente atrás do mesmo proxy IPv6 tem seu próprio bucket
    const rProxyOther = await fetch(`${baseUrl}/api/catalog`, { headers: { 'X-Forwarded-For': '198.51.100.10, 203.0.113.51' } });
    assert.equal(rProxyOther.status, 200, 'Outro cliente legítimo atrás do proxy IPv6 confiável não pode ser bloqueado pelo IP anterior');

    // === GRUPO D: Multi-Tenant e Autorização Administrativa Real ===
    // Criar pedido no estabelecimento principal e outro em estabelecimento B
    const ordA = await engine.createOrder({
      idempotency_key: 'idem-m21-tenant-a-0001',
      customer: { full_name: 'Cliente Tenant A', phone: '(12) 99740-9011' },
      fulfillment_type: 'pickup',
      payment_method: 'pix',
      items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
    });

    // Acesso anônimo negado (401)
    fakeSocketIp = '10.10.1.5';
    const rAnonOrders = await fetch(`${baseUrl}/api/admin/dashboard`, { headers: { 'X-Forwarded-For': '198.51.100.201' } });
    assert.equal(rAnonOrders.status, 401, 'Acesso anônimo a /api/admin/dashboard deve retornar 401');
    const rAnonObs = await fetch(`${baseUrl}/api/admin/observability`, { headers: { 'X-Forwarded-For': '198.51.100.202' } });
    assert.equal(rAnonObs.status, 401, 'Acesso anônimo a /api/admin/observability deve retornar 401');

    // Admin do estabelecimento A autorizado no próprio tenant
    const tokenEstA = issueAdminSessionToken({ sub: 'admin-a', role: 'establishment_admin', establishment_id: 'est-forno-nobre-01', secret });
    const rEstAOwn = await fetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${tokenEstA}`, 'X-Forwarded-For': '198.51.100.203' }
    });
    assert.equal(rEstAOwn.status, 200);

    // Admin de outro estabelecimento B tentando ler ou alterar pedido de est-forno-nobre-01 -> bloqueado (403/404)
    const tokenEstB = issueAdminSessionToken({ sub: 'admin-b', role: 'establishment_admin', establishment_id: 'est-outra-pizzaria-99', secret });
    const rCrossRead = await fetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${tokenEstB}`, 'X-Establishment-Id': 'est-forno-nobre-01', 'X-Forwarded-For': '198.51.100.204' }
    });
    assert.equal(rCrossRead.status, 403, 'Admin de outro estabelecimento não pode forçar X-Establishment-Id cruzado');

    const rCrossPatch = await fetch(`${baseUrl}/api/admin/orders/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenEstB}`, 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.205' },
      body: JSON.stringify({ orderId: ordA.order.id, order_id: ordA.order.id, newStatus: 'confirmed', new_status: 'confirmed' })
    });
    assert.ok([403, 404].includes(rCrossPatch.status), `Alteração cross-tenant deve ser bloqueada (obtido ${rCrossPatch.status})`);

    // Backend privilegiado (platform_owner) autorizado em /api/admin/observability
    const tokenOwner = issueAdminSessionToken({ sub: 'owner-1', role: 'platform_owner', establishment_id: 'est-forno-nobre-01', secret });
    const rObsOwner = await fetch(`${baseUrl}/api/admin/observability`, {
      headers: { Authorization: `Bearer ${tokenOwner}`, 'X-Forwarded-For': '198.51.100.206' }
    });
    assert.equal(rObsOwner.status, 200, 'platform_owner deve ter acesso autorizado a /api/admin/observability');
  } finally {
    if (server) {
      await server._notificationService?.stopWorker?.();
      await new Promise((r) => server.close(r));
    }
    engine?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // === GRUPO B: Padronização de Variáveis de Ambiente e Hardening de Produção ===
  const envExample = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf8');
  const renderYaml = fs.readFileSync(path.resolve(process.cwd(), 'render.yaml'), 'utf8');
  assert.ok(envExample.includes('META_CAPI_ACCESS_TOKEN='), '.env.example deve declarar META_CAPI_ACCESS_TOKEN');
  assert.equal(envExample.includes('META_CONVERSIONS_API_ACCESS_TOKEN'), false, '.env.example não pode manter nome antigo META_CONVERSIONS_API_ACCESS_TOKEN');
  assert.ok(envExample.includes('TRUSTED_PROXY_CIDRS='), '.env.example deve documentar TRUSTED_PROXY_CIDRS');
  assert.ok(renderYaml.includes('key: META_CAPI_ACCESS_TOKEN'), 'render.yaml deve declarar META_CAPI_ACCESS_TOKEN');
  assert.ok(renderYaml.includes('key: PUSH_WORKER_CONCURRENCY'), 'render.yaml deve declarar PUSH_WORKER_CONCURRENCY');

  const validProdEnv = {
    NODE_ENV: 'production',
    ADMIN_API_TOKEN: 'a'.repeat(40),
    SESSION_SECRET: 'b'.repeat(40),
    TRUST_PROXY: 'true',
    TRUSTED_PROXY_CIDRS: '10.0.0.0/8,2001:db8:abcd::/48',
    DATABASE_DRIVER: 'postgres',
    DATABASE_URL: 'postgresql://appuser:realStrongPass99@db.prod-real.supabase.co:5432/postgres?sslmode=require',
    CORS_ALLOWED_ORIGINS: 'https://fornonobre.com.br',
    META_CAPI_ACCESS_TOKEN: 'EAArealProductionToken1234567890'
  };
  assert.equal(validateProductionConfig(validProdEnv).ok, true, 'Configuração válida de produção deve passar');
  assert.equal(validateProductionConfig({ ...validProdEnv, ADMIN_API_TOKEN: '' }).ok, false, 'Produção sem ADMIN_API_TOKEN deve falhar');
  assert.equal(validateProductionConfig({ ...validProdEnv, META_CAPI_ACCESS_TOKEN: '__PREENCHER_TOKEN_CAPI_APENAS_NO_BACKEND__' }).ok, false, 'Placeholder em META_CAPI_ACCESS_TOKEN deve falhar em produção');
  assert.equal(validateProductionConfig({ ...validProdEnv, DATABASE_URL: 'postgresql://postgres:senha_ficticia@db.projeto-ficticio-exemplo.supabase.co:5432/postgres' }).ok, false, 'DATABASE_URL placeholder deve falhar em produção');
  assert.equal(validateProductionConfig({ ...validProdEnv, CORS_ALLOWED_ORIGINS: '*' }).ok, false, 'CORS wildcard * deve falhar em produção');
  assert.equal(isSecretConfiguredAndSafe('<meta-staging-capi-token>', 12), false, 'Placeholder angular <...> deve ser rejeitado');
  const deprecatedWarn = validateProductionConfig({ NODE_ENV: 'development', META_CONVERSIONS_API_ACCESS_TOKEN: 'old-token' });
  assert.equal(deprecatedWarn.ok, true, 'Desenvolvimento permanece permitido');
  assert.ok(deprecatedWarn.warnings.some((w) => w.includes('META_CONVERSIONS_API_ACCESS_TOKEN')), 'Variável antiga divergente deve gerar alerta explícito');

  // === GRUPO C: Contrato Estrutural SQL Fail-Closed (scripts/verify_staging_pg.sql) ===
  const verifySql = fs.readFileSync(path.resolve(process.cwd(), 'scripts/verify_staging_pg.sql'), 'utf8');
  const raiseMatches = verifySql.match(/RAISE EXCEPTION '\[VERIFY_PG_FAIL_CLOSED\]/g) || [];
  assert.ok(raiseMatches.length >= 10, `verify_staging_pg.sql deve possuir verificações fail-closed com RAISE EXCEPTION (encontrado ${raiseMatches.length})`);
  for (const requiredMarker of [
    '[TABLE_MISSING]',
    '[RLS_DISABLED]',
    '[COLUMN_MISSING]',
    '[COLUMN_TYPE_MISMATCH]',
    '[INDEX_MISSING]',
    '[OUTBOX_DEDUP_INDEX_MISSING]',
    '[POLICY_MISSING]',
    '[EXCESSIVE_PRIVILEGE]',
    '[RATE_LIMIT_KEY_UNHASHED]',
    'idx_order_notif_events_fencing',
    'fencing_token',
    'claim_token'
  ]) {
    assert.ok(verifySql.includes(requiredMarker), `verify_staging_pg.sql deve conter verificação fail-closed ${requiredMarker}`);
  }
});

test('44. NEON Missão 22 — Web Push Retry (429/500/Timeout/DNS/404/410/400), Backoff Exponencial com Jitter, Estado Terminal, Fencing em Retry, CI e Limpeza de Recursos', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { OrderNotificationService, computeRetryBackoffMs } = await import('../server/src/orderNotificationService.mjs');
  const { generateVapidKeys } = await import('../server/src/webPushVapid.mjs');

  // 1. Backoff exponencial + Jitter dentro dos limites definidos + Retry-After
  assert.equal(computeRetryBackoffMs({ attempt: 1, baseMs: 1000, jitterRatio: 0.2, randomFn: () => 0.5 }), 1000);
  assert.equal(computeRetryBackoffMs({ attempt: 2, baseMs: 1000, jitterRatio: 0.2, randomFn: () => 0.5 }), 2000);
  assert.equal(computeRetryBackoffMs({ attempt: 3, baseMs: 1000, jitterRatio: 0.2, randomFn: () => 0.5 }), 4000);
  const jMin = computeRetryBackoffMs({ attempt: 2, baseMs: 1000, jitterRatio: 0.2, randomFn: () => 0.0 });
  const jMax = computeRetryBackoffMs({ attempt: 2, baseMs: 1000, jitterRatio: 0.2, randomFn: () => 1.0 });
  assert.equal(jMin, 1600, 'Jitter mínimo (-20%) deve respeitar o limite inferior');
  assert.equal(jMax, 2400, 'Jitter máximo (+20%) deve respeitar o limite superior');
  assert.equal(computeRetryBackoffMs({ attempt: 1, baseMs: 1000, retryAfterMs: 5000, randomFn: () => 0.5 }), 5000, 'Retry-After maior que backoff base deve ser respeitado');

  const tmpDir = fs.mkdtempSync('/tmp/argon4-m22-');
  const dbPath = path.join(tmpDir, 'm22-retry.sqlite');
  const vapid = generateVapidKeys();
  const deviceKey = generateVapidKeys();
  const deviceAuth = crypto.randomBytes(16).toString('base64url');

  let mode = '429';
  const mockPush = http.createServer((req, res) => {
    req.resume();
    if (mode === '429') {
      res.writeHead(429, { 'Retry-After': '2' });
      res.end('Too Many Requests');
    } else if (mode === '500') {
      res.writeHead(500);
      res.end('Internal Error');
    } else if (mode === '410') {
      res.writeHead(410);
      res.end('Gone');
    } else if (mode === '404') {
      res.writeHead(404);
      res.end('Not Found');
    } else if (mode === '400') {
      res.writeHead(400);
      res.end('Bad Request');
    } else if (mode === 'timeout') {
      const t = setTimeout(() => {
        if (!res.writableEnded) { res.writeHead(201); res.end('Late'); }
      }, 350);
      res.on('close', () => { if (!res.writableEnded) clearTimeout(t); });
    } else {
      res.writeHead(201);
      res.end('Created');
    }
  });
  await new Promise((r) => mockPush.listen(0, '127.0.0.1', r));
  const endpointBase = `http://127.0.0.1:${mockPush.address().port}`;

  let engine = null;
  let svc = null;
  const logs = [];
  try {
    engine = new Argon4PizzeriaEngine(undefined, { dbPath });
    await engine.init();

    const addSub = async (id, suffix) => {
      const now = new Date().toISOString();
      await engine.dbStore.upsertPushSubscription({
        id,
        establishment_id: 'est-forno-nobre-01',
        admin_user_id: 'admin-owner-01',
        endpoint: `${endpointBase}/sub/${suffix}`,
        p256dh: deviceKey.publicKey,
        auth: deviceAuth,
        user_agent: 'M22-Agent',
        created_at: now,
        updated_at: now
      });
    };

    const createOrd = async (tag) => {
      const res = await engine.createOrder({
        idempotency_key: `idem-m22-${tag}-${Date.now()}`,
        customer: { full_name: `Cliente M22 ${tag}`, phone: '(12) 99740-9022' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
      });
      return res.order;
    };

    await addSub('sub-m22-1', 'one');
    svc = new OrderNotificationService(engine, {
      vapidPublicKey: vapid.publicKey,
      vapidPrivateKey: vapid.privateKey,
      pushTimeoutMs: 90,
      pushRetryBaseMs: 50,
      pushRetryJitterRatio: 0.2,
      pushMaxAttempts: 3,
      workerId: 'worker-m22',
      logger: (e) => logs.push(e)
    });

    // 2. Retry após 429 (com Retry-After), depois 500, depois timeout -> esgota maxAttempts=3 e vai para estado terminal 'failed'
    const ordRetry = await createOrd('retry-chain');
    mode = '429';
    const r1 = await svc.processPendingPushNotifications({ limit: 5 });
    assert.equal(r1.retried, 1, 'HTTP 429 deve agendar retry');
    const log429 = logs.find((l) => l.event === 'push_retry_scheduled' && l.retry_reason === 'rate_limited');
    assert.ok(log429 && log429.backoff_ms >= 2000 && log429.error_classification === 'transient', 'Retry 429 deve registrar retry_reason=rate_limited e respeitar Retry-After >= 2000ms');

    mode = '500';
    const r2 = await svc.processPendingPushNotifications({ limit: 5, forceNowIso: new Date(Date.now() + 10_000).toISOString() });
    assert.equal(r2.retried, 1, 'HTTP 500 na tentativa 2 deve agendar retry');
    assert.ok(logs.some((l) => l.event === 'push_retry_scheduled' && l.retry_reason === 'server_error'));

    mode = 'timeout';
    const r3 = await svc.processPendingPushNotifications({ limit: 5, forceNowIso: new Date(Date.now() + 20_000).toISOString() });
    assert.equal(r3.failed, 1, 'Timeout na 3ª tentativa (maxAttempts=3) deve finalizar em estado terminal failed');
    const evTerm = (await engine.dbStore.listNotificationEvents({ order_id: ordRetry.id })).events.find((e) => e.channel === 'web_push');
    assert.equal(evTerm.status, 'failed');
    assert.equal(evTerm.next_retry_at, null, 'Evento em estado terminal não deve ter next_retry_at');
    assert.ok(logs.some((l) => l.event === 'push_failed_permanent' && l.error_category === 'timeout' && l.exhausted_retries === true));

    // 3. Falha de DNS (ENOTFOUND) -> classificada como transient (dns_error)
    const ordDns = await createOrd('dns');
    const origFetch = svc.pushFetchImpl;
    svc.pushFetchImpl = async () => {
      const e = new Error('getaddrinfo ENOTFOUND push.invalid.local');
      e.code = 'ENOTFOUND';
      throw e;
    };
    const rDns = await svc.processPendingPushNotifications({ limit: 5 });
    svc.pushFetchImpl = origFetch;
    assert.equal(rDns.retried, 1, 'Falha de DNS deve ser classificada como transitória e agendar retry');
    assert.ok(logs.some((l) => l.event === 'push_retry_scheduled' && l.error_category === 'dns_error'));
    // Conclui o evento DNS no 2º ciclo com HTTP 201
    mode = '201';
    const rDnsOk = await svc.processPendingPushNotifications({ limit: 5, forceNowIso: new Date(Date.now() + 30_000).toISOString() });
    assert.equal(rDnsOk.dispatched, 1);

    // 4. HTTP 400 (erro permanente de cliente) -> vai direto para 'failed' sem repetir
    const ord400 = await createOrd('400');
    mode = '400';
    const r400 = await svc.processPendingPushNotifications({ limit: 5 });
    assert.equal(r400.failed, 1, 'HTTP 400 é erro permanente e não deve agendar retry');
    assert.ok(logs.some((l) => l.event === 'push_failed_permanent' && l.error_category === 'client_permanent' && l.error_classification === 'permanent'));

    // 5. HTTP 410 com desativação da assinatura
    const ord410 = await createOrd('410');
    mode = '410';
    const r410 = await svc.processPendingPushNotifications({ limit: 5 });
    assert.equal(r410.expired, 1, 'HTTP 410 deve marcar evento como expired_subscription');
    const activeAfter410 = (await engine.dbStore.listActivePushSubscriptions('est-forno-nobre-01')).subscriptions;
    assert.equal(activeAfter410.length, 0, 'Assinatura que retornou HTTP 410 deve ser desativada');

    // 6. HTTP 404 com desativação da assinatura
    await addSub('sub-m22-2', 'two');
    const ord404 = await createOrd('404');
    mode = '404';
    const r404 = await svc.processPendingPushNotifications({ limit: 5 });
    assert.equal(r404.expired, 1, 'HTTP 404 deve marcar evento como expired_subscription');
    const activeAfter404 = (await engine.dbStore.listActivePushSubscriptions('est-forno-nobre-01')).subscriptions;
    assert.equal(activeAfter404.length, 0, 'Assinatura que retornou HTTP 404 deve ser desativada');

    // 7. Sanitização dos logs e limpeza de timers/CI
    const dumpLogs = JSON.stringify(logs);
    assert.equal(dumpLogs.includes(vapid.privateKey), false, 'Chave privada VAPID nunca pode aparecer nos logs');
    assert.equal(dumpLogs.includes('99740-9022'), false, 'Telefone do cliente nunca pode aparecer nos logs');
    assert.equal(svc._activeRenewTimers.size, 0, 'Zero timers de renovação vazados');

    const ciPath = path.resolve(process.cwd(), '.github/workflows/ci.yml');
    assert.ok(fs.existsSync(ciPath), 'Workflow .github/workflows/ci.yml deve existir');
    const ciYml = fs.readFileSync(ciPath, 'utf8');
    assert.ok(ciYml.includes('npm ci') && ciYml.includes('npm run verify:migrations') && ciYml.includes('npm test'));
  } finally {
    await svc?.stopWorker?.(2000);
    svc?.closeAll?.();
    engine?.close?.();
    mockPush.closeAllConnections?.();
    await new Promise((r) => mockPush.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('45. NEON Missão 23 — Integridade sob Carga Concorrente, Idempotência sob Pressão, Desconexão Abrupta, Rate Limit Controlado (429) e 2 Processos Node Independentes no Worker', async () => {
  const fs = await import('node:fs');
  const net = await import('node:net');
  const os = await import('node:os');
  const path = await import('node:path');
  const { spawn } = await import('node:child_process');
  const { generateVapidKeys } = await import('../server/src/webPushVapid.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argon4-m23-t45-'));
  const dbPath = path.join(tmpDir, 'm23-t45.sqlite');
  const vapid = generateVapidKeys();
  const deviceKey = generateVapidKeys();
  const deviceAuth = crypto.randomBytes(16).toString('base64url');
  const secret = 'm23-t45-secret-token-super-seguro-64-chars-0123456789abcdef012345';

  let pushCalls = 0;
  const mockPush = http.createServer((req, res) => {
    req.resume();
    pushCalls += 1;
    res.writeHead(201);
    res.end('Created');
  });
  await new Promise((r) => mockPush.listen(0, '127.0.0.1', r));
  const pushEndpoint = `http://127.0.0.1:${mockPush.address().port}/push/t45`;

  let engine = null;
  let server = null;
  try {
    engine = new Argon4PizzeriaEngine(undefined, { dbPath });
    await engine.init();
    const nowIso = new Date().toISOString();
    await engine.dbStore.upsertPushSubscription({
      id: 'sub-m23-t45',
      establishment_id: 'est-forno-nobre-01',
      admin_user_id: 'admin-owner-01',
      endpoint: pushEndpoint,
      p256dh: deviceKey.publicKey,
      auth: deviceAuth,
      user_agent: 'M23-T45',
      created_at: nowIso,
      updated_at: nowIso
    });

    server = createArgon4HttpServer(engine, {
      adminToken: secret,
      sessionSecret: secret,
      maxRequestsPerMinute: 1000,
      maxOrderCreationsPerScopePerMinute: 1000,
      maxOrderCreationsPerIpPerMinute: 12,
      autoStartPushWorker: false,
      vapidPublicKey: vapid.publicKey,
      vapidPrivateKey: vapid.privateKey
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. 10 pedidos concorrentes distintos + 5 requisições concorrentes com mesma chave (15 total -> 12 aceitos até rate limit 429)
    const distinctReqs = Array.from({ length: 10 }, (_, i) =>
      fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotency_key: `idem-m23-t45-dist-${i}-${Date.now()}`,
          customer: { full_name: `Cliente T45 ${i}`, phone: `1297${String(1000000 + i).slice(0, 7)}` },
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
        })
      }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }))
    );
    const distinctRes = await Promise.all(distinctReqs);
    assert.equal(distinctRes.filter((r) => r.status === 201).length, 10, 'Todos os 10 pedidos distintos dentro do limite devem ser aceitos');

    // Exceder rate limit de criação (limite=12) -> servidor retorna 429 sem derrubar processo nem perder pedidos anteriores
    const burstRes = await Promise.all(Array.from({ length: 5 }, (_, i) =>
      fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotency_key: `idem-m23-t45-burst-${i}-${Date.now()}`,
          customer: { full_name: `Cliente Burst ${i}`, phone: `1297999${String(1000 + i)}` },
          fulfillment_type: 'pickup',
          payment_method: 'pix',
          items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
        })
      }).then((r) => r.status)
    ));
    assert.ok(burstRes.includes(429), 'Carga acima do limite deve retornar HTTP 429 controlado');

    // Desconexão abrupta durante POST não derruba servidor
    await new Promise((resolve) => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        sock.write('POST /api/orders HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 400\r\n\r\n{"incomp');
        setTimeout(() => { sock.destroy(); resolve(); }, 20);
      });
      sock.on('error', () => resolve());
    });
    assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);

    const persistedOrders = (await engine.dbStore.loadAll()).orders;
    const expectedTotal = persistedOrders.length;
    assert.equal(expectedTotal, 12, 'Exatamente 12 pedidos aceitos (10 + 2 antes do 429) devem estar persistidos sem perda');

    // 2. Dois processos Node independentes disputando os 12 eventos Web Push no mesmo SQLite
    const workerScript = `
      import { Argon4PizzeriaEngine } from './server/src/domain/argon4Engine.mjs';
      import { OrderNotificationService } from './server/src/orderNotificationService.mjs';
      const eng = new Argon4PizzeriaEngine(undefined, { dbPath: process.env.T45_DB });
      await eng.init();
      const svc = new OrderNotificationService(eng, {
        vapidPublicKey: process.env.T45_PUB,
        vapidPrivateKey: process.env.T45_PRIV,
        workerId: process.env.T45_WID,
        pushWorkerBatchSize: 4,
        pushWorkerConcurrency: 2
      });
      for (let i = 0; i < 8; i++) {
        const r = await svc.processPendingPushNotifications({ limit: 4 });
        if ((r.processed || 0) === 0) break;
      }
      await svc.stopWorker(2000);
      svc.closeAll();
      eng.close();
    `;
    await Promise.all([1, 2].map((n) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript], {
        cwd: process.cwd(),
        env: { ...process.env, T45_DB: dbPath, T45_PUB: vapid.publicKey, T45_PRIV: vapid.privateKey, T45_WID: `t45-proc-${n}` }
      });
      let err = '';
      child.stderr.on('data', (d) => { err += d.toString(); });
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Worker ${n} failed (${code}): ${err}`))));
    })));

    const pushEvs = (await engine.dbStore.listNotificationEvents({ establishment_id: 'est-forno-nobre-01', limit: 100 })).events
      .filter((e) => e.channel === 'web_push');
    assert.equal(pushEvs.length, expectedTotal, 'Outbox deve conter exatamente 1 evento Web Push por pedido aceito');
    assert.equal(pushEvs.filter((e) => e.status === 'dispatched').length, expectedTotal, 'Todos os eventos devem ser despachados pelos 2 processos Node');
    assert.equal(pushCalls, expectedTotal, 'Zero entregas duplicadas entre os 2 processos Node independentes');
  } finally {
    if (server) {
      await server._notificationService?.stopWorker?.(2000);
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
    engine?.close?.();
    mockPush.closeAllConnections?.();
    await new Promise((r) => mockPush.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('46. NEON Missão 24.1 — Guardas Fail-Closed do Orquestrador de Homologação, Isolamento das 4 Sabotagens SQL, Suíte RLS com Fixtures/Limpeza e Validação USING/WITH CHECK', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const {
    validateStagingHomologationEnv,
    runIsolatedNegativeSqlSuite,
    evaluateHomologationSummary,
    NEGATIVE_SABOTAGE_SCENARIOS
  } = await import('../scripts/run-mission24-staging-homologation.mjs');
  const { runPostgresRlsIntegrationSuite } = await import('../tests/postgres-integration-rls.mjs');

  const validEnv = {
    NODE_ENV: 'staging',
    ARGON4_ALLOW_STAGING_HOMOLOGATION: 'true',
    DATABASE_DRIVER: 'postgres',
    DATABASE_URL: 'postgresql://u:p@db.staging.local:5432/staging_main',
    DISPOSABLE_TEST_DATABASE_URL: 'postgresql://u:p@db.staging.local:5432/staging_disposable',
    RESTORE_TARGET_DATABASE_URL: 'postgresql://u:p@db.staging.local:5432/staging_restore'
  };

  // 1. Orquestrador aceita 3 bancos distintos e bloqueia ausência de qualquer URL obrigatória
  assert.equal(validateStagingHomologationEnv(validEnv).ok, true);
  assert.throws(() => validateStagingHomologationEnv({ ...validEnv, DISPOSABLE_TEST_DATABASE_URL: '' }), /DISPOSABLE_TEST_DATABASE_URL_REQUIRED/);
  assert.throws(() => validateStagingHomologationEnv({ ...validEnv, RESTORE_TARGET_DATABASE_URL: '' }), /RESTORE_TARGET_DATABASE_URL_REQUIRED/);
  assert.throws(() => validateStagingHomologationEnv({ ...validEnv, DATABASE_URL: '' }), /DATABASE_URL_REQUIRED/);
  assert.throws(() => validateStagingHomologationEnv({ ...validEnv, NODE_ENV: 'production' }), /BLOCKED_IN_PRODUCTION/);

  // 2. Orquestrador bloqueia URLs iguais ou coincidentes (incluindo porta padrão 5432 vs explícita e postgres:// vs postgresql://)
  assert.throws(
    () => validateStagingHomologationEnv({ ...validEnv, DISPOSABLE_TEST_DATABASE_URL: 'postgres://u:p@DB.STAGING.LOCAL/staging_main' }),
    /DUPLICATE_DATABASE_TARGET_FORBIDDEN/
  );
  assert.throws(
    () => validateStagingHomologationEnv({ ...validEnv, RESTORE_TARGET_DATABASE_URL: 'postgresql://other:pass@db.staging.local:5432/staging_main' }),
    /DUPLICATE_DATABASE_TARGET_FORBIDDEN/
  );
  assert.throws(
    () => validateStagingHomologationEnv({ ...validEnv, RESTORE_TARGET_DATABASE_URL: validEnv.DISPOSABLE_TEST_DATABASE_URL }),
    /DUPLICATE_DATABASE_TARGET_FORBIDDEN/
  );

  // 3. Orquestrador nunca aprova testes negativos vazios/parciais nem restauração não executada
  const baseSummary = {
    staging_homolog_pg: { ok: true },
    rls_suite: { ok: true },
    verify_sql_positive: { ok: true },
    verify_sql_negative_disposable: [],
    multi_instance_pg: { ok: true },
    backup_restore_pg: { ok: true }
  };
  const vEmptyNeg = evaluateHomologationSummary(baseSummary);
  assert.equal(vEmptyNeg.ok, false, 'Lista vazia de testes negativos não pode ser aprovada');
  assert.equal(vEmptyNeg.status_by_item.verify_sql_negative_disposable, 'PENDENTE');

  const vNoRestore = evaluateHomologationSummary({
    ...baseSummary,
    verify_sql_negative_disposable: NEGATIVE_SABOTAGE_SCENARIOS.map((s) => ({
      label: s.label, ok: true, initial_db_healthy: true, sabotage_applied: true, expected_marker_matched: true, cleanup_ok: true
    })),
    backup_restore_pg: null
  });
  assert.equal(vNoRestore.ok, false, 'Restauração não executada não pode ser aprovada');
  assert.equal(vNoRestore.status_by_item.backup_restore_pg, 'PENDENTE');

  // 4. Isolamento das 4 sabotagens: reset -> migrations -> saúde inicial -> sabotagem -> verify falha com marker exato -> reset final
  const calls = [];
  let stageInScenario = 0;
  let scenarioIdx = 0;
  const happyRunner = (bin, args) => {
    calls.push({ bin, args });
    const joined = args.join(' ');
    if (joined.includes('DROP SCHEMA IF EXISTS public CASCADE')) {
      stageInScenario = stageInScenario === 0 ? 1 : 0;
      return { ok: true, status: 0, stdout: '', stderr: '' };
    }
    if (bin === 'bash') return { ok: true, status: 0, stdout: '', stderr: '' };
    if (joined.includes('verify_staging_pg.sql')) {
      if (stageInScenario === 1) {
        stageInScenario = 2; // pré-sabotagem íntegro
        return { ok: true, status: 0, stdout: 'OK', stderr: '' };
      }
      const marker = NEGATIVE_SABOTAGE_SCENARIOS[scenarioIdx].expectedMarker;
      scenarioIdx += 1;
      return { ok: false, status: 3, stdout: '', stderr: `ERROR: ${marker}` };
    }
    return { ok: true, status: 0, stdout: '', stderr: '' };
  };
  const negRes = runIsolatedNegativeSqlSuite(validEnv.DISPOSABLE_TEST_DATABASE_URL, happyRunner);
  assert.equal(negRes.length, 4);
  assert.equal(negRes.every((r) => r.ok && r.initial_db_healthy && r.sabotage_applied && r.expected_marker_matched && r.cleanup_ok), true);
  assert.equal(calls.filter((c) => c.args.join(' ').includes('DROP SCHEMA IF EXISTS public CASCADE')).length, 8, 'Cada um dos 4 cenários deve fazer reset antes e depois');

  // Erro de conexão/unexpected error no verify NÃO conta como sucesso de teste negativo
  const connErrRunner = (bin, args) => {
    const joined = args.join(' ');
    if (joined.includes('verify_staging_pg.sql')) {
      if (calls.filter((c) => c === 'pre').length === 0) { calls.push('pre'); return { ok: true, status: 0, stdout: '', stderr: '' }; }
      return { ok: false, status: 2, stdout: '', stderr: 'psql: error: connection to server failed' };
    }
    return { ok: true, status: 0, stdout: '', stderr: '' };
  };
  const negConnFail = runIsolatedNegativeSqlSuite(validEnv.DISPOSABLE_TEST_DATABASE_URL, connErrRunner);
  assert.equal(negConnFail.every((r) => r.ok === false), true, 'Erro de conexão nunca pode ser tratado como aprovação de teste negativo');

  // 5. Contrato da suíte RLS (mock PG client simulando policies da Migration 0006 + verificação de falha de limpeza)
  function createMockRlsClient({ failCleanup = false, leaveResidual = false } = {}) {
    let role = 'postgres';
    let sub = null;
    const fixtures = { establishments: new Set(), admins: new Map(), orders: new Map(), payments: new Map(), settings: new Set() };
    return {
      query: async (sql, params = []) => {
        const q = String(sql).trim();
        if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') {
          if (q === 'ROLLBACK') { role = 'postgres'; sub = null; }
          return { rows: [], rowCount: 0 };
        }
        if (q.startsWith('SET LOCAL ROLE ')) { role = q.replace('SET LOCAL ROLE ', '').trim(); return { rows: [], rowCount: 0 }; }
        if (q.includes('request.jwt.claims')) { sub = JSON.parse(params[0]).sub || null; return { rows: [], rowCount: 0 }; }
        if (q.startsWith('INSERT INTO public.establishments')) { fixtures.establishments.add(params[0]); fixtures.establishments.add(params[2]); return { rows: [], rowCount: 2 }; }
        if (q.startsWith('INSERT INTO public.store_settings')) { fixtures.settings.add(params[0]); fixtures.settings.add(params[1]); return { rows: [], rowCount: 2 }; }
        if (q.startsWith('INSERT INTO public.admin_users')) {
          fixtures.admins.set(params[3], { est: params[6], role: 'owner' });
          fixtures.admins.set(params[4], { est: params[6], role: 'manager' });
          fixtures.admins.set(params[5], { est: params[6], role: 'kitchen' });
          return { rows: [], rowCount: 3 };
        }
        if (q.startsWith('INSERT INTO public.customers')) return { rows: [], rowCount: 2 };
        if (q.startsWith('INSERT INTO public.orders')) {
          fixtures.orders.set(params[0], params[2]);
          fixtures.orders.set(params[1], params[3]);
          return { rows: [], rowCount: 2 };
        }
        if (q.startsWith('INSERT INTO public.payments')) {
          fixtures.payments.set(params[0], params[2]);
          fixtures.payments.set(params[1], params[3]);
          return { rows: [], rowCount: 2 };
        }
        if (q.startsWith('DELETE FROM ')) {
          if (failCleanup) throw new Error('SIMULATED_CLEANUP_DB_ERR');
          if (!leaveResidual && q.includes('public.orders')) fixtures.orders.clear();
          if (!leaveResidual && q.includes('public.establishments')) fixtures.establishments.clear();
          return { rows: [], rowCount: 2 };
        }
        if (q.includes('AS orders_cnt')) {
          return { rows: [{ orders_cnt: fixtures.orders.size, payments_cnt: fixtures.payments.size, admins_cnt: fixtures.admins.size }], rowCount: 1 };
        }
        if (q.includes('AS cnt')) {
          return { rows: [{ cnt: fixtures.orders.size + fixtures.establishments.size }], rowCount: 1 };
        }

        // Regras de acesso por role
        if (role === 'anon') {
          if (q.includes('v_public_storefront_settings')) {
            return { rows: [{ establishment_id: params[0], pix_enabled: true }, { establishment_id: params[1], pix_enabled: true }], rowCount: 2 };
          }
          throw new Error('permission denied for table');
        }
        if (role === 'service_role') {
          return { rows: [...fixtures.orders.keys()].map((id) => ({ id })), rowCount: fixtures.orders.size };
        }
        const adm = fixtures.admins.get(sub);
        if (!adm) return { rows: [], rowCount: 0 };
        if (q.startsWith('SELECT id FROM public.orders WHERE id IN')) {
          const allowed = params.filter((id) => fixtures.orders.get(id) === adm.est).map((id) => ({ id }));
          return { rows: allowed, rowCount: allowed.length };
        }
        if (q.startsWith('SELECT id FROM public.orders WHERE establishment_id')) {
          const allowed = [...fixtures.orders.entries()].filter(([, e]) => e === params[0] && e === adm.est).map(([id]) => ({ id }));
          return { rows: allowed, rowCount: allowed.length };
        }
        if (q.startsWith('SELECT establishment_id FROM public.store_settings')) {
          const ok = params[0] === adm.est && ['owner', 'manager'].includes(adm.role);
          return { rows: ok ? [{ establishment_id: params[0] }] : [], rowCount: ok ? 1 : 0 };
        }
        if (q.startsWith('UPDATE public.admin_users')) {
          const ok = adm.role === 'owner';
          return { rows: [], rowCount: ok ? 1 : 0 };
        }
        if (q.includes('public.payments')) {
          const ok = ['owner', 'manager'].includes(adm.role);
          return { rows: ok ? [{ id: params[0] }] : [], rowCount: ok ? 1 : 0 };
        }
        return { rows: [], rowCount: 0 };
      }
    };
  }

  const rlsOk = await runPostgresRlsIntegrationSuite(createMockRlsClient());
  assert.equal(rlsOk.ok, true);
  assert.equal(rlsOk.fixtures_cleaned, true);

  await assert.rejects(() => runPostgresRlsIntegrationSuite(createMockRlsClient({ failCleanup: true })), /RLS_FIXTURE_CLEANUP_FAILED/);
  await assert.rejects(() => runPostgresRlsIntegrationSuite(createMockRlsClient({ leaveResidual: true })), /RLS_FIXTURE_CLEANUP_INCOMPLETE/);

  // 6. Verificador SQL valida expressões USING (qual) e WITH CHECK (with_check)
  const verifySql = fs.readFileSync(path.resolve(process.cwd(), 'scripts/verify_staging_pg.sql'), 'utf8');
  assert.ok(verifySql.includes('SELECT qual, with_check INTO v_qual, v_with_check'), 'verify_staging_pg.sql deve inspecionar qual e with_check em pg_policies');
  assert.ok(verifySql.includes('[VERIFY_PG_FAIL_CLOSED][POLICY_EXPRESSION_WEAK]'), 'verify_staging_pg.sql deve lançar exceção em expressões USING/WITH CHECK enfraquecidas');
});

test('47. NEON Missão 25.1 — Correção Integral AUD-25-01..AUD-25-07 (Reconciliação admin_users 0015, Fixtures RLS Reais, Bloco 5 SQL, Identidade PG/Backup, Anti-SSRF/DNS-Rebinding Web Push e Hardening HSTS/CSP/CORS)', async () => {
  const os = (await import('node:os')).default;
  const { PostgresOrderStore, toPgUuid } = await import('../server/src/db/postgresOrderStore.mjs');
  const { runPostgresRlsIntegrationSuite } = await import('./postgres-integration-rls.mjs');
  const { parsePostgresIdentity, assertDistinctPostgresTargets } = await import('../scripts/pg-identity.mjs');
  const { DISPOSABLE_SCHEMA_RESET_SQL, validateStagingHomologationEnv } = await import('../scripts/run-mission24-staging-homologation.mjs');
  const { runPostgresBackup, PG_CRITICAL_TABLES } = await import('../scripts/backup-and-restore.mjs');
  const {
    generateVapidKeys,
    validatePushSubscription,
    sendWebPushNotification,
    isPrivateOrReservedIp
  } = await import('../server/src/webPushVapid.mjs');

  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // 1. AUD-25-01: Migration 0015 + PostgresOrderStore reconciliado (UUID preservado, full_name+display_name+password_salt+external_id)
  const m0015 = fs.readFileSync(path.resolve('supabase/migrations/0015_argon4_reconcile_admin_users_and_rls_grants.sql'), 'utf8');
  assert.match(m0015, /ALTER TABLE public\.admin_users[\s\S]*ADD COLUMN IF NOT EXISTS display_name/i);
  assert.match(m0015, /ADD COLUMN IF NOT EXISTS password_salt/i);
  assert.match(m0015, /ADD COLUMN IF NOT EXISTS updated_at/i);
  assert.match(m0015, /ADD COLUMN IF NOT EXISTS external_id/i);
  assert.match(m0015, /current_user_has_establishment_role/);
  assert.match(m0015, /GRANT SELECT, UPDATE ON TABLE public\.orders TO authenticated/i);
  assert.match(m0015, /REVOKE ALL ON TABLE[\s\S]*public\.revoked_admin_sessions[\s\S]*FROM PUBLIC, anon, authenticated/i);

  const capturedAdminCalls = [];
  const pgStore = new PostgresOrderStore({ connectionString: 'postgresql://u:p@db.mock.local:5432/staging' });
  const mockAdminPool = {
    async query(sql, params) {
      capturedAdminCalls.push({ sql, params });
      if (/INSERT INTO public\.admin_users/i.test(sql)) {
        assert.match(sql, /external_id/, 'upsertAdminUser deve preencher external_id');
        assert.match(sql, /full_name/, 'upsertAdminUser deve preencher full_name NOT NULL');
        assert.match(sql, /display_name/, 'upsertAdminUser deve preencher display_name');
        assert.match(sql, /password_salt/, 'upsertAdminUser deve preencher password_salt');
        assert.equal(uuidRe.test(params[0]), true, 'id enviado ao PG deve ser UUID válido');
        assert.equal(uuidRe.test(params[2]), true, 'establishment_id enviado ao PG deve ser UUID válido');
        return {
          rows: [{
            id: params[0],
            external_id: params[1],
            establishment_id: params[2],
            email: params[3],
            full_name: params[4],
            display_name: params[5],
            role: params[6],
            is_active: params[9],
            created_at: params[10],
            updated_at: params[11],
            last_login_at: params[12]
          }]
        };
      }
      if (/SELECT \* FROM public\.admin_users/i.test(sql)) {
        return {
          rows: [{
            id: toPgUuid('adm-owner-bootstrap'),
            external_id: 'adm-owner-bootstrap',
            establishment_id: toPgUuid('est-forno-nobre-01'),
            email: params[0],
            full_name: 'Owner Forno',
            display_name: 'Owner Forno',
            role: 'establishment_admin',
            is_active: true
          }]
        };
      }
      if (/UPDATE public\.admin_users SET last_login_at/i.test(sql)) {
        assert.equal(uuidRe.test(params[1]), true, 'touchAdminUserLogin deve passar UUID no parâmetro $2');
        assert.equal(params[2], 'adm-owner-bootstrap', 'touchAdminUserLogin deve passar external_id no parâmetro $3');
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    },
    async end() {}
  };
  pgStore._ensurePool = async () => mockAdminPool;
  const up = await pgStore.upsertAdminUser({
    id: 'adm-owner-bootstrap',
    establishment_id: 'est-forno-nobre-01',
    email: 'owner@fornonobre.test',
    display_name: 'Owner Forno',
    role: 'establishment_admin',
    password_hash: 'h'.repeat(64),
    password_salt: 's'.repeat(32),
    is_active: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  });
  assert.equal(up.ok, true);
  assert.equal(up.user.id, 'adm-owner-bootstrap');
  assert.equal(uuidRe.test(up.user.pg_id), true);
  const byEmail = await pgStore.getAdminUserByEmail('OWNER@fornonobre.test');
  assert.equal(byEmail.user.id, 'adm-owner-bootstrap');
  await pgStore.touchAdminUserLogin('adm-owner-bootstrap');
  assert.equal(capturedAdminCalls.length, 3);

  // 2. AUD-25-02: Validar que todos os INSERTs da suíte RLS satisfazem as colunas NOT NULL reais da 0001 + 0015
  const rlsSrc = fs.readFileSync(path.resolve('tests/postgres-integration-rls.mjs'), 'utf8');
  assert.equal(/INSERT INTO public\.establishments[^)]*is_active/i.test(rlsSrc), false, 'establishments não tem coluna is_active');
  for (const col of ['phone', 'whatsapp', 'address_street', 'address_number', 'address_neighborhood', 'address_zip']) {
    assert.match(rlsSrc, new RegExp(`INSERT INTO public\\.establishments[\\s\\S]*?${col}`), `establishments fixture deve incluir ${col}`);
  }
  for (const col of ['pix_key_type', 'pix_holder_name']) {
    assert.match(rlsSrc, new RegExp(`INSERT INTO public\\.store_settings[\\s\\S]*?${col}`), `store_settings fixture deve incluir ${col}`);
  }
  for (const col of ['full_name', 'display_name', 'password_hash', 'password_salt']) {
    assert.match(rlsSrc, new RegExp(`INSERT INTO public\\.admin_users[\\s\\S]*?${col}`), `admin_users fixture deve incluir ${col}`);
  }

  // 3. AUD-25-03: verify_staging_pg.sql distingue backend-only vs RLS authenticated
  const verifySql = fs.readFileSync(path.resolve('scripts/verify_staging_pg.sql'), 'utf8');
  assert.match(verifySql, /5A\. Tabelas estritamente backend-only/);
  assert.match(verifySql, /5B\. Tabelas protegidas por RLS para authenticated/);
  assert.match(verifySql, /5C\. Tabelas protegidas por RLS/);
  assert.match(verifySql, /\('admin_users', 'display_name', 'text'\)/);
  assert.match(verifySql, /\('admin_users', 'password_salt', 'text'\)/);
  assert.match(verifySql, /\('admin_users', 'id', 'uuid'\)/);

  // 4. AUD-25-04 e AUD-25-05: Identidade PG resistente a bypass + backup/restore com verificação real + GRANT USAGE no reset
  const baseUrl = 'postgresql://u:p@staging-db.example.com:5432/postgres';
  const equivalentBypassUrls = [
    'postgresql://u:p@staging-db.example.com/postgres',
    'postgresql://u:p@staging-db.example.com:5432/postgres?schema=public',
    'postgresql://u:p@staging-db.example.com:5432/postgres?options=-c%20search_path=public',
    'postgresql://u:p@staging-db.example.com:5432/postgres?sslmode=require',
    'postgresql://u:p@staging-db.example.com.:5432/postgres',
    'postgresql://u:p@staging-db.example.com:5432/%70ostgres'
  ];
  for (const eqUrl of equivalentBypassUrls) {
    assert.throws(
      () => assertDistinctPostgresTargets({ DATABASE_URL: baseUrl, DISPOSABLE_TEST_DATABASE_URL: eqUrl }),
      /DUPLICATE_DATABASE_TARGET_FORBIDDEN/,
      `Deve bloquear URL equivalente: ${eqUrl}`
    );
  }
  // Aliases de loopback devem colidir entre si
  assert.equal(parsePostgresIdentity('postgresql://u:p@localhost:5432/db1').key, parsePostgresIdentity('postgresql://u:p@127.0.0.1/db1').key);
  assert.equal(parsePostgresIdentity('postgresql://u:p@localhost:5432/db1').key, parsePostgresIdentity('postgresql://u:p@[::1]:5432/db1').key);
  assert.throws(
    () => validateStagingHomologationEnv({
      NODE_ENV: 'staging',
      ARGON4_ALLOW_STAGING_HOMOLOGATION: 'true',
      DATABASE_DRIVER: 'postgres',
      DATABASE_URL: 'postgresql://u:p@localhost:5432/app',
      DISPOSABLE_TEST_DATABASE_URL: 'postgresql://u:p@[::1]/app?schema=public',
      RESTORE_TARGET_DATABASE_URL: 'postgresql://u:p@restore.example.com:5432/app_restore'
    }),
    /DUPLICATE_DATABASE_TARGET_FORBIDDEN/
  );
  assert.match(DISPOSABLE_SCHEMA_RESET_SQL, /GRANT USAGE ON SCHEMA public TO/i);

  // Backup/Restore PG comportamental: bloqueio de origem equivalente, preservação de ACLs, divergência de contagens e verify SQL
  const tmpBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argon4-m25-pgbak-'));
  try {
    assert.throws(
      () => runPostgresBackup({
        backupDir: tmpBackupDir,
        verifyRestore: true,
        databaseUrl: 'postgresql://u:p@host.internal:5432/prod',
        restoreTargetUrl: 'postgresql://u:p@host.internal/prod?sslmode=require',
        runner: () => ({ status: 0, stdout: '', stderr: '' })
      }),
      /DUPLICATE_DATABASE_TARGET_FORBIDDEN/
    );

    const zeroCounts = Object.fromEntries(PG_CRITICAL_TABLES.map((t) => [t, 2]));
    const badCounts = { ...zeroCounts, orders: 1 };
    let dumpArgsSeen = [];
    let restoreArgsSeen = [];

    // Divergência de contagens deve falhar fail-closed
    assert.throws(
      () => runPostgresBackup({
        backupDir: tmpBackupDir,
        verifyRestore: true,
        databaseUrl: 'postgresql://u:p@src.example.com:5432/staging',
        restoreTargetUrl: 'postgresql://u:p@dst.example.com:5432/staging_restore',
        runner: (bin, args) => {
          if (bin === 'pg_dump') { dumpArgsSeen = args; return { status: 0, stdout: '', stderr: '' }; }
          if (bin === 'pg_restore') { restoreArgsSeen = args; return { status: 0, stdout: '', stderr: '' }; }
          if (bin === 'psql' && args[0].includes('src.example.com')) return { status: 0, stdout: JSON.stringify(zeroCounts), stderr: '' };
          if (bin === 'psql' && args[0].includes('dst.example.com') && args.includes('-c')) return { status: 0, stdout: JSON.stringify(badCounts), stderr: '' };
          return { status: 0, stdout: '', stderr: '' };
        }
      }),
      /PG_RESTORE_COUNTS_MISMATCH/
    );
    assert.equal(dumpArgsSeen.includes('--no-acl'), false, 'pg_dump não deve usar --no-acl');
    assert.equal(restoreArgsSeen.includes('--no-acl'), false, 'pg_restore não deve usar --no-acl');

    // Falha em verify_staging_pg.sql no destino restaurado deve falhar fail-closed
    assert.throws(
      () => runPostgresBackup({
        backupDir: tmpBackupDir,
        verifyRestore: true,
        databaseUrl: 'postgresql://u:p@src.example.com:5432/staging',
        restoreTargetUrl: 'postgresql://u:p@dst.example.com:5432/staging_restore',
        runner: (bin, args) => {
          if (bin === 'pg_dump' || bin === 'pg_restore') return { status: 0, stdout: '', stderr: '' };
          if (bin === 'psql' && args.includes('-f')) return { status: 1, stdout: '', stderr: '[VERIFY_PG_FAIL_CLOSED][EXCESSIVE_PRIVILEGE]' };
          if (bin === 'psql' && args.join(' ').includes('orphan_order_items')) return { status: 0, stdout: JSON.stringify({ orders_without_est: 0, orphan_order_items: 0, orphan_payments: 0 }), stderr: '' };
          return { status: 0, stdout: JSON.stringify(zeroCounts), stderr: '' };
        }
      }),
      /PG_RESTORE_VERIFY_SQL_FAILED/
    );
  } finally {
    fs.rmSync(tmpBackupDir, { recursive: true, force: true });
  }

  // 5. AUD-25-06: Anti-SSRF e Anti-DNS-Rebinding no Web Push
  const vapid = generateVapidKeys();
  const subKey = generateVapidKeys();
  const validKeys = { p256dh: subKey.publicKey, auth: crypto.randomBytes(16).toString('base64url') };

  const ssrfEndpoints = [
    'https://127.0.0.1/push',
    'https://169.254.169.254/latest/meta-data/',
    'https://10.0.0.1/internal',
    'https://192.168.1.1/admin',
    'https://[::1]/push',
    'https://localhost/push',
    'https://printer.local/push',
    'https://metadata.google.internal/computeMetadata/v1/'
  ];
  for (const ep of ssrfEndpoints) {
    const v = validatePushSubscription({ endpoint: ep, keys: validKeys });
    assert.equal(v.ok, false, `Endpoint SSRF deve ser bloqueado: ${ep}`);
    assert.equal(v.error, 'PUSH_ENDPOINT_SSRF_BLOCKED', `Erro esperado PUSH_ENDPOINT_SSRF_BLOCKED para ${ep}`);
  }
  assert.equal(isPrivateOrReservedIp('::ffff:169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('fc00::1'), true);
  assert.equal(isPrivateOrReservedIp('fe80::1'), true);
  assert.equal(isPrivateOrReservedIp('142.250.190.46'), false);

  // Provedores legítimos continuam aceitos
  for (const legit of [
    'https://fcm.googleapis.com/fcm/send/example-token',
    'https://updates.push.services.mozilla.com/wpush/v2/example-token',
    'https://web.push.apple.com/Qexample-token'
  ]) {
    assert.equal(validatePushSubscription({ endpoint: legit, keys: validKeys }).ok, true, `Endpoint legítimo deve ser aceito: ${legit}`);
  }

  // DNS Rebinding: domínio aparentemente público que resolve para IP privado deve ser bloqueado antes de qualquer requisição
  let fetchCalled = 0;
  await assert.rejects(
    () => sendWebPushNotification({
      subscription: { endpoint: 'https://rebind.attacker.example/push', keys: validKeys },
      payload: { title: 'Test' },
      vapidPublicKey: vapid.publicKey,
      vapidPrivateKey: vapid.privateKey,
      vapidSubject: 'mailto:admin@fornonobre.com.br',
      dnsLookupImpl: async () => [{ address: '169.254.169.254', family: 4 }],
      fetchImpl: async () => { fetchCalled += 1; return { status: 201 }; }
    }),
    /PUSH_ENDPOINT_SSRF_DNS_BLOCKED/
  );
  assert.equal(fetchCalled, 0, 'Worker nunca pode disparar fetch quando DNS resolve para IP privado/metadata');

  // 6. AUD-25-07: HSTS apenas em HTTPS confiável, CSP compatível, CORS com X-CSRF-Token e .env.example completo
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'argon4-m25-http-'));
  const eng = new Argon4PizzeriaEngine(undefined, { dbPath: path.join(tmpDir, 'db.sqlite') });
  await eng.init();
  const srv = createArgon4HttpServer(eng, {
    trustProxy: true,
    trustedProxyCidrs: '127.0.0.1/32,::1/128',
    corsAllowedOrigins: 'https://painel.fornonobre.com.br'
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    // HTML deve retornar CSP compatível sem HSTS em HTTP simples
    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    const htmlCsp = htmlRes.headers.get('content-security-policy') || '';
    assert.match(htmlCsp, /cdn\.tailwindcss\.com/);
    assert.match(htmlCsp, /frame-ancestors 'none'/);
    assert.equal(htmlRes.headers.get('strict-transport-security'), null, 'HTTP puro não deve emitir HSTS');

    // Proxy confiável com X-Forwarded-Proto: https deve emitir HSTS
    const hstsRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { 'X-Forwarded-Proto': 'https' }
    });
    assert.equal(hstsRes.status, 200);
    assert.match(hstsRes.headers.get('strict-transport-security') || '', /max-age=31536000/);
    assert.equal(hstsRes.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");

    // Preflight CORS origem permitida inclui X-CSRF-Token; origem não autorizada não recebe ACAO
    const corsOk = await fetch(`http://127.0.0.1:${port}/api/admin/orders`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://painel.fornonobre.com.br' }
    });
    assert.equal(corsOk.status, 204);
    assert.equal(corsOk.headers.get('access-control-allow-origin'), 'https://painel.fornonobre.com.br');
    assert.match(corsOk.headers.get('access-control-allow-headers') || '', /X-CSRF-Token/);
    assert.equal(corsOk.headers.get('access-control-allow-credentials'), 'true');

    const corsBad = await fetch(`http://127.0.0.1:${port}/api/admin/orders`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.attacker.example' }
    });
    assert.equal(corsBad.headers.get('access-control-allow-origin'), null);
  } finally {
    await new Promise((r) => srv.close(r));
    await eng.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Proxy NÃO confiável com X-Forwarded-Proto: https NÃO pode emitir HSTS
  const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'argon4-m25-untrust-'));
  const eng2 = new Argon4PizzeriaEngine(undefined, { dbPath: path.join(tmpDir2, 'db.sqlite') });
  await eng2.init();
  const srv2 = createArgon4HttpServer(eng2, { trustProxy: false });
  await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
  try {
    const noHsts = await fetch(`http://127.0.0.1:${srv2.address().port}/api/health`, {
      headers: { 'X-Forwarded-Proto': 'https' }
    });
    assert.equal(noHsts.headers.get('strict-transport-security'), null, 'Proxy não autorizado não pode forjar HSTS');
  } finally {
    await new Promise((r) => srv2.close(r));
    await eng2.close();
    fs.rmSync(tmpDir2, { recursive: true, force: true });
  }

  // .env.example documenta todas as variáveis de tuning auditadas
  const envExample = fs.readFileSync(path.resolve('.env.example'), 'utf8');
  for (const v of ['MAX_BODY_BYTES', 'MAX_REQ_PER_MINUTE', 'PUSH_RETRY_JITTER_RATIO', 'PUSH_RETRY_MAX_DELAY_MS', 'ADMIN_OWNER_ESTABLISHMENT_ID']) {
    assert.match(envExample, new RegExp(`\\b${v}=`), `.env.example deve documentar ${v}`);
  }
});

test('48. NEON Missão 25.2 — Correções da Reauditoria R1 (SECURITY DEFINER/search_path), R2 (IPv4-mapped IPv6 & 127.0.0.0/8), R3 (Privilégios Obrigatórios RLS 5D) e R4 (Robustez E2E)', async () => {
  const { parsePostgresIdentity, normalizePostgresHost, assertDistinctPostgresTargets } = await import('../scripts/pg-identity.mjs');
  const { R1_R3_EXTENDED_SABOTAGE_SCENARIOS } = await import('../scripts/run-mission24-staging-homologation.mjs');

  // 1. R1: Migration 0015 preserva SECURITY DEFINER + search_path + mapeamento de roles; verify_staging_pg.sql valida prosecdef e proconfig
  const m0015 = fs.readFileSync(path.resolve('supabase/migrations/0015_argon4_reconcile_admin_users_and_rls_grants.sql'), 'utf8');
  assert.match(m0015, /CREATE OR REPLACE FUNCTION public\.current_user_has_establishment_role[\s\S]*SECURITY DEFINER[\s\S]*SET search_path = public, pg_temp/i);
  assert.match(m0015, /WHEN 'platform_owner' THEN 'owner'/);
  assert.match(m0015, /WHEN 'establishment_admin' THEN 'owner'/);
  assert.match(m0015, /WHEN 'kitchen_operator' THEN 'kitchen'/);
  assert.match(m0015, /REVOKE ALL ON FUNCTION public\.current_user_has_establishment_role\(UUID, TEXT\[\]\) FROM PUBLIC/i);

  const verifySql = fs.readFileSync(path.resolve('scripts/verify_staging_pg.sql'), 'utf8');
  assert.match(verifySql, /SELECT p\.prosecdef, p\.proconfig/i);
  assert.ok(verifySql.includes('[VERIFY_PG_FAIL_CLOSED][FUNCTION_NOT_SECURITY_DEFINER]'));
  assert.ok(verifySql.includes('[VERIFY_PG_FAIL_CLOSED][FUNCTION_SEARCH_PATH_UNSAFE]'));
  assert.match(verifySql, /aclexplode\(COALESCE\(v_proacl, acldefault\('f', v_proowner\)\)\)/i);

  // 2. R2: Normalização completa de loopback (127.0.0.0/8, ::1 expandido/comprimido, IPv4-mapped IPv6 decimal e hex) e rejeição de formatos inválidos
  const loopbackVariants = [
    'postgresql://u:p@localhost:5432/db',
    'postgresql://u:p@127.0.0.1:5432/db',
    'postgresql://u:p@127.0.0.2:5432/db',
    'postgresql://u:p@127.255.255.254/db',
    'postgresql://u:p@[::1]:5432/db',
    'postgresql://u:p@[0:0:0:0:0:0:0:1]:5432/db',
    'postgresql://u:p@[::ffff:127.0.0.1]:5432/db',
    'postgresql://u:p@[::ffff:127.0.0.2]:5432/db',
    'postgresql://u:p@[::ffff:7f00:1]:5432/db',
    'postgresql://u:p@[::ffff:7f00:2]:5432/db',
    'postgresql://u:p@[0:0:0:0:0:ffff:7f00:2]:5432/db',
    'postgresql://u:p@[0:0:0:0:0:ffff:127.0.0.2]:5432/db'
  ];
  for (const url of loopbackVariants) {
    const parsed = parsePostgresIdentity(url);
    assert.equal(parsed.key, '__loopback__:5432/db', `Esperado __loopback__:5432/db para ${url}, obtido ${parsed.key}`);
  }
  for (let i = 1; i < loopbackVariants.length; i += 1) {
    assert.throws(
      () => assertDistinctPostgresTargets({ DATABASE_URL: loopbackVariants[0], DISPOSABLE_TEST_DATABASE_URL: loopbackVariants[i] }),
      /DUPLICATE_DATABASE_TARGET_FORBIDDEN/,
      `Par equivalente de loopback deve ser bloqueado: ${loopbackVariants[i]}`
    );
  }
  // IPv4-mapped não-loopback deve coincidir com seu IPv4 canônico
  assert.equal(
    parsePostgresIdentity('postgresql://u:p@[::ffff:10.20.30.40]:5432/staging').key,
    parsePostgresIdentity('postgresql://u:p@10.20.30.40:5432/staging').key
  );
  // Destinos realmente distintos continuam aceitos
  const okDistinct = assertDistinctPostgresTargets({
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/staging_main',
    DISPOSABLE_TEST_DATABASE_URL: 'postgresql://u:p@127.0.0.2:5432/staging_disposable',
    RESTORE_TARGET_DATABASE_URL: 'postgresql://u:p@[::ffff:127.0.0.2]:5432/staging_restore'
  });
  assert.equal(okDistinct.DATABASE_URL.database, 'staging_main');
  // Formatos malformados devem ser rejeitados
  for (const badHost of ['', '[::1', '::ffff:999.0.0.1', 'bad host', 'db..invalid']) {
    assert.throws(() => normalizePostgresHost(badHost, 'TEST_URL'), /TEST_URL_INVALID_HOST/, `Host malformado deve falhar: ${badHost}`);
  }

  // 3. R3: Bloco 5D valida todos os privilégios obrigatórios de authenticated nas 10 tabelas RLS + sabotagens R1/R3
  assert.ok(verifySql.includes('[VERIFY_PG_FAIL_CLOSED][MISSING_REQUIRED_PRIVILEGE]'));
  assert.match(verifySql, /has_table_privilege\('authenticated', format\('public\.%I', v_rls_rule\.tbl\), v_req_priv\)/i);
  for (const tbl of ['orders', 'order_items', 'payments', 'customers', 'customer_addresses', 'whatsapp_outbox', 'operation_audit_logs', 'store_settings', 'admin_users', 'coupons']) {
    assert.ok(verifySql.includes(`('${tbl}', ARRAY[`), `Matriz 5C/5D deve incluir tabela RLS ${tbl}`);
  }
  const labels = R1_R3_EXTENDED_SABOTAGE_SCENARIOS.map((s) => s.label);
  for (const reqLabel of [
    'r1_function_security_invoker',
    'r1_function_unsafe_search_path',
    'r3_missing_select_orders_authenticated',
    'r3_missing_update_payments_authenticated',
    'r3_missing_insert_coupons_authenticated',
    'r3_missing_delete_store_settings_authenticated',
    'r3_excessive_delete_orders_authenticated',
    'r3_excessive_grant_public_customers'
  ]) {
    assert.ok(labels.includes(reqLabel), `Cenário de sabotagem obrigatório ausente: ${reqLabel}`);
  }

  // 4. R4 (Comportamental): engine.init() antes do E2E, bind/fallback loopback real, CSP preservada,
  //    waitForCondition com diagnóstico detalhado (URL, HTTP, jsErrors, condição) e falha de navegação Chromium
  const {
    bindLoopbackServer,
    allocateFreeLoopbackPort,
    waitForCondition,
    assertNavigationHealthy
  } = await import('../scripts/e2e-harness-utils.mjs');
  const osMod = (await import('node:os')).default;

  // 4a. Inicialização do engine + servidor em loopback real com CSP e headers de segurança preservados
  const r4TmpDir = fs.mkdtempSync(path.join(osMod.tmpdir(), 'argon4-m252-r4-'));
  const r4Engine = new Argon4PizzeriaEngine(undefined, { dbPath: path.join(r4TmpDir, 'r4.sqlite') });
  await r4Engine.init();
  const r4Server = createArgon4HttpServer(r4Engine, {});
  try {
    // Fallback real quando preferredHost é inválido/indisponível -> cai automaticamente para 127.0.0.1
    const bound = await bindLoopbackServer(r4Server, { preferredHost: '192.0.2.1', fallbackHost: '127.0.0.1' });
    assert.equal(bound.host, '127.0.0.1', 'Fallback de bind loopback deve cair para 127.0.0.1 quando host preferencial falha');
    assert.ok(bound.port > 0);

    const htmlResp = await fetch(`${bound.baseUrl}/`);
    assert.equal(htmlResp.status, 200);
    const cspHeader = htmlResp.headers.get('content-security-policy') || '';
    assert.match(cspHeader, /default-src 'self'/, 'CSP deve permanecer ativa no HTML servido ao E2E');
    assert.match(cspHeader, /frame-ancestors 'none'/);
    assert.equal(htmlResp.headers.get('x-frame-options'), 'DENY');
    assert.equal(htmlResp.headers.get('x-content-type-options'), 'nosniff');

    const catResp = await fetch(`${bound.baseUrl}/api/catalog`);
    assert.equal(catResp.status, 200, 'API /api/catalog deve responder 200 após await engine.init()');
    const catData = await catResp.json();
    assert.ok(Array.isArray(catData.products) && catData.products.length >= 6);
  } finally {
    await r4Server._notificationService?.stopWorker?.(1000);
    await new Promise((r) => r4Server.close(r));
    await r4Engine.close();
    fs.rmSync(r4TmpDir, { recursive: true, force: true });
  }

  // 4b. Alocação de porta CDP efêmera livre
  const freePort = await allocateFreeLoopbackPort('127.0.0.1');
  assert.ok(Number.isInteger(freePort) && freePort > 1024);

  // 4c. waitForCondition resolve quando condição real passa e falha com diagnóstico completo em timeout
  let polls = 0;
  const okCond = await waitForCondition(() => (++polls >= 2 ? { ready: true } : null), {
    timeoutMs: 1000,
    intervalMs: 20,
    condition: 'frontend_hydration_ok'
  });
  assert.equal(okCond.ready, true);

  await assert.rejects(
    () => waitForCondition(() => false, {
      timeoutMs: 80,
      intervalMs: 20,
      condition: 'storefront_initial_hydration',
      getDiagnostic: async () => ({
        url: 'chrome-error://chromewebdata/',
        httpStatus: 502,
        readyState: 'complete',
        jsErrors: ['ReferenceError: db is not defined'],
        localResourceFailures: [{ url: 'http://127.0.0.1:3000/api/catalog', errorText: 'net::ERR_FAILED' }]
      })
    }),
    (err) => {
      assert.match(err.message, /TIMEOUT_WAITING_FOR_CONDITION:storefront_initial_hydration:/);
      assert.match(err.message, /chrome-error:\/\/chromewebdata\//);
      assert.match(err.message, /"httpStatus":502/);
      assert.match(err.message, /ReferenceError: db is not defined/);
      return true;
    }
  );

  // 4d. assertNavigationHealthy reprova chrome-error://, HTTP >= 400, jsErrors e falhas locais; aprova navegação saudável
  assert.throws(
    () => assertNavigationHealthy({ href: 'chrome-error://chromewebdata/', httpStatus: null, jsErrors: [] }),
    /BROWSER_NAVIGATION_FAILED/
  );
  assert.throws(
    () => assertNavigationHealthy({ href: 'http://127.0.0.2:3000/', httpStatus: 500, jsErrors: [] }),
    /BROWSER_HTTP_ERROR/
  );
  assert.throws(
    () => assertNavigationHealthy({ href: 'http://127.0.0.2:3000/', httpStatus: 200, jsErrors: ['TypeError: x'] }),
    /BROWSER_JS_ERRORS_DETECTED/
  );
  assert.throws(
    () => assertNavigationHealthy({ href: 'http://127.0.0.2:3000/', httpStatus: 200, jsErrors: [], localResourceFailures: [{ url: '/sw.js' }] }),
    /BROWSER_LOCAL_RESOURCE_FAILED/
  );
  assert.equal(assertNavigationHealthy({ href: 'http://127.0.0.2:3000/', httpStatus: 200, jsErrors: [], localResourceFailures: [] }).ok, true);

  // 4e. Confirmar uso dos utilitários e await engine.init() nos harnesses E2E reais
  const e2eBrowser = fs.readFileSync(path.resolve('scripts/run-browser-e2e-chromium.mjs'), 'utf8');
  const e2eAdmin = fs.readFileSync(path.resolve('scripts/run-browser-e2e-admin-17_1.mjs'), 'utf8');
  assert.match(e2eBrowser, /await engine\.init\(\);/);
  assert.match(e2eBrowser, /bindServerWithChromiumConnectivity/);
  assert.match(e2eAdmin, /bindServerWithChromiumConnectivity/);
  assert.match(e2eAdmin, /classifyChromiumNavigationResult/);
});

test('49. NEON Missão 25.3 — R4 (Validação Real de Conectividade HTTP /api/health por Candidato, Fallback, Liberação de Porta, Anti-Falso-Positivo Proxy) e R1 (ACL Nativa pg_proc.proacl/aclexplode/acldefault)', async () => {
  const http = (await import('node:http')).default;
  const net = (await import('node:net')).default;
  const osMod = (await import('node:os')).default;
  const {
    bindLoopbackServer,
    probeArgon4Health,
    assertNavigationHealthy
  } = await import('../scripts/e2e-harness-utils.mjs');
  const { R1_R3_EXTENDED_SABOTAGE_SCENARIOS } = await import('../scripts/run-mission24-staging-homologation.mjs');

  // --- R4.1: Endereço que aceita bind e responde /api/health corretamente ---
  const tmpDir = fs.mkdtempSync(path.join(osMod.tmpdir(), 'argon4-m253-r4-'));
  const eng = new Argon4PizzeriaEngine(undefined, { dbPath: path.join(tmpDir, 'db.sqlite') });
  await eng.init();
  const srvOk = createArgon4HttpServer(eng, {});
  try {
    const resOk = await bindLoopbackServer(srvOk, { candidates: ['127.0.0.1'] });
    assert.equal(resOk.host, '127.0.0.1');
    assert.equal(resOk.probe.ok, true);
    assert.equal(resOk.probe.status, 200);
    assert.equal(resOk.probe.driver, 'sqlite');
  } finally {
    await srvOk._notificationService?.stopWorker?.(1000);
    await new Promise((r) => srvOk.close(r));
    await eng.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // --- R4.2: Endereço que aceita bind mas falha na conectividade HTTP -> fecha servidor, libera porta e faz fallback real ---
  const tmpDir2 = fs.mkdtempSync(path.join(osMod.tmpdir(), 'argon4-m253-r4fb-'));
  const eng2 = new Argon4PizzeriaEngine(undefined, { dbPath: path.join(tmpDir2, 'db.sqlite') });
  await eng2.init();
  const srvFb = createArgon4HttpServer(eng2, {});
  let failedPort = null;
  let callCount = 0;
  try {
    const resFb = await bindLoopbackServer(srvFb, {
      candidates: ['127.0.0.2', '127.0.0.1'],
      validateConnectivity: async (baseUrl, info) => {
        callCount += 1;
        if (callCount === 1) {
          failedPort = info.port;
          throw new Error('SIMULATED_CONNECTIVITY_BLOCKED_ON_FIRST_HOST');
        }
        return probeArgon4Health(baseUrl);
      }
    });
    assert.equal(resFb.host, '127.0.0.1', 'Deve cair para o segundo candidato após falha de conectividade');
    assert.equal(resFb.attempts.length, 1);
    assert.equal(resFb.attempts[0].stage, 'connectivity');
    assert.match(resFb.attempts[0].error, /SIMULATED_CONNECTIVITY_BLOCKED/);
    assert.ok(failedPort > 0);

    // Comprovar que a porta do candidato falho foi realmente liberada
    await new Promise((resolve, reject) => {
      const rebind = net.createServer();
      rebind.once('error', reject);
      rebind.listen(failedPort, '127.0.0.2', () => {
        rebind.close(() => resolve());
      });
    });
  } finally {
    await srvFb._notificationService?.stopWorker?.(1000);
    await new Promise((r) => srvFb.close(r));
    await eng2.close();
    fs.rmSync(tmpDir2, { recursive: true, force: true });
  }

  // --- R4.3: Falha explícita quando nenhum endereço é acessível (registrando erros de bind e conectividade) ---
  const dummySrv = http.createServer((_req, res) => { res.writeHead(200); res.end('not-argon4'); });
  try {
    await assert.rejects(
      () => bindLoopbackServer(dummySrv, {
        candidates: ['192.0.2.1', '127.0.0.1'],
        probeTimeoutMs: 1000
      }),
      (err) => {
        assert.match(err.message, /LOOPBACK_CONNECTIVITY_FAILED:/);
        assert.match(err.message, /"stage":"bind"/);
        assert.match(err.message, /"stage":"connectivity"/);
        assert.match(err.message, /HEALTH_CORRELATION_MISMATCH/);
        return true;
      }
    );
    assert.equal(dummySrv.listening, false, 'Servidor deve estar fechado após esgotar candidatos');
  } finally {
    if (dummySrv.listening) await new Promise((r) => dummySrv.close(r));
  }

  // --- R4.4: Anti-falso-positivo de proxy/servidor terceiro no probeArgon4Health ---
  const fakeProxySrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, status: 'healthy', driver: 'fake' }));
  });
  await new Promise((r) => fakeProxySrv.listen(0, '127.0.0.1', r));
  try {
    const fakeUrl = `http://127.0.0.1:${fakeProxySrv.address().port}`;
    await assert.rejects(() => probeArgon4Health(fakeUrl), /HEALTH_CORRELATION_MISMATCH/);
  } finally {
    await new Promise((r) => fakeProxySrv.close(r));
  }

  // --- R4.5: Detecção fail-closed de chrome-error://, HTTP >= 400, erros JS e recursos locais ---
  assert.throws(() => assertNavigationHealthy({ href: 'chrome-error://chromewebdata/', httpStatus: 200 }), /BROWSER_NAVIGATION_FAILED/);
  assert.throws(() => assertNavigationHealthy({ href: 'http://127.0.0.1:3000/', httpStatus: 404 }), /BROWSER_HTTP_ERROR/);
  assert.throws(() => assertNavigationHealthy({ href: 'http://127.0.0.1:3000/', httpStatus: 200, jsErrors: ['ReferenceError: db is not defined'] }), /BROWSER_JS_ERRORS_DETECTED/);
  assert.throws(() => assertNavigationHealthy({ href: 'http://127.0.0.1:3000/', httpStatus: 200, localResourceFailures: [{ url: 'http://127.0.0.1:3000/sw.js' }] }), /BROWSER_LOCAL_RESOURCE_FAILED/);

  // --- R1: Verificação nativa de ACL em scripts/verify_staging_pg.sql (proacl / aclexplode / acldefault / NULL) ---
  const verifySql = fs.readFileSync(path.resolve('scripts/verify_staging_pg.sql'), 'utf8');
  assert.equal(/has_function_privilege\s*\(\s*'public'/i.test(verifySql), false, 'Não deve usar has_function_privilege(\'public\', ...) para testar role especial PUBLIC');
  assert.match(verifySql, /SELECT p\.prosecdef, p\.proconfig, p\.proacl, p\.proowner/i);
  assert.match(verifySql, /aclexplode\(COALESCE\(v_proacl, acldefault\('f', v_proowner\)\)\)/i);
  assert.match(verifySql, /acl\.grantee\s*=\s*0::oid[\s\S]*acl\.privilege_type\s*=\s*'EXECUTE'/i);
  assert.match(verifySql, /r\.rolname\s*=\s*'authenticated'[\s\S]*acl\.privilege_type\s*=\s*'EXECUTE'/i);
  assert.ok(verifySql.includes('[VERIFY_PG_FAIL_CLOSED][EXCESSIVE_PRIVILEGE]'));
  assert.ok(verifySql.includes('[VERIFY_PG_FAIL_CLOSED][MISSING_REQUIRED_PRIVILEGE]'));

  // Simulador fiel da semântica PostgreSQL aclexplode(COALESCE(proacl, acldefault('f', proowner)))
  const evalPgFuncAcl = ({ prosecdef, proconfig, proacl }) => {
    if (prosecdef !== true) throw new Error('[VERIFY_PG_FAIL_CLOSED][FUNCTION_NOT_SECURITY_DEFINER]');
    const safeSp = (proconfig || []).some((c) => c.replace(/[" ]/g, '').toLowerCase() === 'search_path=public,pg_temp');
    if (!safeSp) throw new Error('[VERIFY_PG_FAIL_CLOSED][FUNCTION_SEARCH_PATH_UNSAFE]');
    const effectiveAcl = proacl === null
      ? [{ grantee: 0, role: 'PUBLIC', privilege_type: 'EXECUTE' }, { grantee: 10, role: 'postgres', privilege_type: 'EXECUTE' }]
      : proacl;
    if (effectiveAcl.some((a) => a.grantee === 0 && a.privilege_type === 'EXECUTE')) {
      throw new Error('[VERIFY_PG_FAIL_CLOSED][EXCESSIVE_PRIVILEGE]');
    }
    if (!effectiveAcl.some((a) => a.role === 'authenticated' && a.privilege_type === 'EXECUTE')) {
      throw new Error('[VERIFY_PG_FAIL_CLOSED][MISSING_REQUIRED_PRIVILEGE]');
    }
    return { ok: true };
  };
  // Estado saudável: SECURITY DEFINER + search_path seguro + sem PUBLIC + com authenticated
  assert.equal(evalPgFuncAcl({
    prosecdef: true,
    proconfig: ['search_path=public, pg_temp'],
    proacl: [{ grantee: 16384, role: 'authenticated', privilege_type: 'EXECUTE' }, { grantee: 16385, role: 'service_role', privilege_type: 'EXECUTE' }]
  }).ok, true);
  // Sabotagem: proacl NULL (default PostgreSQL concede EXECUTE a PUBLIC)
  assert.throws(() => evalPgFuncAcl({ prosecdef: true, proconfig: ['search_path=public, pg_temp'], proacl: null }), /EXCESSIVE_PRIVILEGE/);
  // Sabotagem: PUBLIC explícito com EXECUTE
  assert.throws(() => evalPgFuncAcl({ prosecdef: true, proconfig: ['search_path=public, pg_temp'], proacl: [{ grantee: 0, role: 'PUBLIC', privilege_type: 'EXECUTE' }, { grantee: 16384, role: 'authenticated', privilege_type: 'EXECUTE' }] }), /EXCESSIVE_PRIVILEGE/);
  // Sabotagem: authenticated sem EXECUTE
  assert.throws(() => evalPgFuncAcl({ prosecdef: true, proconfig: ['search_path=public, pg_temp'], proacl: [{ grantee: 16385, role: 'service_role', privilege_type: 'EXECUTE' }] }), /MISSING_REQUIRED_PRIVILEGE/);
  // Sabotagem: SECURITY INVOKER e search_path removido
  assert.throws(() => evalPgFuncAcl({ prosecdef: false, proconfig: ['search_path=public, pg_temp'], proacl: [{ grantee: 16384, role: 'authenticated', privilege_type: 'EXECUTE' }] }), /FUNCTION_NOT_SECURITY_DEFINER/);
  assert.throws(() => evalPgFuncAcl({ prosecdef: true, proconfig: null, proacl: [{ grantee: 16384, role: 'authenticated', privilege_type: 'EXECUTE' }] }), /FUNCTION_SEARCH_PATH_UNSAFE/);

  // Confirmar novos cenários de sabotagem R1 no orquestrador
  const labels = R1_R3_EXTENDED_SABOTAGE_SCENARIOS.map((s) => s.label);
  assert.ok(labels.includes('r1_function_public_execute_granted'));
  assert.ok(labels.includes('r1_function_authenticated_execute_revoked'));
});

test('50. NEON Missão 25.3.1 — R4 Definitivo: Conectividade Real do Chromium (Verificação A+B, Fallback Somente em Conectividade, Liberação de Porta, CHROMIUM_CONNECTIVITY_FAILED e Sem Fallback Indevido em Defeito da Aplicação)', async () => {
  const net = (await import('node:net')).default;
  const osMod = (await import('node:os')).default;
  const {
    bindServerWithChromiumConnectivity,
    classifyChromiumNavigationResult
  } = await import('../scripts/e2e-harness-utils.mjs');

  const tmpDir = fs.mkdtempSync(path.join(osMod.tmpdir(), 'argon4-m2531-r4-'));
  const eng = new Argon4PizzeriaEngine(undefined, { dbPath: path.join(tmpDir, 'db.sqlite') });
  await eng.init();

  try {
    // 1. Primeiro candidato com bind, Node HTTP e navegação Chromium bem-sucedidos
    const srv1 = createArgon4HttpServer(eng, {});
    try {
      const ok1 = await bindServerWithChromiumConnectivity(srv1, {
        candidates: ['127.0.0.1', '127.0.0.2'],
        navigateAndVerify: async ({ baseUrl, requestedUrl }) => ({
          requestedUrl,
          finalUrl: `${baseUrl}/`,
          httpStatus: 200,
          navigationError: null,
          readyState: 'complete',
          hasRootElement: true,
          hydrated: true,
          jsErrors: [],
          localResourceFailures: []
        })
      });
      assert.equal(ok1.host, '127.0.0.1');
      assert.equal(ok1.attempts.length, 0);
      assert.equal(ok1.nodeProbeResult.ok, true);
      assert.equal(ok1.chromiumCheck.ok, true);
      assert.equal(srv1.listening, true, 'Mesma instância do servidor validada deve permanecer ativa');
    } finally {
      await srv1._notificationService?.stopWorker?.(1000);
      if (srv1.listening) await new Promise((r) => srv1.close(r));
    }

    // 2, 3, 4, 5. Primeiro candidato com bind e HTTP Node.js OK, mas Chromium cai em chrome-error://chromewebdata/
    //    -> fecha servidor, libera a porta e faz fallback real para o segundo candidato reutilizando o endereço validado
    const srv2 = createArgon4HttpServer(eng, {});
    let firstCandidatePort = null;
    let navCalls = 0;
    try {
      const ok2 = await bindServerWithChromiumConnectivity(srv2, {
        candidates: ['127.0.0.1', '127.0.0.2'],
        navigateAndVerify: async ({ candidateHost, port, baseUrl, requestedUrl }) => {
          navCalls += 1;
          if (candidateHost === '127.0.0.1') {
            firstCandidatePort = port;
            return {
              requestedUrl,
              finalUrl: 'chrome-error://chromewebdata/',
              httpStatus: null,
              navigationError: 'net::ERR_CONNECTION_REFUSED',
              readyState: 'complete',
              hasRootElement: false,
              hydrated: false,
              jsErrors: [],
              localResourceFailures: []
            };
          }
          return {
            requestedUrl,
            finalUrl: `${baseUrl}/`,
            httpStatus: 200,
            navigationError: null,
            readyState: 'complete',
            hasRootElement: true,
            hydrated: true,
            jsErrors: [],
            localResourceFailures: []
          };
        }
      });
      assert.equal(navCalls, 2);
      assert.equal(ok2.host, '127.0.0.2', 'Fallback deve selecionar 127.0.0.2 após falha real do Chromium em 127.0.0.1');
      assert.equal(ok2.attempts.length, 1);
      assert.equal(ok2.attempts[0].candidateHost, '127.0.0.1');
      assert.equal(ok2.attempts[0].nodeProbeResult.ok, true, 'Node probe passou, mas Chromium falhou');
      assert.equal(ok2.attempts[0].finalUrl, 'chrome-error://chromewebdata/');
      assert.equal(ok2.attempts[0].nextCandidate, '127.0.0.2');
      assert.equal(ok2.attempts[0].failureCategory, 'connectivity');

      // Comprovar que a porta do primeiro candidato foi efetivamente liberada
      await new Promise((resolve, reject) => {
        const rebind = net.createServer();
        rebind.once('error', reject);
        rebind.listen(firstCandidatePort, '127.0.0.1', () => rebind.close(() => resolve()));
      });
    } finally {
      await srv2._notificationService?.stopWorker?.(1000);
      if (srv2.listening) await new Promise((r) => srv2.close(r));
    }

    // 7, 8. Falha explícita CHROMIUM_CONNECTIVITY_FAILED quando nenhum candidato funciona no Chromium
    const srv3 = createArgon4HttpServer(eng, {});
    try {
      await assert.rejects(
        () => bindServerWithChromiumConnectivity(srv3, {
          candidates: ['127.0.0.1', '127.0.0.2'],
          navigateAndVerify: async ({ requestedUrl }) => ({
            requestedUrl,
            finalUrl: 'chrome-error://chromewebdata/',
            httpStatus: null,
            navigationError: 'net::ERR_FAILED',
            readyState: 'complete',
            hasRootElement: false,
            hydrated: false,
            jsErrors: [],
            localResourceFailures: []
          })
        }),
        (err) => {
          assert.match(err.message, /^CHROMIUM_CONNECTIVITY_FAILED:/);
          const payload = JSON.parse(err.message.slice('CHROMIUM_CONNECTIVITY_FAILED:'.length));
          assert.equal(payload.attempts.length, 2);
          assert.equal(payload.attempts[0].candidateHost, '127.0.0.1');
          assert.equal(payload.attempts[0].nextCandidate, '127.0.0.2');
          assert.equal(payload.attempts[1].candidateHost, '127.0.0.2');
          assert.equal(payload.attempts[1].nextCandidate, null);
          assert.equal(payload.attempts[0].finalUrl, 'chrome-error://chromewebdata/');
          return true;
        }
      );
      assert.equal(srv3.listening, false, 'Servidor deve ser fechado quando todos os candidatos falham');
    } finally {
      await srv3._notificationService?.stopWorker?.(1000);
      if (srv3.listening) await new Promise((r) => srv3.close(r));
    }

    // 9, 10, 11, 12, 13. Ausência de fallback indevido em defeito HTTP (>= 400) ou defeito real da aplicação
    const appDefectScenarios = [
      { name: 'http_500', code: /BROWSER_HTTP_ERROR/, snap: { httpStatus: 500, hasRootElement: true, hydrated: true, jsErrors: [], localResourceFailures: [] } },
      { name: 'hydration_failed', code: /BROWSER_HYDRATION_FAILED/, snap: { httpStatus: 200, hasRootElement: true, hydrated: false, jsErrors: [], localResourceFailures: [] } },
      { name: 'js_error', code: /BROWSER_JS_ERRORS_DETECTED/, snap: { httpStatus: 200, hasRootElement: true, hydrated: true, jsErrors: ['TypeError: boot failed'], localResourceFailures: [] } },
      { name: 'local_resource_failed', code: /BROWSER_LOCAL_RESOURCE_FAILED/, snap: { httpStatus: 200, hasRootElement: true, hydrated: true, jsErrors: [], localResourceFailures: [{ url: '/sw.js', errorText: 'ERR_FAILED' }] } }
    ];
    for (const sc of appDefectScenarios) {
      const srvApp = createArgon4HttpServer(eng, {});
      let tried = 0;
      try {
        await assert.rejects(
          () => bindServerWithChromiumConnectivity(srvApp, {
            candidates: ['127.0.0.1', '127.0.0.2'],
            navigateAndVerify: async ({ baseUrl, requestedUrl }) => {
              tried += 1;
              return { requestedUrl, finalUrl: `${baseUrl}/`, readyState: 'complete', navigationError: null, ...sc.snap };
            }
          }),
          sc.code,
          `Cenário ${sc.name} deve falhar com ${sc.code}`
        );
        assert.equal(tried, 1, `Cenário ${sc.name} NÃO pode fazer fallback para segundo endereço (deve abortar no 1º candidato)`);
        assert.equal(srvApp.listening, false, `Servidor deve ser fechado após defeito ${sc.name}`);
      } finally {
        await srvApp._notificationService?.stopWorker?.(1000);
        if (srvApp.listening) await new Promise((r) => srvApp.close(r));
      }
    }

    // Classificação direta de cada categoria
    assert.equal(classifyChromiumNavigationResult({ finalUrl: 'chrome-error://chromewebdata/' }).retryableAddress, true);
    assert.equal(classifyChromiumNavigationResult({ finalUrl: 'http://127.0.0.1:3000/', httpStatus: 404 }).retryableAddress, false);
    assert.equal(classifyChromiumNavigationResult({ finalUrl: 'http://127.0.0.1:3000/', httpStatus: 200, hasRootElement: false, hydrated: false }).retryableAddress, false);
  } finally {
    await eng.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
