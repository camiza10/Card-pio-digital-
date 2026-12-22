import { inboundEvent, matchingAccount } from './domain/whatsappPolicy.mjs';
/**
 * ARGON 4 — SERVIDOR HTTP/REST API BLINDADO (Node.js — Missão 04)
 * Implementa:
 * - Autenticação e Autorização RBAC no Servidor (platform_owner, establishment_admin, kitchen_operator)
 * - Tokens de Sessão Assinados com HMAC-SHA256, Expiração (exp) e Revogação (jti)
 * - Fail-Closed quando configuração de autenticação estiver ausente ou usar segredo padrão inseguro
 * - Isolamento Multi-Estabelecimento (X-Establishment-Id / escopo por tenant)
 * - Proteção contra IDOR/BOLA em pedidos (X-Order-Access-Token timing-safe + TTL de expiração)
 * - Bloqueio de Acesso Direto a Tabelas Protegidas (/rest/v1/*, /api/db/*) e Proteção contra Exposição de service_role
 * - Rate Limiting Proporcional por Rota, Proteção contra Brute Force e Anti-IP-Spoofing (trustProxy=false por padrão)
 * - Webhooks com HMAC-SHA256 em tempo constante, Anti-Replay por Timestamp e Deduplicação Persistente
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { Argon4PizzeriaEngine, constantTimeStringEqual, verifyWhatsAppWebhookSignature } from './domain/argon4Engine.mjs';
import { hashAdminPassword, normalizeAdminEmail, verifyAdminPassword } from './adminPasswordAuth.mjs';
import { OrderNotificationService } from './orderNotificationService.mjs';
import { validatePushSubscription } from './webPushVapid.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../public');

export const FORBIDDEN_INSECURE_SECRETS = new Set([
  '',
  'argon4-admin-secret-token',
  'meta-app-secret-key',
  'argon4-verify-token',
  'substitua_por_token_admin_seguro_64_chars',
  'substitua_por_segredo_sessao_hmac_256',
  '__PREENCHER_TOKEN_ALEATORIO_64_HEX_NO_AMBIENTE__',
  '__PREENCHER_SEGREDO_HMAC_64_HEX_NO_AMBIENTE__',
  '__PREENCHER_APP_SECRET_HMAC_SHA256_NO_BACKEND__',
  '__PREENCHER_VERIFY_TOKEN_WEBHOOK_NO_BACKEND__',
  'admin',
  '123456',
  'password',
  '102030'
]);

const PLACEHOLDER_SECRET_PATTERNS = [
  /^__PREENCHER_[A-Z0-9_]+__$/i,
  /^<[^>]{2,}>$/,
  /^substitua[_-]/i,
  /^changeme/i,
  /^placeholder/i,
  /^your[_-]/i,
  /^example[_-]/i,
  /^senha_ficticia/i
];

export function isSecretConfiguredAndSafe(secretValue, minLength = 12) {
  if (!secretValue || typeof secretValue !== 'string') return false;
  const trimmed = secretValue.trim();
  if (trimmed.length < minLength) return false;
  if (FORBIDDEN_INSECURE_SECRETS.has(trimmed)) return false;
  if (PLACEHOLDER_SECRET_PATTERNS.some((rx) => rx.test(trimmed))) return false;
  return true;
}

export function ipv4ToUint32(ip) {
  if (typeof ip !== 'string' || !net.isIPv4(ip)) return null;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) >>> 0) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

export function ipv6ToBigInt(ip) {
  if (typeof ip !== 'string') return null;
  const clean = ip.trim().toLowerCase();
  if (!clean || clean.includes('%') || !net.isIPv6(clean)) return null;

  let expanded = clean;
  // Converte eventual cauda IPv4 embutida (ex.: ::ffff:192.0.2.128 ou 64:ff9b::192.0.2.1)
  if (expanded.includes('.')) {
    const lastColon = expanded.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4Part = expanded.slice(lastColon + 1);
    const v4Int = ipv4ToUint32(v4Part);
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    expanded = `${expanded.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblParts = expanded.split('::');
  if (dblParts.length > 2) return null;
  let hextets = [];
  if (dblParts.length === 2) {
    const left = dblParts[0] ? dblParts[0].split(':') : [];
    const right = dblParts[1] ? dblParts[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    hextets = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    hextets = expanded.split(':');
    if (hextets.length !== 8) return null;
  }

  let acc = 0n;
  for (const h of hextets) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    acc = (acc << 16n) | BigInt(parseInt(h, 16));
  }
  return acc;
}

const IPV4_MAPPED_PREFIX = 0x00000000000000000000ffff00000000n;
const IPV4_MAPPED_MASK = 0xffffffffffffffffffffffff00000000n;

export function normalizeIpAddress(rawIp) {
  const clean = String(rawIp || '').trim();
  if (!clean) return '';
  if (net.isIPv4(clean)) return clean;
  if (net.isIPv6(clean)) {
    const v6 = ipv6ToBigInt(clean);
    if (v6 !== null && (v6 & IPV4_MAPPED_MASK) === IPV4_MAPPED_PREFIX) {
      const v4Int = Number(v6 & 0xffffffffn);
      return `${(v4Int >>> 24) & 255}.${(v4Int >>> 16) & 255}.${(v4Int >>> 8) & 255}.${v4Int & 255}`;
    }
    return clean.toLowerCase();
  }
  return clean;
}

export function parseCidrRule(entry) {
  const clean = String(entry || '').trim();
  if (!clean) return null;
  const slashParts = clean.split('/');
  if (slashParts.length > 2) return null;
  const rawIp = slashParts[0].trim();
  const rawPrefix = slashParts.length === 2 ? slashParts[1].trim() : undefined;
  if (rawPrefix !== undefined && !/^\d+$/.test(rawPrefix)) return null;

  const isExplicitV6 = net.isIPv6(rawIp);
  const normIp = normalizeIpAddress(rawIp);

  // Regra IPv4 pura
  if (net.isIPv4(rawIp)) {
    const prefix = rawPrefix === undefined ? 32 : Number(rawPrefix);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    const ipInt = ipv4ToUint32(rawIp);
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return { family: 4, network: (ipInt & mask) >>> 0, mask, prefix, canonical: `${rawIp}/${prefix}` };
  }

  // Regra IPv6 (incluindo IPv4-mapped IPv6 como ::ffff:10.0.0.0/104 ou ::ffff:127.0.0.1)
  if (isExplicitV6) {
    const prefix = rawPrefix === undefined ? 128 : Number(rawPrefix);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return null;
    const ipBig = ipv6ToBigInt(rawIp);
    if (ipBig === null) return null;
    const mask = prefix === 0 ? 0n : (((1n << BigInt(prefix)) - 1n) << BigInt(128 - prefix));
    return {
      family: 6,
      network: ipBig & mask,
      mask,
      prefix,
      canonical: net.isIPv4(normIp) && prefix >= 96 ? `${normIp}/${prefix - 96}` : `${rawIp.toLowerCase()}/${prefix}`
    };
  }
  return null;
}

export function isIpInCidr(rawIp, rule) {
  if (!rule || typeof rawIp !== 'string') return false;
  const trimmed = rawIp.trim();
  if (!trimmed || trimmed.includes('%')) return false;
  const norm = normalizeIpAddress(trimmed);
  if (rule.family === 4) {
    if (!net.isIPv4(norm)) return false;
    const ipInt = ipv4ToUint32(norm);
    if (ipInt === null) return false;
    return ((ipInt & rule.mask) >>> 0) === rule.network;
  }
  if (rule.family === 6) {
    let ipBig = null;
    if (net.isIPv6(trimmed)) {
      ipBig = ipv6ToBigInt(trimmed);
    } else if (net.isIPv4(norm)) {
      const ipInt = ipv4ToUint32(norm);
      if (ipInt !== null) ipBig = IPV4_MAPPED_PREFIX | BigInt(ipInt);
    }
    if (ipBig === null) return false;
    return (ipBig & rule.mask) === rule.network;
  }
  return false;
}

export function isIpInTrustedProxyCidrs(rawIp, cidrs = []) {
  const rawList = Array.isArray(cidrs) ? cidrs : String(cidrs || '').split(',');
  const rules = rawList.map((r) => (typeof r === 'string' ? parseCidrRule(r) : r)).filter(Boolean);
  if (rules.length === 0) return false;
  return rules.some((rule) => isIpInCidr(rawIp, rule));
}

export function validateProductionConfig(env = process.env) {
  const isProduction = String(env.NODE_ENV || '').trim().toLowerCase() === 'production';
  const errors = [];
  const warnings = [];

  if (env.META_CONVERSIONS_API_ACCESS_TOKEN && !env.META_CAPI_ACCESS_TOKEN) {
    warnings.push('DEPRECATED_ENV_VAR:META_CONVERSIONS_API_ACCESS_TOKEN (use META_CAPI_ACCESS_TOKEN)');
  }

  if (!isProduction) {
    return { ok: true, isProduction: false, errors, warnings };
  }

  if (!isSecretConfiguredAndSafe(env.ADMIN_API_TOKEN, 32)) {
    errors.push('ADMIN_API_TOKEN_MISSING_OR_INSECURE');
  }
  if (!isSecretConfiguredAndSafe(env.SESSION_SECRET, 32)) {
    errors.push('SESSION_SECRET_MISSING_OR_INSECURE');
  }

  const proxyCheck = validateTrustedProxyConfig({
    trustProxy: String(env.TRUST_PROXY || '').trim().toLowerCase() === 'true',
    trustedProxyCidrs: env.TRUSTED_PROXY_CIDRS || '',
    isProduction: true
  });
  if (!proxyCheck.ok) {
    errors.push(`TRUSTED_PROXY_INVALID:${proxyCheck.reason}`);
  }

  const driver = String(env.DATABASE_DRIVER || 'sqlite').trim().toLowerCase();
  const allowSqliteProd = String(env.ALLOW_SQLITE_IN_PRODUCTION || 'false').trim().toLowerCase() === 'true';
  if (driver === 'sqlite' && !allowSqliteProd) {
    errors.push('SQLITE_DISALLOWED_IN_PRODUCTION');
  }
  if (driver === 'postgres') {
    const dbUrl = String(env.DATABASE_URL || '').trim();
    const validPg = /^postgres(ql)?:\/\/[^:]+:[^@]+@[^:/]+(:\d+)?\/.+/i.test(dbUrl);
    const placeholderPg = /projeto-ficticio-exemplo|senha_ficticia|__PREENCHER_/i.test(dbUrl);
    if (!dbUrl || !validPg || placeholderPg) {
      errors.push('DATABASE_URL_MISSING_OR_PLACEHOLDER');
    }
  }

  const corsRaw = String(env.CORS_ALLOWED_ORIGINS || '').trim();
  if (corsRaw) {
    const origins = corsRaw.split(',').map((o) => o.trim()).filter(Boolean);
    if (origins.includes('*')) {
      errors.push('CORS_WILDCARD_DISALLOWED_IN_PRODUCTION');
    }
  }

  // Validação de integrações opcionais: se preenchidas em produção, não podem ser placeholders
  /** @type {Array<[string,number]>} */
  const optionalSecrets = [
    ['VAPID_PUBLIC_KEY', 16],
    ['VAPID_PRIVATE_KEY', 16],
    ['WHATSAPP_ACCESS_TOKEN', 16],
    ['WHATSAPP_APP_SECRET', 12],
    ['WHATSAPP_VERIFY_TOKEN', 12],
    ['META_CAPI_ACCESS_TOKEN', 16]
  ];
  for (const [key, minLen] of optionalSecrets) {
    const val = env[key];
    if (val !== undefined && String(val).trim() !== '' && !isSecretConfiguredAndSafe(String(val), minLen)) {
      errors.push(`${key}_PLACEHOLDER_OR_INSECURE`);
    }
  }

  return { ok: errors.length === 0, isProduction: true, errors, warnings };
}

export function issueAdminSessionToken({
  sub = 'admin-user',
  role = 'establishment_admin',
  establishment_id = 'est-forno-nobre-001',
  ttlSeconds = 3600,
  jti = `sess-${crypto.randomUUID()}`,
  csrf = null,
  secret
}) {
  if (!isSecretConfiguredAndSafe(secret)) {
    throw new Error('AUTH_CONFIG_MISSING_OR_INSECURE');
  }
  const nowMs = Date.now();
  const payload = {
    sub: String(sub),
    role: String(role),
    establishment_id: String(establishment_id),
    jti: String(jti),
    ...(csrf ? { csrf: String(csrf) } : {}),
    iat: nowMs,
    exp: nowMs + Math.floor(Number(ttlSeconds) * 1000)
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = crypto.createHmac('sha256', secret).update(payloadB64, 'utf8').digest('base64url');
  return `argon4_sess.${payloadB64}.${sigB64}`;
}

/** @param {Set<string>|Map<string,number>} [revokedJtis] */
export function verifyAdminSessionToken(token, secret, revokedJtis = new Set()) {
  if (!isSecretConfiguredAndSafe(secret)) {
    throw new Error('AUTH_CONFIG_MISSING_OR_INSECURE');
  }
  if (!token || typeof token !== 'string' || !token.startsWith('argon4_sess.')) {
    throw new Error('INVALID_ADMIN_TOKEN');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('INVALID_ADMIN_TOKEN');
  }
  const [, payloadB64, providedSigB64] = parts;
  const expectedSigB64 = crypto.createHmac('sha256', secret).update(payloadB64, 'utf8').digest('base64url');
  if (!constantTimeStringEqual(providedSigB64, expectedSigB64)) {
    throw new Error('INVALID_ADMIN_TOKEN');
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    throw new Error('INVALID_ADMIN_TOKEN');
  }
  if (!payload || typeof payload !== 'object' || !payload.role || !payload.exp) {
    throw new Error('INVALID_ADMIN_TOKEN');
  }
  if (!['platform_owner', 'establishment_admin', 'kitchen_operator'].includes(payload.role)) {
    throw new Error('INVALID_ADMIN_TOKEN');
  }
  if (Number(payload.exp) <= Date.now()) {
    throw new Error('ADMIN_TOKEN_EXPIRED');
  }
  if (payload.jti && typeof revokedJtis?.has === "function" && revokedJtis.has(payload.jti)) {
    if (revokedJtis instanceof Map) {
      const expAt = revokedJtis.get(payload.jti);
      if (typeof expAt === "number" && expAt <= Date.now()) {
        revokedJtis.delete(payload.jti);
      } else {
        throw new Error('ADMIN_SESSION_REVOKED');
      }
    } else {
      throw new Error('ADMIN_SESSION_REVOKED');
    }
  }
  return payload;
}

const SAFE_ERROR_MESSAGES = {
  INVALID_MESSAGE_RETRY: 'Mensagem indisponível para reenvio. Confira a configuração, o estado e o limite de tentativas.',
  STORE_CLOSED: 'A pizzaria está fechada para novos pedidos.',
  INVALID_OPENING_HOURS: 'Informe o horário no formato 18:00 às 23:45.',
  INVALID_PIX_CONFIG: 'Pix indisponível. Confira a configuração da chave e do titular.',
  INVALID_STORE_SETTINGS: 'Confira as configurações de funcionamento e entrega.',
  CARD_PAYMENT_DISABLED: 'Pagamento por cartão indisponível.',
  CART_PRICE_CHANGED: 'O total mudou. Confira o carrinho antes de confirmar novamente.',
  INVALID_FLAVOR_SELECTION: 'Confira o sabor escolhido para esta pizza.',
  AUTH_CONFIG_MISSING_OR_INSECURE: 'Configuração de autenticação administrativa ausente ou insegura no servidor (Fail-Closed).',
  UNAUTHORIZED_ADMIN_ACCESS: 'Autenticação administrativa obrigatória.',
  INVALID_ADMIN_TOKEN: 'Token administrativo inválido ou assinatura adulterada.',
  ADMIN_TOKEN_EXPIRED: 'Sessão administrativa expirada. Realize novo login.',
  ADMIN_SESSION_REVOKED: 'Sessão administrativa revogada.',
  INSUFFICIENT_ADMIN_ROLE: 'Permissão insuficiente para executar esta operação administrativa.',
  CROSS_ESTABLISHMENT_ADMIN_FORBIDDEN: 'Acesso negado: este recurso pertence a outro estabelecimento.',
  DIRECT_TABLE_ACCESS_FORBIDDEN: 'Acesso direto às tabelas internas do banco de dados é estritamente proibido.',
  SERVICE_ROLE_CLIENT_EXPOSURE_FORBIDDEN: 'Uso de chave privilegiada service_role a partir de cliente público é proibido.',
  TOO_MANY_AUTH_ATTEMPTS: 'Muitas tentativas de autenticação falharam. Tente novamente mais tarde.',
  RATE_LIMIT_EXCEEDED: 'Limite de requisições excedido para esta rota. Aguarde um instante.',
  IDEMPOTENCY_KEY_REQUIRED: 'Chave de idempotência obrigatória para processar o pedido.',
  IDEMPOTENCY_PAYLOAD_CONFLICT: 'Conflito de idempotência: esta operação já foi enviada com dados diferentes.',
  IDEMPOTENCY_CROSS_CUSTOMER_CONFLICT: 'Conflito de segurança na chave da operação. Inicie uma nova finalização.',
  CROSS_TENANT_ESTABLISHMENT_MISMATCH: 'Operação recusada: produto, cupom ou estabelecimento divergente do cardápio ativo.',
   ESTABLISHMENT_NOT_FOUND: 'Estabelecimento não encontrado.',
  CUSTOMER_NAME_REQUIRED: 'Informe seu nome e sobrenome para concluir o pedido.',
  CUSTOMER_PHONE_INVALID: 'Informe um telefone válido com DDD (10 ou 11 dígitos).',
  EMPTY_ORDER_ITEMS: 'O pedido precisa conter pelo menos 1 item válido.',
  CART_EMPTY: 'O carrinho está vazio.',
  MAX_ORDER_ITEMS_EXCEEDED: 'O pedido excede o limite máximo permitido de itens.',
  INVALID_ITEM_PAYLOAD: 'Formato de item inválido no pedido.',
  INVALID_ITEM_QUANTITY: 'Quantidade inválida. Informe um número inteiro entre 1 e 50.',
  DELIVERY_DISABLED: 'A modalidade de entrega está temporariamente indisponível.',
  PICKUP_DISABLED: 'A modalidade de retirada está temporariamente indisponível.',
  INVALID_FULFILLMENT_TYPE: 'Modalidade de atendimento inválida.',
  DELIVERY_ADDRESS_REQUIRED: 'Preencha Bairro, Rua / Avenida e Número para entrega.',
  UNAUTHORIZED_DELIVERY_NEIGHBORHOOD: 'O bairro informado não está disponível na área de entrega.',
  INVALID_PAYMENT_METHOD: 'Forma de pagamento inválida.',
  PIX_PAYMENT_DISABLED: 'Pagamento via Pix indisponível no momento.',
  CASH_PAYMENT_DISABLED: 'Pagamento em dinheiro indisponível no momento.',
  INVALID_CASH_CHANGE_AMOUNT: 'O valor para troco deve ser maior ou igual ao total do pedido.',
  INVALID_COUPON_CODE: 'Cupom promocional inválido ou inexistente.',
  COUPON_EXPIRED: 'Este cupom promocional já expirou.',
  COUPON_USAGE_LIMIT_REACHED: 'Este cupom atingiu o limite máximo de utilizações.',
  FORBIDDEN_ORDER_ACCESS: 'Acesso não autorizado aos dados deste pedido.',
  ORDER_ACCESS_TOKEN_EXPIRED: 'A credencial de consulta deste pedido expirou.',
  FORBIDDEN_ORDER_MODIFICATION: 'Operação bloqueada: clientes não possuem permissão para modificar ou excluir pedidos registrados.',
  ORDER_NOT_FOUND: 'Pedido não encontrado.',
  INVALID_STATUS_TRANSITION: 'Transição de status inválida para o estágio ou modalidade atual do pedido.',
  CATEGORY_NOT_FOUND: 'Categoria não encontrada.',
  CATEGORY_HAS_ACTIVE_PRODUCTS: 'Não é possível excluir uma categoria com produtos ativos. Desative ou mova os produtos primeiro.',
  PRODUCT_NOT_FOUND: 'Produto não encontrado.',
  INVALID_CATEGORY_NAME: 'Nome da categoria inválido.',
  INVALID_CATEGORY_ORDER: 'Lista de ordenação de categorias inválida.',
  INVALID_PRODUCT_NAME: 'Nome do produto inválido.',
  INVALID_PRODUCT_PRICE: 'Preço do produto inválido (deve ser inteiro em centavos >= 0).',
  INVALID_PIZZA_SIZE_PAYLOAD: 'Dados do tamanho de pizza inválidos.',
  INVALID_FLAVOR_NAME: 'Nome do sabor inválido.',
  INVALID_FLAVOR_PRICES: 'Preços por tamanho do sabor inválidos.',
  INVALID_ADDON_GROUP: 'Grupo de adicional inválido.',
  INVALID_ADDON_PAYLOAD: 'Dados do adicional/borda inválidos.',
  INVALID_MIN_ORDER_CENTS: 'Valor mínimo do pedido inválido.',
  PAYLOAD_TOO_LARGE: 'Os dados enviados excedem o tamanho máximo permitido.',
  INVALID_JSON_PAYLOAD: 'Formato de requisição inválido.',
  INVALID_WEBHOOK_PAYLOAD: 'Estrutura de payload do webhook inválida.',
  WEBHOOK_TIMESTAMP_EXPIRED_OR_REPLAY: 'Evento de webhook rejeitado: timestamp fora da janela de tolerância anti-replay.',
  WEBHOOK_SECRET_NOT_CONFIGURED: 'Segredo de validação do webhook não configurado no servidor.',
  INVALID_ADMIN_CREDENTIALS: 'E-mail ou senha administrativos inválidos.',
  ADMIN_AUTH_NOT_CONFIGURED: 'Nenhuma credencial administrativa configurada no servidor.',
  CSRF_TOKEN_INVALID: 'Token CSRF ausente ou inválido para sessão baseada em cookie.',
  CSRF_ORIGIN_MISMATCH: 'Origem da requisição não autorizada para esta sessão administrativa.',
  INVALID_PUSH_SUBSCRIPTION: 'Inscrição Web Push inválida ou endpoint não autorizado.'
};

function mapErrorToHttpResponse(err, correlationId, requestId) {
  const rawMsg = String(err?.message || 'INTERNAL_SERVER_ERROR');
  const code = rawMsg.split(':')[0];

  if (code === 'AUTH_CONFIG_MISSING_OR_INSECURE' || code === 'WEBHOOK_SECRET_NOT_CONFIGURED' || code === 'ADMIN_AUTH_NOT_CONFIGURED') {
    return {
      status: 503,
      body: { error: code, message: SAFE_ERROR_MESSAGES[code], correlation_id: correlationId, request_id: requestId }
    };
  }

  if (code === 'UNAUTHORIZED_ADMIN_ACCESS' || code === 'INVALID_ADMIN_TOKEN' || code === 'ADMIN_TOKEN_EXPIRED' || code === 'ADMIN_SESSION_REVOKED' || code === 'INVALID_ADMIN_CREDENTIALS') {
    return {
      status: 401,
      body: { error: code, message: SAFE_ERROR_MESSAGES[code], correlation_id: correlationId, request_id: requestId }
    };
  }

  if (
    code === 'FORBIDDEN_ORDER_ACCESS' ||
    code === 'ORDER_ACCESS_TOKEN_EXPIRED' ||
    code === 'FORBIDDEN_ORDER_MODIFICATION' ||
    code === 'INSUFFICIENT_ADMIN_ROLE' ||
    code === 'CROSS_ESTABLISHMENT_ADMIN_FORBIDDEN' ||
    code === 'DIRECT_TABLE_ACCESS_FORBIDDEN' ||
    code === 'SERVICE_ROLE_CLIENT_EXPOSURE_FORBIDDEN' ||
    code === 'CSRF_TOKEN_INVALID' ||
    code === 'CSRF_ORIGIN_MISMATCH'
  ) {
    return {
      status: 403,
      body: { error: code, message: SAFE_ERROR_MESSAGES[code], correlation_id: correlationId, request_id: requestId }
    };
  }

  if (code === 'CONCURRENT_STATUS_CONFLICT') {
    return {status:409,body:{error:code,message:'O pedido mudou em outro dispositivo. Atualize a fila.',correlation_id:correlationId,request_id:requestId}};
  }

  if (code === 'IDEMPOTENCY_PAYLOAD_CONFLICT' || code === 'IDEMPOTENCY_CROSS_CUSTOMER_CONFLICT') {
    return {
      status: 409,
      body: { error: code, message: SAFE_ERROR_MESSAGES[code], correlation_id: correlationId, request_id: requestId }
    };
  }

  if (code === 'PAYLOAD_TOO_LARGE') {
    return {
      status: 413,
      body: { error: code, message: SAFE_ERROR_MESSAGES[code], correlation_id: correlationId, request_id: requestId }
    };
  }

  if (code === 'ORDER_NOT_FOUND' || code === 'ESTABLISHMENT_NOT_FOUND') {
    return {
      status: 404,
      body: { error: code, message: SAFE_ERROR_MESSAGES[code], correlation_id: correlationId, request_id: requestId }
    };
  }

  if (code.startsWith('DATABASE_') || code.startsWith('SIMULATED_MID_TRANSACTION') ||
      ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','EPIPE','57P01','57P02','57P03','53300','08006'].includes(err?.code)) {
    return {
      status: 503,
      body: {
        error: 'DATABASE_TRANSACTION_ABORTED',
        message: 'Não foi possível confirmar a operação. Se estava finalizando o pedido, tente novamente sem alterar os dados na mesma aba.',
        correlation_id: correlationId,
        request_id: requestId
      }
    };
  }

  if (
    SAFE_ERROR_MESSAGES[code] ||
    code.startsWith('PRODUCT_UNAVAILABLE') ||
    code.startsWith('FLAVOR_') ||
    code.startsWith('MAX_FLAVORS') ||
    code.startsWith('INVALID_') ||
    code.startsWith('REQUIRED_') ||
    code.startsWith('MIN_ORDER_NOT_MET') ||
    code.startsWith('COUPON_MIN_ORDER_NOT_MET')
  ) {
    return {
      status: 400,
      body: {
        error: code,
        message: SAFE_ERROR_MESSAGES[code] || 'Dados inválidos no pedido. Verifique os itens selecionados e tente novamente.',
        correlation_id: correlationId,
        request_id: requestId
      }
    };
  }

  return {
    status: 500,
    body: {
      error: 'INTERNAL_SERVER_ERROR',
      message: 'Erro interno ao processar a solicitação.',
      correlation_id: correlationId,
      request_id: requestId
    }
  };
}

/** @param {{trustProxy?:boolean,trustedProxyCidrs?:string|string[],isProduction?:boolean}} [options] */
export function validateTrustedProxyConfig({ trustProxy = false, trustedProxyCidrs = [], isProduction = false } = {}) {
  if (!trustProxy) {
    return { ok: true, reason: null, validCidrs: [] };
  }
  const rawList = Array.isArray(trustedProxyCidrs)
    ? trustedProxyCidrs
    : String(trustedProxyCidrs || '').split(',');
  const entries = rawList.map((e) => String(e || '').trim()).filter(Boolean);
  if (isProduction && entries.length === 0) {
    return { ok: false, reason: 'TRUSTED_PROXY_CIDRS_EMPTY_IN_PRODUCTION', validCidrs: [] };
  }
  const validCidrs = [];
  for (const entry of entries) {
    const slashParts = entry.split('/');
    if (slashParts.length > 2) {
      return { ok: false, reason: `INVALID_CIDR_FORMAT:${entry}`, validCidrs: [] };
    }
    const rawIp = slashParts[0].trim();
    const rawPrefix = slashParts.length === 2 ? slashParts[1].trim() : undefined;
    if (rawPrefix !== undefined && !/^\d+$/.test(rawPrefix)) {
      return {
        ok: false,
        reason: net.isIPv4(rawIp) ? `INVALID_IPV4_CIDR:${entry}` : net.isIPv6(rawIp) ? `INVALID_IPV6_CIDR:${entry}` : `INVALID_CIDR_FORMAT:${entry}`,
        validCidrs: []
      };
    }
    const rule = parseCidrRule(entry);
    if (!rule) {
      return {
        ok: false,
        reason: net.isIPv4(rawIp) ? `INVALID_IPV4_CIDR:${entry}` : net.isIPv6(rawIp) ? `INVALID_IPV6_CIDR:${entry}` : `INVALID_CIDR_FORMAT:${entry}`,
        validCidrs: []
      };
    }
    if (rule.family === 4 && rule.prefix < 8) {
      return { ok: false, reason: `OVERLY_PERMISSIVE_IPV4_CIDR:${entry}`, validCidrs: [] };
    }
    if (rule.family === 6 && rule.prefix === 0) {
      return { ok: false, reason: `OVERLY_PERMISSIVE_IPV6_CIDR:${entry}`, validCidrs: [] };
    }
    validCidrs.push(rule.canonical);
  }
  return { ok: true, reason: null, validCidrs };
}

export function createArgon4HttpServer(engine = new Argon4PizzeriaEngine(), config = {}) {
  // Sem fallback para segredos padrão previsíveis: valida se o segredo fornecido é seguro
  const rawAdminToken = config.adminToken !== undefined ? config.adminToken : process.env.ADMIN_API_TOKEN;
  const rawSessionSecret = config.sessionSecret !== undefined ? config.sessionSecret : (process.env.SESSION_SECRET || rawAdminToken);
  const rawWhatsappAppSecret = config.whatsappAppSecret !== undefined ? config.whatsappAppSecret : process.env.WHATSAPP_APP_SECRET;
  const rawWhatsappVerifyToken = config.whatsappVerifyToken !== undefined ? config.whatsappVerifyToken : process.env.WHATSAPP_VERIFY_TOKEN;

  const adminToken = isSecretConfiguredAndSafe(rawAdminToken) ? rawAdminToken.trim() : null;
  const sessionSecret = isSecretConfiguredAndSafe(rawSessionSecret) ? rawSessionSecret.trim() : null;
  const whatsappAppSecret = isSecretConfiguredAndSafe(rawWhatsappAppSecret) ? rawWhatsappAppSecret.trim() : null;
  const whatsappVerifyToken = isSecretConfiguredAndSafe(rawWhatsappVerifyToken) ? rawWhatsappVerifyToken.trim() : null;

  const trustProxy = Boolean(config.trustProxy === true || process.env.TRUST_PROXY === 'true');
  const trustedProxyHops = Math.max(1, Number(config.trustedProxyHops || process.env.TRUSTED_PROXY_HOPS || 1));
  const distributedRateLimit = Boolean(config.distributedRateLimit ?? (process.env.DISTRIBUTED_RATE_LIMIT === 'true'));
  const defaultDevCidrs = process.env.NODE_ENV === 'production' ? [] : ['127.0.0.1/32', '::1/128'];
  const rawTrustedCidrs = config.trustedProxyCidrs !== undefined
    ? (Array.isArray(config.trustedProxyCidrs) ? config.trustedProxyCidrs : String(config.trustedProxyCidrs).split(','))
    : (process.env.TRUSTED_PROXY_CIDRS !== undefined ? String(process.env.TRUSTED_PROXY_CIDRS).split(',') : defaultDevCidrs);

  const parsedTrustedCidrs = rawTrustedCidrs.map(parseCidrRule).filter(Boolean);
  const rateLimitHmacSecret = String(config.rateLimitHmacSecret || process.env.RATE_LIMIT_HMAC_SECRET || sessionSecret || adminToken || "argon4-ephemeral-rl-key");
  let distributedRlOps = 0;

  function deriveRateLimitBucketKey(category, rawIdentifier) {
    const mac = crypto
      .createHmac("sha256", rateLimitHmacSecret)
      .update(`argon4-rl-v1:${category}:${String(rawIdentifier || "")}`, "utf8")
      .digest("hex")
      .slice(0, 32);
    return `rl_v1:${category}:${mac}`;
  }

  function maybePruneDistributedRateLimits() {
    distributedRlOps += 1;
    if (distributedRlOps % 100 === 0 && typeof engine?.dbStore?.pruneDistributedRateLimits === "function") {
      Promise.resolve(engine.dbStore.pruneDistributedRateLimits(500)).catch(() => {});
    }
  }

  function isTrustedProxyIp(ip) {
    if (parsedTrustedCidrs.length === 0) return false;
    return parsedTrustedCidrs.some((rule) => isIpInCidr(ip, rule));
  }
  const webhookToleranceSec = Number(config.webhookToleranceSec || process.env.WHATSAPP_WEBHOOK_TOLERANCE_SECONDS || 300);

  const maxReqPerWindow = Number(config.maxRequestsPerMinute || process.env.MAX_REQ_PER_MINUTE || 5000);
  const maxAuthFailuresPerMinute = Number(config.maxAuthFailuresPerMinute || 8);
  const maxOrderCreationsPerScopePerMinute = Number(config.maxOrderCreationsPerScopePerMinute || 200);
  const maxOrderCreationsPerIpPerMinute = Number(config.maxOrderCreationsPerIpPerMinute || Math.min(maxOrderCreationsPerScopePerMinute * 3, 400));
  const maxAuthFailuresPerSubnetPerMinute = Number(config.maxAuthFailuresPerSubnetPerMinute || Math.max(maxAuthFailuresPerMinute * 3, 24));
  const maxScopeRateLimitEntries = Number(config.maxScopeRateLimitEntries || config.maxRateLimitEntries || 4096);

  const maxRateLimitEntries = Number(config.maxRateLimitEntries || process.env.MAX_RATE_LIMIT_ENTRIES || 4096);
  const maxAuthFailureEntries = Number(config.maxAuthFailureEntries || process.env.MAX_AUTH_FAILURE_ENTRIES || 2048);
  const maxRevokedSessionEntries = Number(config.maxRevokedSessionEntries || process.env.MAX_REVOKED_SESSION_ENTRIES || 2048);
  const maxBodyBytes = Number(config.maxBodyBytes || process.env.MAX_BODY_BYTES || 1_000_000);

  // Map<jti, expTimestampMs> para limpeza por expiração e limite de entradas
  const revokedSessionJtis = new Map();
  const rateLimitBuckets = new Map();
  const scopeRateLimitBuckets = new Map();
  const authFailureBuckets = new Map();
  const authSubnetBuckets = new Map();

  function extractIpSubnet24(ipStr) {
    const clean = String(ipStr || "127.0.0.1").trim();
    const parts = clean.split(".");
    if (parts.length === 4) {
      return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
    }
    return clean.slice(0, 19);
  }
  let bucketOpCounter = 0;

  function pruneBucketMap(map, maxEntries, now = Date.now()) {
    for (const [k, v] of map.entries()) {
      const exp = typeof v === "number" ? v : v?.resetAt;
      if (typeof exp === "number" && now >= exp) {
        map.delete(k);
      }
    }
    while (map.size > maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  async function recordRevokedSession(jti, expMs) {
    if (!jti) return;
    const now = Date.now();
    const validExp = Number.isFinite(Number(expMs)) && Number(expMs) > now ? Number(expMs) : now + 3600_000;
    if (revokedSessionJtis.has(jti)) revokedSessionJtis.delete(jti);
    revokedSessionJtis.set(jti, validExp);
    pruneBucketMap(revokedSessionJtis, maxRevokedSessionEntries, now);
    if (typeof engine?.dbStore?.revokeSessionJti === "function") {
      try {
        await engine.dbStore.revokeSessionJti(jti, validExp, now);
      } catch (dbErr) {
        throw new Error(`DATABASE_SESSION_REVOCATION_FAILED:${dbErr?.message || "DB_UNAVAILABLE"}`);
      }
    }
  }

  async function isJtiRevokedPersistent(jti) {
    if (!jti) return false;
    const now = Date.now();
    if (revokedSessionJtis.has(jti)) {
      const expAt = revokedSessionJtis.get(jti);
      if (typeof expAt === "number" && expAt <= now) {
        revokedSessionJtis.delete(jti);
      } else {
        return true;
      }
    }
    if (typeof engine?.dbStore?.isSessionJtiRevoked === "function") {
      let dbRes;
      try {
        dbRes = await engine.dbStore.isSessionJtiRevoked(jti, now);
      } catch (dbErr) {
        throw new Error(`DATABASE_SESSION_CHECK_FAILED:${dbErr?.message || "DB_UNAVAILABLE"}`);
      }
      if (dbRes?.revoked) {
        revokedSessionJtis.set(jti, Number(dbRes.expires_at_ms || now + 3600_000));
        pruneBucketMap(revokedSessionJtis, maxRevokedSessionEntries, now);
        return true;
      }
    }
    return false;
  }

  function normalizeClientIp(rawIp) {
    const norm = normalizeIpAddress(rawIp || '127.0.0.1');
    return norm || '127.0.0.1';
  }

  function getSocketIp(req) {
    return normalizeClientIp(
      typeof config.socketAddressOverride === 'function'
        ? config.socketAddressOverride(req)
        : (req?.socket?.remoteAddress || '127.0.0.1')
    );
  }

  function resolveClientIp(req) {
    const socketIp = normalizeClientIp(
      typeof config.socketAddressOverride === 'function'
        ? config.socketAddressOverride(req)
        : (req.socket?.remoteAddress || '127.0.0.1')
    );
    if (!trustProxy || !isTrustedProxyIp(socketIp)) {
      // Ignora completamente X-Forwarded-For / X-Real-IP / Forwarded quando trustProxy=false ou origem não está nos CIDRs confiáveis
      return socketIp;
    }
    const rawXff = req.headers['x-forwarded-for'];
    const xff = Array.isArray(rawXff) ? rawXff.join(',') : rawXff;
    if (typeof xff === 'string' && xff.trim() !== '') {
      const parts = xff.split(',').map((p) => normalizeClientIp(p)).filter(Boolean);
      if (parts.length >= trustedProxyHops) {
        const idx = parts.length - trustedProxyHops;
        const candidate = parts[idx];
        if (net.isIP(candidate) > 0) {
          return candidate;
        }
      }
    }
    return socketIp;
  }

  function consumeBucket(map, key, maxLimit, windowMs = 60_000, maxEntries = maxRateLimitEntries) {
    const now = Date.now();
    bucketOpCounter += 1;
    if (bucketOpCounter % 64 === 0 || map.size >= maxEntries) {
      pruneBucketMap(map, maxEntries, now);
    }
    let rec = map.get(key);
    if (!rec || now >= rec.resetAt) {
      rec = { count: 0, resetAt: now + windowMs };
    } else {
      // Reinsere para atualizar ordem LRU/FIFO quando a chave já está ativa
      map.delete(key);
    }
    rec.count += 1;
    map.set(key, rec);
    if (map.size > maxEntries) {
      pruneBucketMap(map, maxEntries, now);
    }
    const remaining = Math.max(0, maxLimit - rec.count);
    const resetSec = Math.max(1, Math.ceil((rec.resetAt - now) / 1000));
    return {
      allowed: rec.count <= maxLimit,
      limit: maxLimit,
      remaining,
      resetSec
    };
  }

  function checkAuthBruteForce(clientIp) {
    const now = Date.now();
    const rec = authFailureBuckets.get(clientIp);
    if (rec && now >= rec.resetAt) {
      authFailureBuckets.delete(clientIp);
    }
    const subnetKey = extractIpSubnet24(clientIp);
    const subRec = authSubnetBuckets.get(subnetKey);
    if (subRec && now >= subRec.resetAt) {
      authSubnetBuckets.delete(subnetKey);
    }
    const activeIpRec = authFailureBuckets.get(clientIp);
    const activeSubRec = authSubnetBuckets.get(subnetKey);
    const ipBlocked = Boolean(activeIpRec && activeIpRec.count >= maxAuthFailuresPerMinute);
    const subBlocked = Boolean(activeSubRec && activeSubRec.count >= maxAuthFailuresPerSubnetPerMinute);
    if (!ipBlocked && !subBlocked) {
      const remIp = activeIpRec ? Math.max(0, maxAuthFailuresPerMinute - activeIpRec.count) : maxAuthFailuresPerMinute;
      return { blocked: false, remaining: remIp, resetSec: 60 };
    }
    const resetAt = Math.max(activeIpRec?.resetAt || 0, activeSubRec?.resetAt || 0, now + 1000);
    const resetSec = Math.max(1, Math.ceil((resetAt - now) / 1000));
    return {
      blocked: true,
      remaining: 0,
      resetSec
    };
  }

  function recordAuthFailure(clientIp) {
    const subnetKey = extractIpSubnet24(clientIp);
    consumeBucket(authSubnetBuckets, subnetKey, maxAuthFailuresPerSubnetPerMinute, 60_000, maxAuthFailureEntries);
    return consumeBucket(authFailureBuckets, clientIp, maxAuthFailuresPerMinute, 60_000, maxAuthFailureEntries);
  }

  function readRawBody(req, limitBytes = maxBodyBytes) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let totalBytes = 0;
      let chunks = [];
      let discarding = false;

      const contentLengthHeader = req.headers?.['content-length'];
      if (contentLengthHeader !== undefined) {
        const declaredLen = Number(contentLengthHeader);
        if (Number.isFinite(declaredLen) && declaredLen > limitBytes) {
          discarding = true;
          chunks = null;
          settled = true;
          // Drena e descarta o restante do stream sem armazenar em memória
          req.on('data', () => {});
          req.on('error', () => {});
          req.resume();
          return reject(new Error('PAYLOAD_TOO_LARGE'));
        }
      }

      function onData(chunk) {
        if (discarding) {
          // Descarta imediatamente sem acumular na memória
          return;
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        totalBytes += buf.byteLength;
        if (totalBytes > limitBytes) {
          discarding = true;
          chunks = null; // Libera buffers acumulados para GC imediato
          if (!settled) {
            settled = true;
            reject(new Error('PAYLOAD_TOO_LARGE'));
          }
          return;
        }
        chunks.push(buf);
      }

      function onEnd() {
        cleanup();
        if (discarding || settled) return;
        settled = true;
        const bodyStr = chunks ? Buffer.concat(chunks, totalBytes).toString('utf8') : '';
        chunks = null;
        resolve(bodyStr);
      }

      function onError(err) {
        cleanup();
        chunks = null;
        if (settled) return;
        settled = true;
        reject(err);
      }

      function cleanup() {
        req.removeListener('data', onData);
        req.removeListener('end', onEnd);
        req.removeListener('error', onError);
      }

      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
    });
  }

  function parseJsonBody(raw) {
    try {
      const parsed = JSON.parse(raw || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('INVALID_JSON_PAYLOAD');
      }
      return parsed;
    } catch {
      throw new Error('INVALID_JSON_PAYLOAD');
    }
  }


  const allowedOrigins = new Set(
    String(config.corsAllowedOrigins ?? process.env.CORS_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
  const HTML_CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://www.googletagmanager.com https://connect.facebook.net",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob:",
    "connect-src 'self' https://www.googletagmanager.com https://www.google-analytics.com https://connect.facebook.net",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "object-src 'none'"
  ].join('; ');

  function isTrustedHttpsRequest(req) {
    if (req?.socket?.encrypted === true) return true;
    const forwardedProtoTrusted =
      trustProxy &&
      isTrustedProxyIp(getSocketIp(req)) &&
      String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
    return Boolean(forwardedProtoTrusted);
  }

  function applyCorsHeaders(req, headers) {
    const origin = req?.headers?.origin;
    if (origin && allowedOrigins.has(origin)) {
      headers["Access-Control-Allow-Origin"] = origin;
      headers["Vary"] = "Origin";
      headers["Access-Control-Allow-Credentials"] = "true";
      headers["Access-Control-Allow-Methods"] = "GET,POST,PUT,PATCH,DELETE,OPTIONS";
      headers["Access-Control-Allow-Headers"] = "Content-Type,Authorization,Idempotency-Key,X-Order-Access-Token,X-Correlation-Id,X-CSRF-Token";
    }
  }

  function sendJson(res, status, data, correlationId = 'corr-srv', requestId = 'req-srv', rateInfo = null) {
    if (res.headersSent || res.writableEnded) {
      return;
    }
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'Cache-Control': 'no-store',
      'X-Correlation-Id': correlationId,
      'X-Request-Id': requestId
    };
    if (isTrustedHttpsRequest(res._argon4Req)) {
      headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
    }
    if (rateInfo) {
      headers['X-RateLimit-Limit'] = String(rateInfo.limit);
      headers['X-RateLimit-Remaining'] = String(rateInfo.remaining);
      headers['X-RateLimit-Reset'] = String(rateInfo.resetSec);
      if (status === 429) {
        headers['Retry-After'] = String(rateInfo.resetSec);
      }
    }
    if (status === 413) {
      headers['Connection'] = 'close';
    }
    applyCorsHeaders(res._argon4Req, headers);
    res.writeHead(status, headers);
    res.end(JSON.stringify(data));
  }

  const adminCookieName = 'argon4_admin_session';
  const adminSessionTtlSeconds = Math.max(300, Number(config.adminSessionTtlSeconds ?? process.env.ADMIN_SESSION_TTL_SECONDS ?? 8 * 3600));
  const notificationService = config.notificationService || new OrderNotificationService(engine, {
    vapidPublicKey: config.vapidPublicKey,
    vapidPrivateKey: config.vapidPrivateKey,
    vapidSubject: config.vapidSubject,
    pushTimeoutMs: config.pushTimeoutMs,
    pushRetryBaseMs: config.pushRetryBaseMs,
    pushMaxAttempts: config.pushMaxAttempts,
    pushWorkerIntervalMs: config.pushWorkerIntervalMs,
    pushWorkerLeaseMs: config.pushWorkerLeaseMs,
    pushWorkerBatchSize: config.pushWorkerBatchSize,
    pushWorkerConcurrency: config.pushWorkerConcurrency,
    pushWorkerRenewIntervalMs: config.pushWorkerRenewIntervalMs,
    pushWorkerShutdownTimeoutMs: config.pushWorkerShutdownTimeoutMs,
    logger: config.notificationLogger,
    workerId: config.workerId,
    autoStartPushWorker: config.autoStartPushWorker,
    pushFetchImpl: config.pushFetchImpl,
    allowLocalHttpPush: config.allowLocalHttpPush
  });

  function parseCookieHeader(cookieHeader) {
    const out = {};
    for (const part of String(cookieHeader || '').split(';')) {
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k) out[k] = decodeURIComponent(v);
    }
    return out;
  }

  function buildSessionCookieHeader(req, tokenValue, maxAgeSeconds) {
    const forwardedProtoTrusted =
      trustProxy &&
      isTrustedProxyIp(getSocketIp(req)) &&
      String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
    const isHttps =
      process.env.NODE_ENV === 'production' ||
      req?.socket?.encrypted === true ||
      forwardedProtoTrusted;
    const attrs = [
      `${adminCookieName}=${encodeURIComponent(tokenValue || '')}`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      `Max-Age=${Math.max(0, Math.floor(Number(maxAgeSeconds) || 0))}`
    ];
    if (isHttps) attrs.push('Secure');
    return attrs.join('; ');
  }

  let _bootstrapPromise = null;
  async function ensureBootstrapAdmins() {
    if (_bootstrapPromise) return _bootstrapPromise;
    _bootstrapPromise = (async () => {
      if (typeof engine?.dbStore?.upsertAdminUser !== 'function') return;
      const list = [];
      if (Array.isArray(config.bootstrapAdminUsers)) {
        for (const u of config.bootstrapAdminUsers) list.push(u);
      }
      const envEmail = normalizeAdminEmail(config.adminOwnerEmail ?? process.env.ADMIN_OWNER_EMAIL ?? '');
      const envPassword = String(config.adminOwnerPassword ?? process.env.ADMIN_OWNER_PASSWORD ?? '').trim();
      const envHash = String(config.adminOwnerPasswordHash ?? process.env.ADMIN_OWNER_PASSWORD_HASH ?? '').trim();
      const envSalt = String(config.adminOwnerPasswordSalt ?? process.env.ADMIN_OWNER_PASSWORD_SALT ?? '').trim();
      if (envEmail && (envPassword || (envHash && envSalt))) {
        list.push({
          id: 'adm-owner-bootstrap',
          establishment_id: String(config.adminOwnerEstablishmentId ?? process.env.ADMIN_OWNER_ESTABLISHMENT_ID ?? engine.state.establishment.id),
          email: envEmail,
          display_name: String(config.adminOwnerName ?? process.env.ADMIN_OWNER_NAME ?? 'Proprietário Forno Nobre'),
          role: String(config.adminOwnerRole ?? process.env.ADMIN_OWNER_ROLE ?? 'establishment_admin'),
          password: envPassword || null,
          password_hash: envHash || null,
          password_salt: envSalt || null
        });
      }
      const nowIso = new Date().toISOString();
      for (const u of list) {
        const email = normalizeAdminEmail(u.email);
        if (!email) continue;
        // Uma nova instância não pode reativar a conta nem restaurar a senha inicial.
        if (config.bootstrapCreateOnly && (await engine.dbStore.getAdminUserByEmail(email))?.user) continue;
        let pHash = u.password_hash;
        let pSalt = u.password_salt;
        if (!pHash || !pSalt) {
          if (!u.password) continue;
          const hashed = hashAdminPassword(u.password);
          pHash = hashed.password_hash;
          pSalt = hashed.password_salt;
        }
        await engine.dbStore.upsertAdminUser({
          id: String(u.id || `adm-${crypto.randomUUID()}`),
          establishment_id: String(u.establishment_id || engine.state.establishment.id),
          email,
          display_name: String(u.display_name || email),
          role: String(u.role || 'establishment_admin'),
          password_hash: pHash,
          password_salt: pSalt,
          is_active: u.is_active !== false,
          created_at: nowIso,
          updated_at: nowIso
        }, {createOnly:config.bootstrapCreateOnly === true});
      }
    })();
    return _bootstrapPromise;
  }

  async function authenticateAdminRequest(req, requiredRoles = ['platform_owner', 'establishment_admin', 'kitchen_operator']) {
    if (!adminToken && !sessionSecret) {
      throw new Error('AUTH_CONFIG_MISSING_OR_INSECURE');
    }
    const authHeader = String(req.headers['authorization'] || '');
    let rawToken = '';
    let authSource = 'bearer';
    if (authHeader.startsWith('Bearer ')) {
      rawToken = authHeader.slice('Bearer '.length).trim();
    } else {
      const cookies = parseCookieHeader(req.headers['cookie']);
      if (cookies[adminCookieName]) {
        rawToken = String(cookies[adminCookieName]).trim();
        authSource = 'cookie';
      }
    }
    if (!rawToken) {
      throw new Error('UNAUTHORIZED_ADMIN_ACCESS');
    }
    if (FORBIDDEN_INSECURE_SECRETS.has(rawToken)) {
      throw new Error('INVALID_ADMIN_TOKEN');
    }

    let authContext = null;
    if (rawToken.startsWith('argon4_sess.')) {
      authContext = verifyAdminSessionToken(rawToken, sessionSecret || adminToken, revokedSessionJtis);
      if (authContext.jti && (await isJtiRevokedPersistent(authContext.jti))) {
        throw new Error('ADMIN_SESSION_REVOKED');
      }
    } else if (authSource === 'bearer' && adminToken && constantTimeStringEqual(rawToken, adminToken)) {
      authContext = {
        sub: 'platform_root_admin',
        role: 'platform_owner',
        establishment_id: '*',
        jti: null
      };
    } else {
      throw new Error('INVALID_ADMIN_TOKEN');
    }

    // Proteção CSRF obrigatória para requisições mutantes autenticadas via Cookie HttpOnly
    if (authSource === 'cookie' && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(req.method || '').toUpperCase())) {
      const reqOrigin = String(req.headers['origin'] || '').trim();
      const reqHost = String(req.headers['host'] || '').trim();
      if (reqOrigin) {
        let originHost = '';
        try {
          originHost = new URL(reqOrigin).host;
        } catch {
          throw new Error('CSRF_ORIGIN_MISMATCH');
        }
        if (originHost !== reqHost && !allowedOrigins.has(reqOrigin)) {
          throw new Error('CSRF_ORIGIN_MISMATCH');
        }
      }
      const providedCsrf = String(req.headers['x-csrf-token'] || '').trim();
      if (!authContext.csrf || !providedCsrf || !constantTimeStringEqual(providedCsrf, String(authContext.csrf))) {
        throw new Error('CSRF_TOKEN_INVALID');
      }
    }

    if (!requiredRoles.includes(authContext.role)) {
      throw new Error('INSUFFICIENT_ADMIN_ROLE');
    }
    authContext._authSource = authSource;
    return authContext;
  }

  const server = http.createServer(async (req, res) => {
    Object.assign(res, {_argon4Req:req});
    if (req.method === "OPTIONS") {
      const h = { "X-Content-Type-Options": "nosniff" };
      applyCorsHeaders(req, h);
      res.writeHead(204, h);
      return res.end();
    }
    const correlationId = String(req.headers['x-correlation-id'] || `corr-${crypto.randomUUID()}`);
    const requestId = `req-${crypto.randomUUID()}`;
    const clientIp = resolveClientIp(req);

    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method;

    // Rate limit global proporcional por IP
    const globalRate = consumeBucket(rateLimitBuckets, `ip:${clientIp}`, maxReqPerWindow, 60_000);
    if (!globalRate.allowed) {
      return sendJson(
        res,
        429,
        { error: 'RATE_LIMIT_EXCEEDED', message: SAFE_ERROR_MESSAGES.RATE_LIMIT_EXCEEDED, correlation_id: correlationId, request_id: requestId },
        correlationId,
        requestId,
        globalRate
      );
    }

    try {
      // 0. Bloquear tentativas de uso de service_role no cliente ou acesso direto a tabelas protegidas
      const apiKeyHeader = String(req.headers['apikey'] || req.headers['x-supabase-service-role'] || '');
      if (apiKeyHeader.includes('service_role') || req.headers['x-supabase-service-role']) {
        throw new Error('SERVICE_ROLE_CLIENT_EXPOSURE_FORBIDDEN');
      }

      if (
        pathname.startsWith('/rest/v1/') ||
        pathname.startsWith('/api/db/') ||
        pathname.startsWith('/api/internal/') ||
        pathname.startsWith('/supabase/')
      ) {
        engine.recordBlockedMutation({ orderIdOrPublicCode: pathname, correlationId, requestId });
        throw new Error('DIRECT_TABLE_ACCESS_FORBIDDEN');
      }

      // 1. Servir Frontend Estático (GET / e arquivos públicos)
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const relFile = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const safePath = path.resolve(PUBLIC_DIR, relFile);
        if (safePath.startsWith(PUBLIC_DIR) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
          const ext = path.extname(safePath).toLowerCase();
          const mimeMap = {
            '.html': 'text/html; charset=utf-8',
            '.mp4': 'video/mp4',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.png': 'image/png',
            '.js': 'application/javascript; charset=utf-8',
            '.css': 'text/css; charset=utf-8'
          };
          const staticHeaders = {
            'Content-Type': mimeMap[ext] || 'application/octet-stream',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Referrer-Policy': 'strict-origin-when-cross-origin',
            'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
            'X-Correlation-Id': correlationId,
            'X-Request-Id': requestId
          };
          if (ext === '.html') {
            staticHeaders['Content-Security-Policy'] = HTML_CONTENT_SECURITY_POLICY;
          }
          if (isTrustedHttpsRequest(req)) {
            staticHeaders['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
          }
          if (relFile === 'sw.js') {
            staticHeaders['Service-Worker-Allowed'] = '/';
            staticHeaders['Cache-Control'] = 'no-cache';
          }
          res.writeHead(200, staticHeaders);
          return fs.createReadStream(safePath).pipe(res);
        }
      }

      const requestedEstId =
        req.headers['x-establishment-id'] ||
        url.searchParams.get('establishment_id') ||
        null;

      // 1.5 GET /api/health — Healthcheck limpo para Docker/Render (sem expor segredos, URLs ou caminhos)
      if (method === "GET" && pathname === "/api/health") {
        if (engine.databaseDriver === 'postgres') {
          try { await engine.dbStore.healthCheck(); }
          catch { return sendJson(res, 503, {ok:false,status:'unavailable'}, correlationId, requestId, globalRate); }
        }
        return sendJson(
          res,
          200,
          {
            ok: true,
            status: "healthy",
            driver: engine.dbStore?.driver || "sqlite",
            timestamp: new Date().toISOString()
          },
          correlationId,
          requestId,
          globalRate
        );
      }

      // 2. GET /api/catalog — Cardápio Público Otimizado por Estabelecimento (Sem expor segredos)
      if (method === 'GET' && pathname === '/api/catalog') {
        await engine.refreshCatalog();
        const tenant = engine.getTenant(requestedEstId ? String(requestedEstId) : null);
        const isSellable = p => !p.is_deleted && p.is_available &&
          tenant.categories.some(c=>c.id===p.category_id && c.is_active) &&
          (!p.is_pizza || (tenant.pizza_sizes.some(s=>s.is_active && s.code===(p.fixed_size_code || 'grande')) &&
            tenant.pizza_flavors.some(f=>f.id===p.default_flavor_id && f.is_available)));
        return sendJson(
          res,
          200,
          {
            establishment: {...tenant.establishment, is_open:engine.isOpen(tenant.establishment)},
            settings: {
              whatsapp_updates_available: Boolean(engine.whatsAppEnabled() && tenant.settings.whatsapp_cloud_enabled &&
                (tenant.settings.whatsapp_phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID) &&
                (engine.whatsappTransport || engine.whatsappAccessToken || process.env.WHATSAPP_ACCESS_TOKEN)),
              pix_enabled: tenant.settings.pix_enabled,
              cash_enabled: tenant.settings.cash_enabled,
              card_on_delivery_enabled: tenant.settings.card_on_delivery_enabled,
              accepted_card_brands: tenant.settings.accepted_card_brands,
              half_pizza_pricing_rule: tenant.settings.half_pizza_pricing_rule,
              delivery_zones: tenant.settings.delivery_zones,
              ga4_measurement_id: tenant.settings.ga4_measurement_id,
              gtm_container_id: tenant.settings.gtm_container_id,
              google_ads_conversion_id: tenant.settings.google_ads_conversion_id,
              meta_pixel_id: tenant.settings.meta_pixel_id,
              require_lgpd_consent: tenant.settings.require_lgpd_consent
            },
            pizza_sizes: tenant.pizza_sizes.filter((s) => s.is_active).sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0)),
            categories: tenant.categories.filter((c) => c.is_active).sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0)),
            promotions: tenant.promotions.filter(p=>p.is_active && (!p.target_product_id ||
              tenant.products.some(item=>item.id===p.target_product_id && isSellable(item)))),
            products: tenant.products.filter(isSellable).sort((a,b)=>(a.sort_order||0)-(b.sort_order||0)),
            pizza_flavors: tenant.pizza_flavors.filter((f) => f.is_available).sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0)),
            product_addons: tenant.product_addons.filter((a) => a.is_available).sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0))
          },
          correlationId,
          requestId,
          globalRate
        );
      }

      // 3. POST /api/cart/calculate — Validação de Preços, Meio-a-Meio, Taxa de Entrega e Cupom no Servidor
      if (method === 'POST' && pathname === '/api/cart/calculate') {
        await engine.refreshCatalog();
        const raw = await readRawBody(req);
        const body = parseJsonBody(raw);
        if (requestedEstId && !body.targetEstablishmentId) {
          body.targetEstablishmentId = String(requestedEstId);
        }
        body.fulfillmentType ??= body.fulfillment_type ?? 'delivery';
        body.couponCode ??= body.coupon_code ?? null;
        body.neighborhood ??= body.address?.neighborhood;
        if (!['pickup','delivery'].includes(body.fulfillmentType)) throw Error('INVALID_FULFILLMENT_TYPE');
        body.strictNeighborhood = body.fulfillmentType !== 'pickup';
        const result = engine.calculateCartTotals(body);
        if (result.applied_coupon) {
          const coupon = engine.getTenant(body.targetEstablishmentId).coupons.find(c => c.id === result.applied_coupon.id);
          const { discount_value, max_discount_cents, min_order_cents, expires_at } = coupon;
          Object.assign(result.applied_coupon, { discount_value, max_discount_cents, min_order_cents, expires_at, is_active: true });
        }
        return sendJson(res, 200, result, correlationId, requestId, globalRate);
      }

      // 4. POST /api/orders — Checkout Transacional Persistente com Idempotência Estrita e Rate Limit compatível com NAT
      if (method === 'POST' && pathname === '/api/orders') {
        const raw = await readRawBody(req);
        const body = parseJsonBody(raw);
        const headerIdemKey = req.headers['idempotency-key'] || req.headers['x-idempotency-key'];
        if (headerIdemKey && !body.idempotency_key) {
          body.idempotency_key = String(headerIdemKey);
        }
        if (requestedEstId) {
          body.target_establishment_id = String(requestedEstId);
        }

        const rawPhoneDigits = String(body?.customer?.phone || '').replace(/\D/g, '');
        const canonicalPhone = rawPhoneDigits.length >= 12 && rawPhoneDigits.startsWith('55')
          ? rawPhoneDigits.slice(2)
          : (rawPhoneDigits.length === 12 && rawPhoneDigits.startsWith('0') ? rawPhoneDigits.slice(1) : rawPhoneDigits);
        const canonicalSession = String(req.headers['x-client-session-id'] || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
        const natScopeKey = canonicalPhone || canonicalSession || 'anon';

        let ipOrderRate;
        let scopeOrderRate;
        if (distributedRateLimit && typeof engine?.dbStore?.consumeDistributedRateLimit === 'function') {
          try {
            ipOrderRate = await engine.dbStore.consumeDistributedRateLimit(deriveRateLimitBucketKey("order_ip", clientIp), maxOrderCreationsPerIpPerMinute, 60_000);
            scopeOrderRate = await engine.dbStore.consumeDistributedRateLimit(deriveRateLimitBucketKey("order_scope", `${clientIp}:${natScopeKey}`), maxOrderCreationsPerScopePerMinute, 60_000);
            maybePruneDistributedRateLimits();
          } catch (rlErr) {
            throw new Error(`DATABASE_RATE_LIMIT_UNAVAILABLE:${rlErr?.message || 'DB_DOWN'}`);
          }
        } else {
          ipOrderRate = consumeBucket(rateLimitBuckets, `order_ip:${clientIp}`, maxOrderCreationsPerIpPerMinute, 60_000, maxRateLimitEntries);
          scopeOrderRate = consumeBucket(scopeRateLimitBuckets, `order:${clientIp}:${natScopeKey}`, maxOrderCreationsPerScopePerMinute, 60_000, maxScopeRateLimitEntries);
        }
        const orderRate = !ipOrderRate.allowed ? ipOrderRate : scopeOrderRate;
        if (!orderRate.allowed) {
          return sendJson(
            res,
            429,
            { error: 'RATE_LIMIT_EXCEEDED', message: SAFE_ERROR_MESSAGES.RATE_LIMIT_EXCEEDED, correlation_id: correlationId, request_id: requestId },
            correlationId,
            requestId,
            orderRate
          );
        }

        if (body.customer && typeof body.customer==='object') {
          body.customer.whatsapp_opt_in = body.customer.whatsapp_opt_in === true;
        }
        if (body.lgpd_consent !== true) {
          body.lgpd_consent = false;
          body.attribution = null;
        }
        body.correlation_id = correlationId;
        body.request_id = requestId;
        if (process.env.NODE_ENV==='production') {
          for (const key of Object.keys(body)) if (key.startsWith('_simulate') || key==='access_token_ttl_ms') delete body[key];
        }
        const result = await engine.createOrder(body);
        if (!result.idempotent_replay && result.order) {
          notificationService.onOrderCommitted(result.order, result.notification_outbox).catch((notifErr) => {
            notificationService._logSafe('error', 'post_commit_notification_dispatch_error', {
              order_id: result.order.id,
              error: notificationService._sanitizeErrorForLog(notifErr)
            });
          });
        }
        return sendJson(res, result.idempotent_replay ? 200 : 201, result, correlationId, requestId, orderRate);
      }

      // 5. Bloquear tentativas de modificação ou exclusão direta de pedidos na rota pública (/api/orders/*)
      if (['PUT', 'PATCH', 'DELETE'].includes(method) && pathname.startsWith('/api/orders')) {
        const targetId = decodeURIComponent(pathname.slice('/api/orders/'.length) || '');
        engine.recordBlockedMutation({ orderIdOrPublicCode: targetId, correlationId, requestId });
        throw new Error('FORBIDDEN_ORDER_MODIFICATION');
      }

      // 6. GET /api/orders/:id — Consulta Isolada de Pedido (Exige X-Order-Access-Token válido e não expirado ou Bearer Admin do próprio estabelecimento)
      if (method === 'GET' && pathname.startsWith('/api/orders/')) {
        const pixQr = pathname.endsWith('/pix-qr');
        const orderIdOrCode = decodeURIComponent(pathname.slice('/api/orders/'.length, pixQr ? -7 : undefined));
        const authHeader = req.headers['authorization'] || '';
        if (!pixQr && authHeader.startsWith('Bearer ')) {
          const authCtx = await authenticateAdminRequest(req, ['platform_owner', 'establishment_admin', 'kitchen_operator']);
          const adminOrder = await engine.getOrderForAdmin(orderIdOrCode, authCtx.establishment_id);
          return sendJson(res, 200, { order: adminOrder, correlation_id: correlationId, request_id: requestId }, correlationId, requestId, globalRate);
        }
        const accessToken =
          req.headers['x-order-access-token'] ||
          (!pixQr && url.searchParams.get('access_token')) ||
          '';
        const customerOrder = await engine.getOrderForCustomer({
          orderIdOrPublicCode: orderIdOrCode,
          accessToken: String(accessToken),
          expectedEstablishmentId: requestedEstId ? String(requestedEstId) : null,
          correlationId,
          requestId
        });
        if (pixQr) {
          const code = customerOrder.pix_details?.copy_paste_code;
          if (customerOrder.status === 'cancelled' || customerOrder.payment_status !== 'awaiting_pix' ||
              customerOrder.payment_method !== 'pix' || !code) {
            return sendJson(res,409,{error:'PIX_UNAVAILABLE'},correlationId,requestId,globalRate);
          }
          const png = await QRCode.toDataURL(code, {errorCorrectionLevel:'M', margin:4, scale:6});
          return sendJson(res,200,{png,code},correlationId,requestId,globalRate);
        }
        return sendJson(res, 200, { order: customerOrder, correlation_id: correlationId, request_id: requestId }, correlationId, requestId, globalRate);
      }

      // 7. POST /api/tracking/events — Registro de Eventos GA4 / GTM / Meta CAPI com Deduplicação
      if (method === 'POST' && pathname === '/api/tracking/events') {
        const raw = await readRawBody(req);
        const body = parseJsonBody(raw);
        if (body.consent_granted !== true) {
          body.consent_granted = false;
          body.payload = {};
        }
        const result = await engine.recordTrackingEvent(body);
        return sendJson(res, 200, result, correlationId, requestId, globalRate);
      }

      // 8. GET /api/webhooks/whatsapp — Verificação do Webhook Meta Cloud API
      if (method === 'GET' && pathname === '/api/webhooks/whatsapp') {
        if (!whatsappVerifyToken) {
          throw new Error('WEBHOOK_SECRET_NOT_CONFIGURED');
        }
        const mode = url.searchParams.get('hub.mode');
        const token = url.searchParams.get('hub.verify_token') || '';
        const challenge = url.searchParams.get('hub.challenge');
        if (mode === 'subscribe' && constantTimeStringEqual(token, whatsappVerifyToken)) {
          res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Correlation-Id': correlationId, 'X-Request-Id': requestId });
          return res.end(challenge || '');
        }
        return sendJson(res, 403, { error: 'WEBHOOK_VERIFICATION_FAILED' }, correlationId, requestId, globalRate);
      }

      // 9. POST /api/webhooks/whatsapp — Recebimento de Status de Entrega do WhatsApp (HMAC SHA-256 + Anti-Replay + Deduplicação)
      if (method === 'POST' && pathname === '/api/webhooks/whatsapp') {
        if (!whatsappAppSecret) {
          throw new Error('WEBHOOK_SECRET_NOT_CONFIGURED');
        }
        const raw = await readRawBody(req);
        const sig = req.headers['x-hub-signature-256'] || '';
        if (!verifyWhatsAppWebhookSignature(raw, sig, whatsappAppSecret)) {
          return sendJson(res, 401, { error: 'INVALID_WEBHOOK_SIGNATURE', correlation_id: correlationId, request_id: requestId }, correlationId, requestId, globalRate);
        }
        const body = parseJsonBody(raw);
        if (!Array.isArray(body.entry)) {
          throw new Error('INVALID_WEBHOOK_PAYLOAD');
        }

        const inbound=[];
        const statuses = [];
        for (const entry of body.entry) {
          if (!Array.isArray(entry?.changes)) throw Error('INVALID_WEBHOOK_PAYLOAD');
          for (const change of entry.changes) {
            const messages = change?.value?.messages ?? [];
            if (!Array.isArray(messages)) throw Error('INVALID_WEBHOOK_PAYLOAD');
            const matches=matchingAccount(entry,change);
            if (matches) {
              for (const message of messages) {
                const event=inboundEvent(message);
                if (event) inbound.push(event);
              }
            }
            if ((process.env.NODE_ENV==='production' || process.env.WHATSAPP_CLOUD_ENABLED==='true') && !matches) continue;
            const updates = change?.value?.statuses ?? [];
            if (!Array.isArray(updates)) throw Error('INVALID_WEBHOOK_PAYLOAD');
            statuses.push(...updates);
          }
        }

        const nowMs = Date.now();
        const results = [];
        let deduplicatedCount = 0;

        for (const event of inbound) {
          if (await engine.dbStore.recordWhatsAppPolicy(event)) results.push({inbound:true});
          else deduplicatedCount++;
        }
        for (const st of statuses) {
          if (!st || typeof st !== 'object' || !st.id || !st.status) {
            throw new Error('INVALID_WEBHOOK_PAYLOAD');
          }
          const eventTsSec = st.timestamp !== undefined ? Number(st.timestamp) : Math.floor(nowMs / 1000);
          if (!Number.isFinite(eventTsSec) || Math.abs(nowMs - eventTsSec * 1000) > webhookToleranceSec * 1000) {
            throw new Error('WEBHOOK_TIMESTAMP_EXPIRED_OR_REPLAY');
          }
          const eventIso = new Date(eventTsSec * 1000).toISOString();
          const dedupKey = crypto.createHash('sha256').update(`${st.id}:${st.status}`, 'utf8').digest('hex');
          const dedupCheck = await engine.dbStore.checkAndRecordWebhookEvent({
            event_dedup_key: dedupKey,
            wa_message_id: String(st.id),
            event_status: String(st.status),
            event_timestamp: eventIso,
            received_at: new Date(nowMs).toISOString()
          });
          if (dedupCheck.deduplicated) {
            deduplicatedCount += 1;
            continue;
          }
          results.push(
            dedupCheck.processed ?? await engine.processWhatsAppStatusWebhook({
              wa_message_id: st.id,
              status: st.status,
              timestamp: eventIso
            })
          );
        }

        return sendJson(
          res,
          200,
          { processed: results.length, deduplicated_count: deduplicatedCount, deduplicated: deduplicatedCount > 0 && results.length === 0, results },
          correlationId,
          requestId,
          globalRate
        );
      }

      // 10. ROTAS DO PAINEL ADMINISTRATIVO E OBSERVABILIDADE (Protegidas por RBAC, Escopo Multi-Tenant e Proteção Brute-Force)
      if (pathname.startsWith('/api/admin/')) {
        let bf;
        if (distributedRateLimit && typeof engine?.dbStore?.checkDistributedRateLimit === 'function') {
          try {
            const nowMs = Date.now();
            const ipChk = await engine.dbStore.checkDistributedRateLimit(deriveRateLimitBucketKey("auth_fail", clientIp));
            const subChk = await engine.dbStore.checkDistributedRateLimit(deriveRateLimitBucketKey("auth_subnet", extractIpSubnet24(clientIp)));
            const ipBlocked = ipChk.count >= maxAuthFailuresPerMinute;
            const subBlocked = subChk.count >= maxAuthFailuresPerSubnetPerMinute;
            if (ipBlocked || subBlocked) {
              const resetAt = Math.max(ipChk.resetAt || 0, subChk.resetAt || 0, nowMs + 1000);
              bf = { blocked: true, remaining: 0, resetSec: Math.max(1, Math.ceil((resetAt - nowMs) / 1000)) };
            } else {
              bf = { blocked: false, remaining: Math.max(0, maxAuthFailuresPerMinute - ipChk.count), resetSec: 60 };
            }
          } catch (rlErr) {
            throw new Error(`DATABASE_RATE_LIMIT_UNAVAILABLE:${rlErr?.message || 'DB_DOWN'}`);
          }
        } else {
          bf = checkAuthBruteForce(clientIp);
        }
        if (bf.blocked) {
          return sendJson(
            res,
            429,
            { error: 'TOO_MANY_AUTH_ATTEMPTS', message: SAFE_ERROR_MESSAGES.TOO_MANY_AUTH_ATTEMPTS, correlation_id: correlationId, request_id: requestId },
            correlationId,
            requestId,
            { limit: maxAuthFailuresPerMinute, remaining: 0, resetSec: bf.resetSec }
          );
        }

        if (method === 'POST' && pathname === '/api/admin/auth/login') {
          if (!sessionSecret && !adminToken) {
            throw new Error('AUTH_CONFIG_MISSING_OR_INSECURE');
          }
          await ensureBootstrapAdmins();
          const raw = await readRawBody(req);
          const body = parseJsonBody(raw);
          const email = normalizeAdminEmail(body.email || body.username || '');
          const password = String(body.password || '');
          const userRes = email && typeof engine?.dbStore?.getAdminUserByEmail === 'function'
            ? await engine.dbStore.getAdminUserByEmail(email)
            : { user: null };
          const user = userRes?.user || null;
          const valid = Boolean(user && user.is_active && verifyAdminPassword(password, user.password_hash, user.password_salt));
          if (!valid) {
            if (distributedRateLimit && typeof engine?.dbStore?.consumeDistributedRateLimit === 'function') {
              await engine.dbStore.consumeDistributedRateLimit(deriveRateLimitBucketKey("auth_subnet", extractIpSubnet24(clientIp)), maxAuthFailuresPerSubnetPerMinute, 60_000);
              await engine.dbStore.consumeDistributedRateLimit(deriveRateLimitBucketKey("auth_fail", clientIp), maxAuthFailuresPerMinute, 60_000);
              maybePruneDistributedRateLimits();
            } else {
              recordAuthFailure(clientIp);
            }
            throw new Error('INVALID_ADMIN_CREDENTIALS');
          }
          const csrfToken = crypto.randomBytes(24).toString('base64url');
          const sessionToken = issueAdminSessionToken({
            sub: user.id,
            role: user.role,
            establishment_id: user.establishment_id,
            ttlSeconds: adminSessionTtlSeconds,
            csrf: csrfToken,
            secret: sessionSecret || adminToken
          });
          if (typeof engine?.dbStore?.touchAdminUserLogin === 'function') {
            await engine.dbStore.touchAdminUserLogin(user.id, new Date().toISOString());
          }
          const expiresAt = new Date(Date.now() + adminSessionTtlSeconds * 1000).toISOString();
          res.setHeader('Set-Cookie', buildSessionCookieHeader(req, sessionToken, adminSessionTtlSeconds));
          return sendJson(
            res,
            200,
            {
              authenticated: true,
              user: {
                id: user.id,
                email: user.email,
                display_name: user.display_name,
                role: user.role,
                establishment_id: user.establishment_id
              },
              csrf_token: csrfToken,
              expires_at: expiresAt,
              correlation_id: correlationId,
              request_id: requestId
            },
            correlationId,
            requestId,
            globalRate
          );
        }

        let authCtx;
        try {
          if (pathname === '/api/admin/observability') {
            authCtx = await authenticateAdminRequest(req, ['platform_owner']);
          } else if (
            pathname === '/api/admin/whatsapp/retry' ||
            pathname === '/api/admin/orders/confirm-payment' ||
            pathname === '/api/admin/catalog' ||
            pathname === '/api/admin/settings' ||
            pathname.startsWith('/api/admin/categories') ||
            pathname.startsWith('/api/admin/products') ||
            pathname.startsWith('/api/admin/pizza-sizes') ||
            pathname.startsWith('/api/admin/pizza-flavors') ||
            pathname.startsWith('/api/admin/addons') ||
            pathname.startsWith('/api/admin/coupons')
          ) {
            authCtx = await authenticateAdminRequest(req, ['platform_owner', 'establishment_admin']);
          } else {
            authCtx = await authenticateAdminRequest(req, ['platform_owner', 'establishment_admin', 'kitchen_operator']);
          }
        } catch (authErr) {
          const code = String(authErr?.message || '');
          // A visita inicial à tela de login consulta a sessão antes de apresentar uma credencial.
          // Mantém o 401, o limite global e o bloqueio de IP/sub-rede já aplicado acima.
          const emptySessionProbe = method === 'GET' && pathname === '/api/admin/auth/me' &&
            code === 'UNAUTHORIZED_ADMIN_ACCESS' && !req.headers.authorization &&
            !parseCookieHeader(req.headers.cookie)[adminCookieName];
          if (!emptySessionProbe && (code === 'UNAUTHORIZED_ADMIN_ACCESS' || code === 'INVALID_ADMIN_TOKEN' || code === 'ADMIN_TOKEN_EXPIRED' || code === 'ADMIN_SESSION_REVOKED')) {
            if (distributedRateLimit && typeof engine?.dbStore?.consumeDistributedRateLimit === 'function') {
              try {
                await engine.dbStore.consumeDistributedRateLimit(deriveRateLimitBucketKey("auth_subnet", extractIpSubnet24(clientIp)), maxAuthFailuresPerSubnetPerMinute, 60_000);
                await engine.dbStore.consumeDistributedRateLimit(deriveRateLimitBucketKey("auth_fail", clientIp), maxAuthFailuresPerMinute, 60_000);
                maybePruneDistributedRateLimits();
              } catch (rlErr) {
                throw new Error(`DATABASE_RATE_LIMIT_UNAVAILABLE:${rlErr?.message || 'DB_DOWN'}`);
              }
            } else {
              recordAuthFailure(clientIp);
            }
          }
          throw authErr;
        }

        if (authCtx.establishment_id && authCtx.establishment_id!=='*' && authCtx.establishment_id!==engine.state.establishment.id &&
          /^\/api\/admin\/(catalog|settings|categories|products|pizza-sizes|pizza-flavors|addons|coupons)(\/|$)/.test(pathname)) {
          throw Error('CROSS_ESTABLISHMENT_ADMIN_FORBIDDEN');
        }
        if (method === 'GET' && pathname === '/api/admin/auth/me') {
          return sendJson(
            res,
            200,
            {
              authenticated: true,
              user: {
                id: authCtx.sub,
                role: authCtx.role,
                establishment_id: authCtx.establishment_id
              },
              csrf_token: authCtx.csrf || null,
              expires_at: authCtx.exp ? new Date(authCtx.exp).toISOString() : null,
              correlation_id: correlationId,
              request_id: requestId
            },
            correlationId,
            requestId,
            globalRate
          );
        }

        if (method === 'POST' && (pathname === '/api/admin/session/logout' || pathname === '/api/admin/auth/logout')) {
          if (authCtx.jti) {
            await recordRevokedSession(authCtx.jti, authCtx.exp);
            notificationService.closeStreamsForSessionJti(authCtx.jti);
          }
          res.setHeader('Set-Cookie', buildSessionCookieHeader(req, '', 0));
          return sendJson(res, 200, { revoked: true, logged_out: true, correlation_id: correlationId, request_id: requestId }, correlationId, requestId, globalRate);
        }

        if (method === 'GET' && pathname === '/api/admin/orders/stream') {
          if (
            authCtx.establishment_id !== '*' &&
            requestedEstId &&
            String(requestedEstId) !== authCtx.establishment_id
          ) {
            throw new Error('CROSS_ESTABLISHMENT_ADMIN_FORBIDDEN');
          }
          const streamEstId = authCtx.establishment_id === '*'
            ? (requestedEstId ? String(requestedEstId) : '*')
            : authCtx.establishment_id;
          const sseHeaders = {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
            'X-Content-Type-Options': 'nosniff',
            'X-Correlation-Id': correlationId,
            'X-Request-Id': requestId
          };
          applyCorsHeaders(req, sseHeaders);
          res.writeHead(200, sseHeaders);
          notificationService.registerSseClient({
            res,
            establishmentId: streamEstId,
            sessionJti: authCtx.jti,
            adminUserId: authCtx.sub
          });
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/push/vapid-public-key') {
          return sendJson(
            res,
            200,
            {
              configured: notificationService.isVapidConfigured(),
              public_key: notificationService.vapidPublicKey
            },
            correlationId,
            requestId,
            globalRate
          );
        }

        if (method === 'POST' && pathname === '/api/admin/push/subscribe') {
          const body = parseJsonBody(await readRawBody(req));
          const check = validatePushSubscription(body, { allowLocalHttp: notificationService.allowLocalHttpPush });
          if (!check.ok) {
            throw new Error(`INVALID_PUSH_SUBSCRIPTION:${check.error}`);
          }
          if (
            authCtx.establishment_id !== '*' &&
            requestedEstId &&
            String(requestedEstId) !== authCtx.establishment_id
          ) {
            throw new Error('CROSS_ESTABLISHMENT_ADMIN_FORBIDDEN');
          }
          const targetEstId = authCtx.establishment_id === '*'
            ? String(requestedEstId || engine.state.establishment.id)
            : authCtx.establishment_id;
          const nowIso = new Date().toISOString();
          const saved = await engine.dbStore.upsertPushSubscription({
            id: `psub-${crypto.randomUUID()}`,
            establishment_id: targetEstId,
            admin_user_id: String(authCtx.sub),
            endpoint: check.subscription.endpoint,
            p256dh: check.subscription.keys.p256dh,
            auth: check.subscription.keys.auth,
            user_agent: String(req.headers['user-agent'] || '').slice(0, 200),
            created_at: nowIso,
            updated_at: nowIso
          });
          return sendJson(
            res,
            201,
            {
              subscribed: true,
              vapid_configured: notificationService.isVapidConfigured(),
              subscription: {
                id: saved.subscription.id,
                establishment_id: saved.subscription.establishment_id,
                endpoint: saved.subscription.endpoint,
                is_active: saved.subscription.is_active
              }
            },
            correlationId,
            requestId,
            globalRate
          );
        }

        if ((method === 'DELETE' || method === 'POST') && pathname === '/api/admin/push/unsubscribe') {
          const body = parseJsonBody(await readRawBody(req));
          const endpoint = String(body.endpoint || '').trim();
          if (!endpoint) {
            throw new Error('INVALID_PUSH_SUBSCRIPTION:ENDPOINT_REQUIRED');
          }
          const resDeact = await engine.dbStore.deactivatePushSubscription({
            endpoint,
            establishment_id: authCtx.establishment_id,
            now_iso: new Date().toISOString()
          });
          return sendJson(res, 200, { unsubscribed: true, updated: resDeact.updated || 0 }, correlationId, requestId, globalRate);
        }

        if (method === 'GET' && pathname === '/api/admin/notifications/events') {
          const orderIdFilter = url.searchParams.get('order_id') || null;
          const listRes = await engine.dbStore.listNotificationEvents({
            establishment_id: authCtx.establishment_id,
            order_id: orderIdFilter,
            limit: 100
          });
          return sendJson(res, 200, { events: listRes?.events || [] }, correlationId, requestId, globalRate);
        }

        if (method === 'GET' && pathname === '/api/admin/dashboard') {
          await engine._syncFromDatabase();
          const targetEstFilter =
            authCtx.establishment_id === '*'
              ? (requestedEstId ? String(requestedEstId) : null)
              : authCtx.establishment_id;

          if (
            authCtx.establishment_id !== '*' &&
            requestedEstId &&
            String(requestedEstId) !== authCtx.establishment_id
          ) {
            throw new Error('CROSS_ESTABLISHMENT_ADMIN_FORBIDDEN');
          }

          const tenant = engine.getTenant(targetEstFilter || engine.state.establishment.id);
          const filteredOrders = engine.state.orders
            .filter((o) => !targetEstFilter || o.establishment_id === targetEstFilter)
            .map((o) => engine._sanitizeOrderForResponse(o));
          const orderIdsSet = new Set(filteredOrders.map((o) => o.id));

          return sendJson(
            res,
            200,
            {
              orders: filteredOrders,
              whatsapp_messages: engine.state.whatsapp_messages.filter((m) => !targetEstFilter || orderIdsSet.has(m.order_id)),
              tracking_events: authCtx.role==='kitchen_operator' ? [] : engine.state.tracking_events.filter((e) => !targetEstFilter || !e.order_id || orderIdsSet.has(e.order_id)),
              campaign_attributions: authCtx.role==='kitchen_operator' ? [] : engine.state.campaign_attributions.filter((a) => !targetEstFilter || orderIdsSet.has(a.order_id)),
              settings: authCtx.role==='kitchen_operator' ? {} : tenant.settings,
              establishment: {...tenant.establishment,is_open:engine.isOpen(tenant.establishment)}
            },
            correlationId,
            requestId,
            globalRate
          );
        }

        if (method === 'GET' && pathname === '/api/admin/observability') {
          await engine._syncFromDatabase();
          const obs = await engine.getObservabilitySnapshot();
          return sendJson(
            res,
            200,
            {
              ...obs,
              operational: engine.getOperationalObservability(),
              audit_logs: engine.state.audit_logs || []
            },
            correlationId,
            requestId,
            globalRate
          );
        }


        if (method === 'GET' && pathname === '/api/admin/catalog') {
          await engine._syncFromDatabase();
          return sendJson(
            res,
            200,
            {
              establishment: {...engine.state.establishment, is_open:engine.isOpen()},
              promotions: engine.state.promotions,
              settings: engine.state.settings,
              categories: engine.state.categories,
              pizza_sizes: engine.state.pizza_sizes,
              products: engine.state.products.filter((p) => !p.is_deleted),
              pizza_flavors: engine.state.pizza_flavors,
              product_addons: engine.state.product_addons,
              coupons: engine.state.coupons
            },
            correlationId,
            requestId,
            globalRate
          );
        }

        if (method === 'POST' && pathname === '/api/admin/categories') {
          const body = parseJsonBody(await readRawBody(req));
          const category = await engine.saveCategory(body);
          return sendJson(res, 200, { category }, correlationId, requestId, globalRate);
        }

        if (method === 'PATCH' && pathname === '/api/admin/categories/reorder') {
          const body = parseJsonBody(await readRawBody(req));
          const categories = await engine.reorderCategories(body.ordered_ids);
          return sendJson(res, 200, { categories }, correlationId, requestId, globalRate);
        }

        if (method === 'DELETE' && pathname.startsWith('/api/admin/categories/')) {
          const categoryId = decodeURIComponent(pathname.slice('/api/admin/categories/'.length));
          const result = await engine.deleteCategory(categoryId);
          return sendJson(res, 200, result, correlationId, requestId, globalRate);
        }

        if (method === 'POST' && pathname === '/api/admin/products') {
          const body = parseJsonBody(await readRawBody(req));
          const product = await engine.saveProduct(body);
          return sendJson(res, 200, { product }, correlationId, requestId, globalRate);
        }

        if (method === 'DELETE' && pathname.startsWith('/api/admin/products/')) {
          const productId = decodeURIComponent(pathname.slice('/api/admin/products/'.length));
          const result = await engine.deleteProduct(productId);
          return sendJson(res, 200, result, correlationId, requestId, globalRate);
        }

        if (method === 'POST' && pathname === '/api/admin/pizza-sizes') {
          const body = parseJsonBody(await readRawBody(req));
          const pizza_size = await engine.savePizzaSize(body);
          return sendJson(res, 200, { pizza_size }, correlationId, requestId, globalRate);
        }

        if (method === 'POST' && pathname === '/api/admin/pizza-flavors') {
          const body = parseJsonBody(await readRawBody(req));
          const pizza_flavor = await engine.savePizzaFlavor(body);
          return sendJson(res, 200, { pizza_flavor }, correlationId, requestId, globalRate);
        }

        if (method === 'POST' && pathname === '/api/admin/addons') {
          const body = parseJsonBody(await readRawBody(req));
          const addon = await engine.saveProductAddon(body);
          return sendJson(res, 200, { addon }, correlationId, requestId, globalRate);
        }

        if (method === 'POST' && pathname === '/api/admin/coupons') {
          const body = parseJsonBody(await readRawBody(req));
          const coupon = await engine.saveCoupon(body);
          return sendJson(res, 200, { coupon }, correlationId, requestId, globalRate);
        }

        if (method === 'PUT' && pathname === '/api/admin/settings') {
          const body = parseJsonBody(await readRawBody(req));
          const result = await engine._withTxMutex(() => engine.updateStoreSettings(body));
          result.establishment.is_open = engine.isOpen();
          return sendJson(res, 200, result, correlationId, requestId, globalRate);
        }

        if (method === 'PATCH' && pathname === '/api/admin/orders/status') {
          const raw = await readRawBody(req);
          const body = parseJsonBody(raw);
          const result = await engine.updateOrderStatus({
            ...body,
            changedBy: `${authCtx.role}:${authCtx.sub}`,
            adminEstablishmentId: authCtx.establishment_id
          });
          if (result?.order) notificationService.onOrderUpdated(result.order);
          return sendJson(res, 200, result, correlationId, requestId, globalRate);
        }

        if (method === 'POST' && pathname === '/api/admin/whatsapp/retry') {
          const {messageId} = parseJsonBody(await readRawBody(req));
          const result = await engine.retryOrderMessage(messageId,authCtx.establishment_id);
          return sendJson(res,200,result,correlationId,requestId,globalRate);
        }

        if (method === 'POST' && pathname === '/api/admin/orders/confirm-payment') {
          const raw = await readRawBody(req);
          const body = parseJsonBody(raw);
          const result = await engine.confirmOrderPayment({
            ...body,
            adminUser: `${authCtx.role}:${authCtx.sub}`,
            adminEstablishmentId: authCtx.establishment_id
          });
          if (result) notificationService.onOrderUpdated(result);
          return sendJson(res, 200, { order: result }, correlationId, requestId, globalRate);
        }
      }

      return sendJson(res, 404, { error: 'ENDPOINT_NOT_FOUND', message: 'Rota não encontrada.' }, correlationId, requestId, globalRate);
    } catch (err) {
      const mapped = mapErrorToHttpResponse(err, correlationId, requestId);
      return sendJson(res, mapped.status, mapped.body, correlationId, requestId, globalRate);
    }
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  const origClose = server.close.bind(server);
  server.close = (cb) => {
    notificationService.closeAll();
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    return origClose(cb);
  };

  server.on('listening', () => {
    if (notificationService.autoStartPushWorker) {
      notificationService.startWorker();
    }
  });
  const _getSecurityMapsStats = () => ({
    rateLimitBucketsSize: rateLimitBuckets.size,
    scopeRateLimitBucketsSize: scopeRateLimitBuckets.size,
    authFailureBucketsSize: authFailureBuckets.size,
    authSubnetBucketsSize: authSubnetBuckets.size,
    revokedSessionJtisSize: revokedSessionJtis.size,
    maxRateLimitEntries,
    maxScopeRateLimitEntries,
    maxAuthFailureEntries,
    maxRevokedSessionEntries
  });
  const _pruneSecurityMapsNow = (nowMs = Date.now()) => {
    pruneBucketMap(rateLimitBuckets, maxRateLimitEntries, nowMs);
    pruneBucketMap(scopeRateLimitBuckets, maxScopeRateLimitEntries, nowMs);
    pruneBucketMap(authFailureBuckets, maxAuthFailureEntries, nowMs);
    pruneBucketMap(authSubnetBuckets, maxAuthFailureEntries, nowMs);
    pruneBucketMap(revokedSessionJtis, maxRevokedSessionEntries, nowMs);
  };
  const _pruneDistributedRateLimitsNow = async (batchSize = 500, nowMs = Date.now()) => {
    if (typeof engine?.dbStore?.pruneDistributedRateLimits === "function") {
      return engine.dbStore.pruneDistributedRateLimits(batchSize, nowMs);
    }
    return { ok: true, deleted: 0 };
  };
  return Object.assign(server, {
    _notificationService: notificationService, _ensureBootstrapAdmins: ensureBootstrapAdmins,
    _getSecurityMapsStats, _pruneSecurityMapsNow, _pruneDistributedRateLimitsNow
  });
}
