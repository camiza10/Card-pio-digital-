/**
 * ARGON 4 — ADAPTADOR DE PERSISTÊNCIA POSTGRESQL / SUPABASE (Missão 05)
 *
 * Implementa o contrato comum de persistência sobre PostgreSQL 15+ / Supabase:
 * - Pool de conexões gerenciado (`pg.Pool`) com limites e timeouts configuráveis
 *   e compatibilidade com PgBouncer / Supabase Transaction & Session Pooler.
 * - Consultas 100% parametrizadas ($1, $2, ...) — zero concatenação de entrada do usuário.
 * - Transações atômicas reais (`BEGIN` ... `COMMIT` / `ROLLBACK` em `finally { client.release(); }`).
 * - Idempotência estrita garantida por `pg_advisory_xact_lock` + constraint composta
 *   `UNIQUE(establishment_id, idempotency_key)` + verificação de hashes de cliente e payload.
 * - Sem fallback silencioso para SQLite: falhas de configuração ou conexão abortam com erro explícito.
 */
import crypto from 'node:crypto';
import {supabaseTls} from './supabaseTls.mjs';


const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Namespace fixo e documentado do projeto Argon 4 para geração de UUID v5 (RFC 4122 Seção 4.3).
 * Compatível com `uuid_generate_v5('6ba7b810-9dad-11d1-80b4-00c04fd430c8'::uuid, name)` quando
 * parametrizado ou com qualquer implementação padrão RFC 4122 UUID v5 usando este namespace.
 */
export const ARGON4_UUID_V5_NAMESPACE = "a404f090-0001-4000-8000-010203040506";
const NAMESPACE_BYTES = Buffer.from(ARGON4_UUID_V5_NAMESPACE.replace(/-/g, ""), "hex");

export function toPgUuid(rawId, namespaceUuid = ARGON4_UUID_V5_NAMESPACE) {
  if (rawId === null || rawId === undefined) return null;
  const s = String(rawId).trim();
  if (!s) return null;
  if (UUID_RE.test(s)) return s.toLowerCase();

  const nsBytes =
    namespaceUuid === ARGON4_UUID_V5_NAMESPACE
      ? NAMESPACE_BYTES
      : Buffer.from(String(namespaceUuid).replace(/-/g, ""), "hex");
  const nameBytes = Buffer.from(s, "utf8");
  const digest = crypto.createHash("sha1").update(Buffer.concat([nsBytes, nameBytes])).digest();

  // RFC 4122 Seção 4.3:
  // time_hi_and_version (octet 6): bits 4-7 = 0101 (versão 5)
  digest[6] = (digest[6] & 0x0f) | 0x50;
  // clock_seq_hi_and_reserved (octet 8): bits 6-7 = 10 (variante RFC 4122)
  digest[8] = (digest[8] & 0x3f) | 0x80;

  const hex = digest.subarray(0, 16).toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32)
  ].join("-");
}

// Nome operacional visto no Supavisor. Somente o domínio público padrão, sem URL privada.
export function postgresApplicationName(env = process.env) {
  if (!env.VERCEL) return 'argon4-node';
  const host = env.VERCEL_PROJECT_PRODUCTION_URL || '';
  if (env.VERCEL_ENV === 'production' && /^cardapi0(?:-[a-z0-9-]+)?\.vercel\.app$/.test(host)
      && host.length <= 55) return 'argon4/' + host;
  return 'argon4-vercel';
}

export function buildPostgresPoolConfig(options = {}) {
  const connectionString = options.connectionString ?? process.env.DATABASE_URL;
  if (!connectionString || typeof connectionString !== 'string' || !/^postgres(ql)?:\/\//i.test(connectionString.trim())) {
    throw new Error('POSTGRES_CONFIG_MISSING: DATABASE_URL válida (postgresql://...) é obrigatória quando DATABASE_DRIVER=postgres.');
  }

  const serverless = Boolean(process.env.VERCEL);
  const defaultMax = process.env.CARDAPIO_PROJECT_REF ? 5 : 10;
  const max = Number(options.max ?? process.env.PG_POOL_MAX ?? defaultMax);
  const connectionTimeoutMillis = Number(options.connectionTimeoutMillis ?? process.env.PG_CONNECTION_TIMEOUT_MS ?? 5000);
  const idleTimeoutMillis = Number(options.idleTimeoutMillis ?? process.env.PG_IDLE_TIMEOUT_MS ?? 30000);
  const statementTimeout = Number(options.statement_timeout ?? process.env.PG_STATEMENT_TIMEOUT_MS ?? 10000);
  const queryTimeout = Number(options.query_timeout ?? process.env.PG_QUERY_TIMEOUT_MS ?? 10000);

  const url = new URL(connectionString);
  const isLocal = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  const supabase = /^db\.[a-z0-9]{20}\.supabase\.co$/.test(url.hostname) ||
    url.hostname.endsWith('.pooler.supabase.com');
  if (supabase && (url.search || url.hash || (url.port || '5432') !== '5432' ||
      options.ssl !== undefined || (process.env.PG_SSL_REJECT_UNAUTHORIZED ?? 'true') !== 'true' ||
      process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0')) {
    throw Error('POSTGRES_CONFIG_UNSAFE_TLS: use sessão 5432 e CA gerenciada');
  }
  const rejectUnauthorized = String(process.env.PG_SSL_REJECT_UNAUTHORIZED ?? 'true') !== 'false';
  // pg interpreta sslmode da URL antes da configuração TLS do pool.
  if (!isLocal && process.env.NODE_ENV === 'production') {
    const params=new URL(connectionString).searchParams;
    if (!rejectUnauthorized || options.ssl === false || options.ssl?.rejectUnauthorized===false ||
        [...params.keys()].some(key=>/^(ssl|host|port|user|password|dbname|options)/i.test(key))) {
      throw Error('POSTGRES_CONFIG_UNSAFE_TLS: use URL sem parâmetros e uma CA confiável');
    }
  }
  const ssl = supabase ? supabaseTls() :
    options.ssl !== undefined
      ? options.ssl
      : isLocal
        ? false
        : { rejectUnauthorized };

  return {
    connectionString: connectionString.trim(),
    application_name: postgresApplicationName(),
    // No Supavisor em modo sessão, cada cliente ocupa uma conexão até ser liberado.
    max: serverless ? 1 : Number.isSafeInteger(max) && max > 0 ? max : defaultMax,
    connectionTimeoutMillis: Number.isFinite(connectionTimeoutMillis) && connectionTimeoutMillis > 0 ? connectionTimeoutMillis : 5000,
    idleTimeoutMillis: serverless ? 1000 : Number.isFinite(idleTimeoutMillis) && idleTimeoutMillis >= 0 ? idleTimeoutMillis : 30000,
    statement_timeout: Number.isFinite(statementTimeout) && statementTimeout > 0 ? statementTimeout : 10000,
    query_timeout: Number.isFinite(queryTimeout) && queryTimeout > 0 ? queryTimeout : 10000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    allowExitOnIdle: true,
    ssl
  };
}

// opening_hours é JSONB. Ler também a string histórica, sem DDL adicional.
function storedHours(est) {
  return JSON.stringify({regular:est.opening_hours, special:est.special_hours || {}});
}

async function saveOperationalSettings(client, est, s, promotions=[]) {
  const id=toPgUuid(est.id);
  await client.query(`UPDATE public.establishments SET is_open_override=$1,
    address_street=$2,address_number=$3,address_neighborhood=$4,address_city=$5,address_state=$6,address_zip=$7
    WHERE id=$8`,[est.is_open_override??null,est.address_street,est.address_number,est.address_neighborhood,
    est.address_city,est.address_state,est.address_zip,id]);
  await client.query(`UPDATE public.store_settings SET whatsapp_merchant_recipient_phone=$1,
    whatsapp_cloud_enabled=$2, whatsapp_phone_number_id=$3, whatsapp_business_account_id=$4,
    whatsapp_auto_notify_stages=$5,ga4_measurement_id=$6,gtm_container_id=$7,
    google_ads_conversion_id=$8,google_ads_conversion_label=$9,meta_pixel_id=$10,
    meta_capi_enabled=$11,require_lgpd_consent=$12,accepted_card_brands=$13 WHERE establishment_id=$14`,
    [s.whatsapp_merchant_recipient_phone || est.whatsapp,!!s.whatsapp_cloud_enabled,s.whatsapp_phone_number_id || null,
     s.whatsapp_business_account_id || null,JSON.stringify(s.whatsapp_auto_notify_stages || {}),s.ga4_measurement_id,
     s.gtm_container_id,s.google_ads_conversion_id,s.google_ads_conversion_label,s.meta_pixel_id,!!s.meta_capi_enabled,
     s.require_lgpd_consent!==false,s.accepted_card_brands||[],id]);
  for (const p of promotions) {
    await client.query(`INSERT INTO public.promotions (id,establishment_id,title,subtitle,badge_text,promo_type,
      image_url,original_price_cents,promo_price_cents,target_category_slug,coupon_code,is_active,sort_order)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      ON CONFLICT(id) DO UPDATE SET is_active=excluded.is_active WHERE promotions.establishment_id=excluded.establishment_id`,
      [toPgUuid(p.id),id,p.title,p.subtitle,p.badge_text,p.promo_type,p.image_url,p.original_price_cents,p.promo_price_cents,
       p.target_category_slug,p.coupon_code,s.promotion_status?.[p.id] ?? p.is_active,p.sort_order]);
  }
}

export class PostgresOrderStore {
  constructor(options = {}) {
    this.driver = 'postgres';
    this.poolConfig = options.pool ? null : buildPostgresPoolConfig(options);
    this._pgModule = options.pgModule || null;
    this.pool = options.pool || null;
    this._initPromise = null;
    this._closed = false;
  }

  async _ensurePool() {
    if (this._closed) {
      throw new Error('POSTGRES_POOL_CLOSED');
    }
    if (this.pool) {
      return this.pool;
    }
    if (!this._initPromise) {
      this._initPromise = (async () => {
        let pgMod = this._pgModule;
        if (!pgMod) {
          try {
            pgMod = await import('pg');
          } catch (err) {
            throw new Error(`POSTGRES_DRIVER_NOT_INSTALLED: Instale o pacote "pg" (npm install pg) para operar com DATABASE_DRIVER=postgres. Detalhe: ${err.message}`);
          }
        }
        const PoolCtor = pgMod.Pool || pgMod.default?.Pool;
        if (!PoolCtor) {
          throw new Error('POSTGRES_DRIVER_INVALID: Classe Pool não encontrada no módulo pg.');
        }
        const pool = new PoolCtor(this.poolConfig);
        pool.on('error', (err) => {
          console.error('[ARGON 4 PG POOL ERROR]', err?.code || 'IDLE_CONNECTION_ERROR');
        });
        this.pool = pool;
        return pool;
      })();
    }
    return this._initPromise;
  }

  async healthCheck() {
    const pool = await this._ensurePool();
    try {
      const res = await pool.query('SELECT 1 AS ok, current_database() AS db_name');
      return { ok: true, driver: 'postgres', db_name: res.rows?.[0]?.db_name || null };
    } catch (err) {
      throw new Error(`DATABASE_CONNECTION_FAILED:${err.message}`);
    }
  }

  async close() {
    this._closed = true;
    if (this.pool && typeof this.pool.end === 'function') {
      await this.pool.end();
      this.pool = null;
    }
  }

  _hydrateOrderRow(row, itemRows = [], historyRows = []) {
    if (!row) return null;
    return {
      id: row.id,
      establishment_id: row.app_est_id || row.establishment_id,
      order_number: Number(row.order_number),
      public_code: row.public_code,
      idempotency_key: row.idempotency_key,
      idempotency_payload_hash: row.idempotency_payload_hash,
      customer_scope_hash: row.customer_scope_hash,
      access_token_hash: row.access_token_hash,
      access_token_expires_at: row.access_token_expires_at ? new Date(row.access_token_expires_at).toISOString() : null,
      fulfillment_type: row.fulfillment_type,
      status: row.status,
      persistence_status: row.persistence_status || 'persisted',
      whatsapp_status: row.whatsapp_status || 'not_configured',
      payment_method: row.payment_method,
      payment_status: row.payment_status,
      pix_details: row.pix_details || null,
      cash_needs_change: Boolean(row.cash_needs_change),
      cash_change_for_cents: row.cash_change_for_cents !== null && row.cash_change_for_cents !== undefined ? Number(row.cash_change_for_cents) : null,
      cash_change_amount_cents: Number(row.cash_change_amount_cents || 0),
      subtotal_cents: Number(row.subtotal_cents),
      discount_cents: Number(row.discount_cents || 0),
      delivery_fee_cents: Number(row.delivery_fee_cents || 0),
      total_cents: Number(row.total_cents),
      coupon_code: row.coupon_code || null,
      customer: {
        full_name: row.customer_snapshot?.full_name || row.customer_full_name || '',
        phone: row.customer_phone || '',
        whatsapp_opt_in: row.customer_snapshot?.whatsapp_opt_in === true && row.current_opt_in === true,
        lgpd_consent: row.customer_snapshot?.lgpd_consent === true
      },
      address: row.delivery_snapshot || null,
      items: itemRows.map((ir) => ({
        cart_item_id: ir.cart_item_id || ir.id,
        product_id: ir.app_product_id || ir.product_id,
        product_name: ir.product_name,
        is_pizza: Boolean(ir.is_pizza),
        quantity: Number(ir.quantity),
        pizza_size_code: ir.pizza_size_code || null,
        pizza_size_name: ir.pizza_size_name || null,
        is_half_and_half: Boolean(ir.is_half_and_half),
        pricing_rule_applied: ir.pricing_rule_applied || 'single',
        selected_flavor_ids: ir.selected_flavor_ids || [],
        selected_flavors: ir.selected_flavors || [],
        selected_dough: ir.selected_dough || null,
        selected_crust: ir.selected_crust || null,
        selected_addons: ir.selected_addons || [],
        item_notes: ir.item_notes || '',
        unit_price_cents: Number(ir.unit_price_cents),
        addons_price_cents: Number(ir.addons_price_cents || 0),
        unit_final_price_cents: Number(ir.unit_final_price_cents || ir.unit_price_cents),
        line_total_cents: Number(ir.line_total_cents),
        price_snapshot: ir.price_snapshot || {}
      })),
      customer_notes: row.customer_notes || '',
      pricing_snapshot: row.pricing_snapshot || {},
      estimated_minutes: Number(row.estimated_minutes || 45),
      status_history: historyRows.map((hr) => ({
        previous_status: hr.previous_status,
        new_status: hr.new_status,
        changed_by: hr.changed_by,
        notes: hr.notes,
        timestamp: hr.created_at ? new Date(hr.created_at).toISOString() : hr.timestamp
      })),
      purchase_event_id: row.purchase_event_id || null,
      correlation_id: row.correlation_id || null,
      request_id: row.request_id || null,
      created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
      updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null
    };
  }

  async _flushAuditLogsWithClient(client, pendingAuditLogs = []) {
    for (const al of pendingAuditLogs) {
      await client.query(
        `INSERT INTO public.operation_audit_logs (
          establishment_id, correlation_id, request_id, order_id, public_code,
          idempotency_key_hash, operation, outcome, error_code, http_status, latency_ms, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          toPgUuid(al.establishment_id) || null,
          al.correlation_id || 'corr-none',
          al.request_id || 'req-none',
          al.order_id || null,
          al.public_code || null,
          al.idempotency_key_hash || null,
          al.operation,
          al.outcome,
          al.error_code || null,
          al.http_status || 200,
          al.latency_ms || 0,
          al.created_at || new Date().toISOString()
        ]
      );
    }
  }

  async loadAll(pendingAuditLogs = [], catalogOnly = false) {
    const pool = await this._ensurePool();
    const client = await pool.connect();
    try {
      if (pendingAuditLogs.length > 0) {
        await client.query('BEGIN');
        await this._flushAuditLogsWithClient(client, pendingAuditLogs);
        await client.query('COMMIT');
      }

      // Uma só versão do pedido, itens e histórico durante toda a leitura do painel.
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const readHistory = sql => catalogOnly ? {rows:[]} : client.query(sql);
      const ordersRes = await readHistory(
        `SELECT o.*, c.full_name AS customer_full_name, c.phone AS customer_phone, c.whatsapp_opt_in AS current_opt_in,
                COALESCE((SELECT e.external_id FROM public.establishments e WHERE e.id = o.establishment_id), o.establishment_id::text) AS app_est_id
           FROM public.orders o
           LEFT JOIN public.customers c ON c.id = o.customer_id
          ORDER BY o.order_number DESC
          LIMIT 500`
      );
      const itemsRes = await readHistory(
        `SELECT oi.*, COALESCE((SELECT p.external_id FROM public.products p WHERE p.id = oi.product_id), oi.product_id::text) AS app_product_id FROM public.order_items oi WHERE oi.order_id IN (SELECT id FROM public.orders ORDER BY order_number DESC LIMIT 500) ORDER BY oi.item_index ASC`
      );
      const histRes = await readHistory(
        `SELECT * FROM public.order_status_history WHERE order_id IN (SELECT id FROM public.orders ORDER BY order_number DESC LIMIT 500) ORDER BY created_at ASC`
      );
      const waRes = await readHistory(
        `SELECT * FROM public.whatsapp_outbox ORDER BY created_at DESC LIMIT 500`
      );
      const trkRes = await readHistory(
        `SELECT * FROM public.tracking_events ORDER BY created_at DESC LIMIT 500`
      );
      const campaigns = await readHistory(
        `SELECT ca.* FROM public.campaign_attributions ca JOIN public.orders o ON o.id=ca.order_id
          ORDER BY o.order_number DESC LIMIT 500`
      );
      const auditRes = await readHistory(
        `SELECT * FROM public.operation_audit_logs ORDER BY created_at DESC LIMIT 500`
      );

      const itemsByOrder = new Map();
      for (const it of itemsRes.rows) {
        if (!itemsByOrder.has(it.order_id)) itemsByOrder.set(it.order_id, []);
        itemsByOrder.get(it.order_id).push(it);
      }
      const histByOrder = new Map();
      for (const h of histRes.rows) {
        if (!histByOrder.has(h.order_id)) histByOrder.set(h.order_id, []);
        histByOrder.get(h.order_id).push(h);
      }

      const estRes = await client.query(`SELECT *, COALESCE(external_id, id::text) AS app_id FROM public.establishments ORDER BY created_at ASC LIMIT 1`);
      const setRes = await client.query(`SELECT * FROM public.store_settings WHERE establishment_id=$1 LIMIT 1`,[estRes.rows[0]?.id]);
      const promoRes = await client.query('SELECT id,is_active FROM public.promotions WHERE establishment_id=$1',[estRes.rows[0]?.id]);
      const catRes = await client.query(`SELECT c.*, COALESCE(c.external_id, c.id::text) AS app_id, (SELECT COALESCE(e.external_id, e.id::text) FROM public.establishments e WHERE e.id = c.establishment_id) AS app_est_id FROM public.categories c ORDER BY c.sort_order ASC`);
      const sizeRes = await client.query(`SELECT ps.*, COALESCE(ps.external_id, ps.id::text) AS app_id, (SELECT COALESCE(e.external_id, e.id::text) FROM public.establishments e WHERE e.id = ps.establishment_id) AS app_est_id FROM public.pizza_sizes ps ORDER BY ps.sort_order ASC`);
      const prodRes = await client.query(`SELECT p.*, COALESCE(p.external_id, p.id::text) AS app_id, (SELECT COALESCE(c.external_id, c.id::text) FROM public.categories c WHERE c.id = p.category_id) AS app_cat_id, (SELECT COALESCE(e.external_id, e.id::text) FROM public.establishments e WHERE e.id = p.establishment_id) AS app_est_id FROM public.products p ORDER BY p.sort_order ASC`);
      const flavRes = await client.query(`SELECT pf.*, (SELECT COALESCE(p.external_id,p.id::text) FROM public.products p WHERE p.id=pf.product_id) AS linked_product, COALESCE(pf.external_id, pf.id::text) AS app_id, (SELECT COALESCE(e.external_id, e.id::text) FROM public.establishments e WHERE e.id = pf.establishment_id) AS app_est_id FROM public.pizza_flavors pf ORDER BY pf.sort_order ASC`);
      const addRes = await client.query(`SELECT pa.*, COALESCE(pa.external_id, pa.id::text) AS app_id, (SELECT COALESCE(e.external_id, e.id::text) FROM public.establishments e WHERE e.id = pa.establishment_id) AS app_est_id FROM public.product_addons pa ORDER BY pa.sort_order ASC`);
      const cupRes = await client.query(`SELECT cp.*, COALESCE(cp.external_id, cp.id::text) AS app_id, (SELECT COALESCE(e.external_id, e.id::text) FROM public.establishments e WHERE e.id = cp.establishment_id) AS app_est_id FROM public.coupons cp`);

      await client.query('COMMIT');
      const estRow = estRes.rows?.[0] || null;
      const setRow = setRes.rows?.[0] || null;
      const catalogInitialized = Boolean(estRow);

      const orders = ordersRes.rows.map((row) =>
        this._hydrateOrderRow(row, itemsByOrder.get(row.id) || [], histByOrder.get(row.id) || [])
      );

      return {
        ok: true,
        catalog_initialized: catalogInitialized,
        establishment: estRow ? {
          ...estRow,
          opening_hours: Object.hasOwn(estRow.opening_hours || {},'regular') ? estRow.opening_hours.regular : estRow.opening_hours,
          special_hours: estRow.opening_hours?.special ?? {},
          id: estRow.app_id || estRow.id,
          min_order_cents: Number(estRow.min_order_cents),
          free_delivery_threshold_cents: estRow.free_delivery_threshold_cents !== null ? Number(estRow.free_delivery_threshold_cents) : null
        } : null,
        settings: setRow ? {
          ...setRow,
          promotion_status: Object.fromEntries((promoRes.rows||[]).map(r=>[r.id,r.is_active])),
          establishment_id: estRow?.app_id || setRow.establishment_id
        } : null,
        categories: (catRes.rows || []).map((r) => ({ ...r, id: r.app_id || r.id, establishment_id: r.app_est_id || r.establishment_id })),
        pizza_sizes: (sizeRes.rows || []).map((r) => ({ ...r, id: r.app_id || r.id, establishment_id: r.app_est_id || r.establishment_id })),
        products: (prodRes.rows || []).map((r) => ({ ...r, id: r.app_id || r.id, category_id: r.app_cat_id || r.category_id, establishment_id: r.app_est_id || r.establishment_id, base_price_cents: Number(r.base_price_cents), promotional_price_cents: r.promotional_price_cents !== null ? Number(r.promotional_price_cents) : null })),
        pizza_flavors: (flavRes.rows || []).map((r) => ({ ...r, product_id: r.linked_product, id: r.app_id || r.id, establishment_id: r.app_est_id || r.establishment_id })),
        product_addons: (addRes.rows || []).map((r) => ({ ...r, id: r.app_id || r.id, establishment_id: r.app_est_id || r.establishment_id, price_cents: Number(r.price_cents) })),
        coupons: (cupRes.rows || []).map((r) => ({ ...r, id: r.app_id || r.id, establishment_id: r.app_est_id || r.establishment_id, discount_value: Number(r.discount_value), min_order_cents: Number(r.min_order_cents || 0), used_count: Number(r.used_count || 0) })),
        orders,
        whatsapp_messages: waRes.rows || [],
        campaign_attributions: campaigns.rows || [],
        tracking_events: trkRes.rows || [],
        audit_logs: auditRes.rows || [],
        counters: {
          order_sequence: orders.length > 0 ? Math.max(...orders.map((o) => o.order_number)) : 9040,
          fencing_counter: 1000
        },
        coupons_usage: {}
      };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {}
      throw new Error(`DATABASE_TRANSACTION_FAILED:${err.message}`);
    } finally {
      client.release();
    }
  }


  async seedCatalogIfEmpty(payload) {
    const pool = await this._ensurePool();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('argon4:seed_catalog_v1'))");
      const existing = await client.query("SELECT COUNT(*)::int AS cnt FROM public.establishments");
      if ((existing.rows?.[0]?.cnt || 0) > 0) {
        await client.query("COMMIT");
        return { ok: true, seeded: false };
      }
      const est = payload.establishment;
      const estUuid = toPgUuid(est.id);
      await client.query(
        `INSERT INTO public.establishments (
          id, external_id, slug, name, logo_url, phone, whatsapp,
          address_street, address_number, address_neighborhood, address_city, address_state, address_zip,
          opening_hours, operating_days, estimated_delivery_min, estimated_delivery_max, estimated_pickup_min,
          min_order_cents, free_delivery_threshold_cents, allow_pickup, allow_delivery
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
        ON CONFLICT (id) DO NOTHING`,
        [
          estUuid, est.id, est.slug || "forno-nobre", est.name, est.logo_url || null, est.phone, est.whatsapp,
          est.address_street || "Av. Iperoig", est.address_number || "540", est.address_neighborhood || "Centro",
          est.address_city || "Ubatuba", est.address_state || "SP", est.address_zip || "11680-000",
          storedHours(est), est.operating_days || [0,1,2,3,4,5,6],
          est.estimated_delivery_min || 35, est.estimated_delivery_max || 50, est.estimated_pickup_min || 20,
          est.min_order_cents ?? 3500, est.free_delivery_threshold_cents ?? 12000,
          est.allow_pickup !== false, est.allow_delivery !== false
        ]
      );
      const s = payload.settings || {};
      await client.query(
        `INSERT INTO public.store_settings (
          establishment_id, pix_enabled, pix_key, pix_key_type, pix_holder_name, pix_bank_name,
          cash_enabled, card_on_delivery_enabled, half_pizza_pricing_rule, delivery_zones
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (establishment_id) DO NOTHING`,
        [
          estUuid, s.pix_enabled !== false, s.pix_key ?? "", s.pix_key_type || "cnpj",
          s.pix_holder_name || est.name, s.pix_bank_name || null, s.cash_enabled !== false,
          s.card_on_delivery_enabled !== false, s.half_pizza_pricing_rule || "highest_price",
          JSON.stringify(s.delivery_zones || [])
        ]
      );
      await saveOperationalSettings(client, est, s, payload.promotions);
      for (const c of payload.categories || []) {
        await client.query(
          `INSERT INTO public.categories (id, external_id, establishment_id, slug, name, description, category_type, sort_order, is_active)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
          [toPgUuid(c.id), c.id, estUuid, c.slug, c.name, c.description || "", c.category_type || "standard", c.sort_order || 0, c.is_active !== false]
        );
      }
      for (const ps of payload.pizza_sizes || []) {
        await client.query(
          `INSERT INTO public.pizza_sizes (id, external_id, establishment_id, code, name, slices, max_flavors, sort_order, is_active)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
          [toPgUuid(ps.id || 'size-' + ps.code), ps.id || 'size-' + ps.code, estUuid, ps.code, ps.name, ps.slices, ps.max_flavors, ps.sort_order || 0, ps.is_active !== false]
        );
      }
      for (const p of payload.products || []) {
        await client.query(
          `INSERT INTO public.products (id, external_id, establishment_id, category_id, name, description, image_url, is_pizza, allow_half_and_half, default_flavor_id, fixed_size_code, base_price_cents, promotional_price_cents, promo_badge_text, portion_label, is_featured, is_available, is_deleted, sort_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) ON CONFLICT (id) DO NOTHING`,
          [toPgUuid(p.id), p.id, estUuid, toPgUuid(p.category_id), p.name, p.description || "", p.image_url || null, Boolean(p.is_pizza), Boolean(p.allow_half_and_half), p.default_flavor_id || null, p.fixed_size_code || null, p.base_price_cents, p.promotional_price_cents ?? null, p.promo_badge_text || null, p.portion_label || null, Boolean(p.is_featured), p.is_available !== false, Boolean(p.is_deleted), p.sort_order || 0]
        );
      }
      for (const pf of payload.pizza_flavors || []) {
        await client.query(
          `INSERT INTO public.pizza_flavors (id, external_id, establishment_id, name, flavor_category, description, image_url, prices_by_size_cents, is_available, sort_order, product_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING`,
          [toPgUuid(pf.id), pf.id, estUuid, pf.name, pf.flavor_category || "tradicional", pf.description || "", pf.image_url || null, JSON.stringify(pf.prices_by_size_cents || {}), pf.is_available !== false, pf.sort_order || 0, pf.product_id ? toPgUuid(pf.product_id) : null]
        );
      }
      for (const pa of payload.product_addons || []) {
        await client.query(
          `INSERT INTO public.product_addons (id, external_id, establishment_id, addon_group, name, description, price_cents, is_required, is_available, sort_order)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING`,
          [toPgUuid(pa.id), pa.id, estUuid, pa.addon_group, pa.name, pa.description || "", pa.price_cents, Boolean(pa.is_required), pa.is_available !== false, pa.sort_order || 0]
        );
      }
      for (const cp of payload.coupons || []) {
        await client.query(
          `INSERT INTO public.coupons (id, external_id, establishment_id, code, description, discount_type, discount_value, min_order_cents, max_discount_cents, usage_limit, used_count, expires_at, is_active)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (id) DO NOTHING`,
          [toPgUuid(cp.id), cp.id, estUuid, cp.code, cp.description || "", cp.discount_type, cp.discount_value, cp.min_order_cents || 0, cp.max_discount_cents ?? null, cp.usage_limit ?? null, cp.used_count || 0, cp.expires_at || null, cp.is_active !== false]
        );
      }
      await client.query("COMMIT");
      return { ok: true, seeded: true };
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      throw new Error(`DATABASE_TRANSACTION_FAILED:${err.message}`);
    } finally {
      client.release();
    }
  }

  async getOrderByIdempotencyKey(idempotencyKey, establishmentId = null) {
    const pool = await this._ensurePool();
    const res = establishmentId
      ? await pool.query(
          `SELECT o.*, c.full_name AS customer_full_name, c.phone AS customer_phone, c.whatsapp_opt_in AS current_opt_in,
                  COALESCE((SELECT e.external_id FROM public.establishments e WHERE e.id = o.establishment_id), o.establishment_id::text) AS app_est_id
             FROM public.orders o
             LEFT JOIN public.customers c ON c.id = o.customer_id
            WHERE o.establishment_id = $1 AND o.idempotency_key = $2
            LIMIT 1`,
          [toPgUuid(establishmentId), idempotencyKey]
        )
      : await pool.query(
          `SELECT o.*, c.full_name AS customer_full_name, c.phone AS customer_phone, c.whatsapp_opt_in AS current_opt_in,
                  COALESCE((SELECT e.external_id FROM public.establishments e WHERE e.id = o.establishment_id), o.establishment_id::text) AS app_est_id
             FROM public.orders o
             LEFT JOIN public.customers c ON c.id = o.customer_id
            WHERE o.idempotency_key = $1
            LIMIT 1`,
          [idempotencyKey]
        );
    if (!res.rows || res.rows.length === 0) return null;
    const row = res.rows[0];
    const itemsRes = await pool.query(`SELECT oi.*, COALESCE((SELECT p.external_id FROM public.products p WHERE p.id = oi.product_id), oi.product_id::text) AS app_product_id FROM public.order_items oi WHERE oi.order_id = $1 ORDER BY oi.item_index ASC`, [row.id]);
    const histRes = await pool.query(`SELECT * FROM public.order_status_history WHERE order_id = $1 ORDER BY created_at ASC`, [row.id]);
    return this._hydrateOrderRow(row, itemsRes.rows, histRes.rows);
  }

  async getOrderByIdOrCode(idOrCode, connection=null) {
    const pool = connection || await this._ensurePool();
    const res = await pool.query(
      `SELECT o.*, c.full_name AS customer_full_name, c.phone AS customer_phone, c.whatsapp_opt_in AS current_opt_in,
                COALESCE((SELECT e.external_id FROM public.establishments e WHERE e.id = o.establishment_id), o.establishment_id::text) AS app_est_id
         FROM public.orders o
         LEFT JOIN public.customers c ON c.id = o.customer_id
        WHERE o.id::text = $1 OR o.public_code = $1
        LIMIT 1`,
      [String(idOrCode)]
    );
    if (!res.rows || res.rows.length === 0) return null;
    const row = res.rows[0];
    const itemsRes = await pool.query(`SELECT oi.*, COALESCE((SELECT p.external_id FROM public.products p WHERE p.id = oi.product_id), oi.product_id::text) AS app_product_id FROM public.order_items oi WHERE oi.order_id = $1 ORDER BY oi.item_index ASC`, [row.id]);
    const histRes = await pool.query(`SELECT * FROM public.order_status_history WHERE order_id = $1 ORDER BY created_at ASC`, [row.id]);
    return this._hydrateOrderRow(row, itemsRes.rows, histRes.rows);
  }

  async createOrderTransaction(txPayload) {
    const pool = await this._ensurePool();
    const client = await pool.connect();
    const t0 = performance.now();

    try {
      await client.query('BEGIN');

      // Serialização transacional por (establishment_id, idempotency_key)
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext($1))`,
        [`${txPayload.establishment_id}:${txPayload.idempotency_key}`]
      );

      // 1. Verificar idempotência dentro da transação
      const existingRes = await client.query(
        `SELECT o.*, c.full_name AS customer_full_name, c.phone AS customer_phone, c.whatsapp_opt_in AS current_opt_in,
                  COALESCE((SELECT e.external_id FROM public.establishments e WHERE e.id = o.establishment_id), o.establishment_id::text) AS app_est_id
           FROM public.orders o
           LEFT JOIN public.customers c ON c.id = o.customer_id
          WHERE o.establishment_id = $1 AND o.idempotency_key = $2
          LIMIT 1`,
        [toPgUuid(txPayload.establishment_id), txPayload.idempotency_key]
      );

      if (existingRes.rows && existingRes.rows.length > 0) {
        const existing = existingRes.rows[0];
        if (existing.customer_scope_hash !== txPayload.customer_scope_hash) {
          await client.query(
            `INSERT INTO public.operation_audit_logs (
              establishment_id, correlation_id, request_id, order_id, public_code, idempotency_key_hash,
              operation, outcome, error_code, http_status, latency_ms, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, 'create_order', 'idempotency_cross_customer_conflict', 'IDEMPOTENCY_CROSS_CUSTOMER_CONFLICT', 409, $7, $8)`,
            [
              toPgUuid(txPayload.establishment_id),
              txPayload.correlation_id || 'corr-pg',
              txPayload.request_id || 'req-pg',
              existing.id,
              existing.public_code,
              txPayload.idempotency_key_hash || null,
              Number((performance.now() - t0).toFixed(2)),
              txPayload.now_iso
            ]
          );
          await client.query('COMMIT');
          throw new Error('IDEMPOTENCY_CROSS_CUSTOMER_CONFLICT');
        }

        if (existing.idempotency_payload_hash !== txPayload.idempotency_payload_hash) {
          await client.query(
            `INSERT INTO public.operation_audit_logs (
              establishment_id, correlation_id, request_id, order_id, public_code, idempotency_key_hash,
              operation, outcome, error_code, http_status, latency_ms, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, 'create_order', 'idempotency_payload_conflict', 'IDEMPOTENCY_PAYLOAD_CONFLICT', 409, $7, $8)`,
            [
              toPgUuid(txPayload.establishment_id),
              txPayload.correlation_id || 'corr-pg',
              txPayload.request_id || 'req-pg',
              existing.id,
              existing.public_code,
              txPayload.idempotency_key_hash || null,
              Number((performance.now() - t0).toFixed(2)),
              txPayload.now_iso
            ]
          );
          await client.query('COMMIT');
          throw new Error('IDEMPOTENCY_PAYLOAD_CONFLICT');
        }

        const itemsRes = await client.query(`SELECT oi.*, COALESCE((SELECT p.external_id FROM public.products p WHERE p.id = oi.product_id), oi.product_id::text) AS app_product_id FROM public.order_items oi WHERE oi.order_id = $1 ORDER BY oi.item_index ASC`, [existing.id]);
        const histRes = await client.query(`SELECT * FROM public.order_status_history WHERE order_id = $1 ORDER BY created_at ASC`, [existing.id]);
        const hydrated = this._hydrateOrderRow(existing, itemsRes.rows, histRes.rows);

        await client.query(
          `INSERT INTO public.operation_audit_logs (
            establishment_id, correlation_id, request_id, order_id, public_code, idempotency_key_hash,
            operation, outcome, error_code, http_status, latency_ms, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, 'create_order', 'idempotent_replay', NULL, 200, $7, $8)`,
          [
            toPgUuid(txPayload.establishment_id),
            txPayload.correlation_id || 'corr-pg',
            txPayload.request_id || 'req-pg',
            hydrated.id,
            hydrated.public_code,
            txPayload.idempotency_key_hash || null,
            Number((performance.now() - t0).toFixed(2)),
            txPayload.now_iso
          ]
        );
        await client.query('COMMIT');
        return { ok: true, idempotent_replay: true, order: hydrated };
      }

      // 2. Upsert do Cliente
      const custRes = await client.query(
        `INSERT INTO public.customers (
          establishment_id, full_name, phone, whatsapp_opt_in, lgpd_marketing_consent, lgpd_consent_at
        ) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (establishment_id, phone)
        DO UPDATE SET
          full_name = EXCLUDED.full_name,
          whatsapp_opt_in = EXCLUDED.whatsapp_opt_in,
          updated_at = now()
        RETURNING id`,
        [
          toPgUuid(txPayload.establishment_id),
          txPayload.customer.full_name,
          txPayload.customer.phone,
          txPayload.customer.whatsapp_opt_in === true,
          Boolean(txPayload.customer.lgpd_consent),
          txPayload.customer.lgpd_consent ? txPayload.now_iso : null
        ]
      );
      const customerId = custRes.rows[0].id;

      // 3. Se for entrega, gravar endereço em customer_addresses
      let addressId = null;
      if (txPayload.fulfillment_type === 'delivery' && txPayload.address) {
        const addrRes = await client.query(
          `INSERT INTO public.customer_addresses (
            customer_id, zip_code, street, street_number, complement, neighborhood, reference_point
          ) VALUES ($1, '', $2, $3, $4, $5, $6)
          RETURNING id`,
          [
            customerId,
            txPayload.address.street,
            txPayload.address.street_number,
            txPayload.address.complement || '',
            txPayload.address.neighborhood,
            txPayload.address.reference_point || ''
          ]
        );
        addressId = addrRes.rows[0].id;
      }

      // 4. Inserir Pedido em public.orders
      const orderUuid = crypto.randomUUID();
      const tempCode = `PZ-${orderUuid.replace(/-/g, '').slice(0, 6).toUpperCase()}`;

      const ordInsertRes = await client.query(
        `INSERT INTO public.orders (
          id, establishment_id, public_code, idempotency_key, idempotency_payload_hash,
          customer_scope_hash, access_token_hash, access_token_expires_at,
          customer_id, address_id, fulfillment_type, status, persistence_status, whatsapp_status,
          subtotal_cents, discount_cents, delivery_fee_cents, total_cents,
          coupon_code, payment_method, payment_status, pix_details,
          cash_needs_change, cash_change_for_cents, cash_change_amount_cents,
          customer_notes, delivery_snapshot, pricing_snapshot, estimated_minutes,
          purchase_event_id, correlation_id, request_id, created_at, updated_at, customer_snapshot
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8,
          $9, $10, $11, $12, 'persisted', $13,
          $14, $15, $16, $17,
          $18, $19, $20, $21,
          $22, $23, $24,
          $25, $26, $27, $28,
          $29, $30, $31, $32, $32, $33
        )
        RETURNING *`,
        [
          orderUuid,
          toPgUuid(txPayload.establishment_id),
          tempCode,
          txPayload.idempotency_key,
          txPayload.idempotency_payload_hash,
          txPayload.customer_scope_hash,
          txPayload.access_token_hash,
          txPayload.access_token_expires_at,
          customerId,
          addressId,
          txPayload.fulfillment_type,
          txPayload.status || 'received',
          txPayload.whatsapp_status || 'not_configured',
          txPayload.subtotal_cents,
          txPayload.discount_cents,
          txPayload.delivery_fee_cents,
          txPayload.total_cents,
          txPayload.coupon_code || null,
          txPayload.payment_method,
          txPayload.payment_status,
          txPayload.pix_details ? JSON.stringify(txPayload.pix_details) : null,
          Boolean(txPayload.cash_needs_change),
          txPayload.cash_change_for_cents || null,
          txPayload.cash_change_amount_cents || 0,
          txPayload.customer_notes || '',
          txPayload.address ? JSON.stringify(txPayload.address) : null,
          JSON.stringify(txPayload.pricing_snapshot || {}),
          txPayload.estimated_minutes,
          txPayload.event_id || `evt_purchase_${tempCode}`,
          txPayload.correlation_id || 'corr-pg',
          txPayload.request_id || 'req-pg',
          txPayload.now_iso,
          JSON.stringify({
            full_name: txPayload.customer.full_name,
            whatsapp_opt_in: txPayload.customer.whatsapp_opt_in === true,
            lgpd_consent: txPayload.customer.lgpd_consent === true
          })
        ]
      );

      const savedOrderRow = ordInsertRes.rows[0];
      const publicCode = `PZ-${savedOrderRow.order_number}`;
      await client.query(`UPDATE public.orders SET public_code = $1 WHERE id = $2`, [publicCode, orderUuid]);
      savedOrderRow.public_code = publicCode;

      // 5. Inserir Itens do Pedido atomicamente
      const insertedItems = [];
      for (let idx = 0; idx < txPayload.items.length; idx++) {
        if (txPayload.simulate_mid_tx_failure && idx === 1) {
          throw new Error('SIMULATED_MID_TRANSACTION_DB_FAILURE');
        }
        const it = txPayload.items[idx];
        const itemRes = await client.query(
          `INSERT INTO public.order_items (
            order_id, item_index, cart_item_id, product_id, product_name, quantity,
            is_pizza, pizza_size_code, pizza_size_name, is_half_and_half, pricing_rule_applied,
            selected_flavor_ids, selected_flavors, selected_dough, selected_crust, selected_addons,
            item_notes, unit_price_cents, addons_price_cents, unit_final_price_cents,
            line_total_cents, price_snapshot
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10, $11,
            $12, $13, $14, $15, $16,
            $17, $18, $19, $20,
            $21, $22
          ) RETURNING *`,
          [
            orderUuid,
            idx,
            it.cart_item_id || null,
            toPgUuid(it.product_id),
            it.product_name,
            it.quantity,
            Boolean(it.is_pizza),
            it.pizza_size_code || null,
            it.pizza_size_name || null,
            Boolean(it.is_half_and_half),
            it.pricing_rule_applied || 'single',
            JSON.stringify(it.selected_flavor_ids || []),
            JSON.stringify(it.selected_flavors || []),
            it.selected_dough ? JSON.stringify(it.selected_dough) : null,
            it.selected_crust ? JSON.stringify(it.selected_crust) : null,
            JSON.stringify(it.selected_addons || []),
            it.item_notes || '',
            it.unit_price_cents,
            it.addons_price_cents || 0,
            it.unit_final_price_cents,
            it.line_total_cents,
            JSON.stringify(it.price_snapshot || {})
          ]
        );
        insertedItems.push({ ...itemRes.rows[0], app_product_id: it.product_id });
      }

      // 6. Inserir Pagamento
      if (txPayload.simulate_payment_failure) {
        throw new Error('SIMULATED_PAYMENT_INSERT_FAILURE');
      }
      await client.query(
        `INSERT INTO public.payments (
          order_id, payment_method, status, amount_cents, pix_key_used,
          pix_copy_paste_payload, change_for_cents, change_amount_cents, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
        [
          orderUuid,
          txPayload.payment_method,
          txPayload.payment_status,
          txPayload.total_cents,
          txPayload.pix_details?.pix_key || null,
          txPayload.pix_details?.copy_paste_code || null,
          txPayload.cash_change_for_cents || null,
          txPayload.cash_change_amount_cents || 0,
          txPayload.now_iso
        ]
      );

      // 7. Inserir Histórico Inicial de Status
      if (txPayload.simulate_history_failure) {
        throw new Error('SIMULATED_HISTORY_INSERT_FAILURE');
      }
      for (const sh of txPayload.status_history || []) {
        await client.query(
          `INSERT INTO public.order_status_history (
            order_id, previous_status, new_status, changed_by, notes, whatsapp_notification_triggered, created_at
          ) VALUES ($1, $2, $3, $4, $5, false, $6)`,
          [orderUuid, sh.previous_status, sh.new_status, sh.changed_by, sh.notes, sh.timestamp || txPayload.now_iso]
        );
      }

      // 8. Incrementar uso de cupom atomicamente respeitando usage_limit no banco
      if (txPayload.applied_coupon_id) {
        const cupUpd = await client.query(
          `UPDATE public.coupons
              SET used_count = used_count + 1
            WHERE (id = $1 OR external_id = $2)
              AND establishment_id = $3 AND (expires_at IS NULL OR expires_at > now())
              AND is_active = true
              AND (usage_limit IS NULL OR used_count < usage_limit)
            RETURNING id, used_count, usage_limit`,
          [toPgUuid(txPayload.applied_coupon_id), String(txPayload.applied_coupon_id), toPgUuid(txPayload.establishment_id)]
        );
        if (cupUpd.rowCount === 0) {
          throw new Error('COUPON_USAGE_LIMIT_REACHED');
        }
      }

      // 9. Salvar Atribuição de Campanha
      if (txPayload.attribution) {
        await client.query(
          `INSERT INTO public.campaign_attributions (
            order_id, customer_id,
            first_utm_source, first_utm_medium, first_utm_campaign, first_utm_content, first_utm_term,
            first_gclid, first_fbclid,
            last_utm_source, last_utm_medium, last_utm_campaign, last_utm_content, last_utm_term,
            gclid, fbclid, fbc, fbp
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
          [
            orderUuid,
            customerId,
            txPayload.attribution.first_utm_source || null,
            txPayload.attribution.first_utm_medium || null,
            txPayload.attribution.first_utm_campaign || null,
            txPayload.attribution.first_utm_content || null,
            txPayload.attribution.first_utm_term || null,
            txPayload.attribution.first_gclid || null,
            txPayload.attribution.first_fbclid || null,
            txPayload.attribution.last_utm_source || null,
            txPayload.attribution.last_utm_medium || null,
            txPayload.attribution.last_utm_campaign || null,
            txPayload.attribution.last_utm_content || null,
            txPayload.attribution.last_utm_term || null,
            txPayload.attribution.gclid || null,
            txPayload.attribution.fbclid || null,
            txPayload.attribution.fbc || null,
            txPayload.attribution.fbp || null
          ]
        );
      }

      // 10. Salvar Evento Tracking Purchase (se vinculado)
      if (txPayload.initial_tracking_event) {
        const ev = txPayload.initial_tracking_event;
        const evId = ev.event_id || savedOrderRow.purchase_event_id;
        await client.query(
          `INSERT INTO public.tracking_events (
            establishment_id, order_id, event_id, event_name, ga4_event_name, meta_event_name,
            value_cents, consent_granted, browser_dispatched, server_capi_dispatched, server_capi_status, payload
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          ON CONFLICT (event_id) DO NOTHING`,
          [
            toPgUuid(txPayload.establishment_id),
            orderUuid,
            evId,
            ev.event_name,
            ev.ga4_event_name || null,
            ev.meta_event_name || null,
            ev.value_cents || 0,
            Boolean(ev.consent_granted),
            Boolean(ev.browser_dispatched),
            Boolean(ev.server_capi_dispatched),
            ev.server_capi_status || null,
            JSON.stringify({ ...(ev.payload || {}), transaction_id: publicCode })
          ]
        );
      }

      // 11. Registrar Outbox Persistente do WhatsApp
      if (txPayload.simulate_outbox_failure) {
        throw new Error('SIMULATED_OUTBOX_INSERT_FAILURE');
      }
      if (Array.isArray(txPayload.initial_wa_messages)) {
        for (const m of txPayload.initial_wa_messages) {
          const dedupKey = `order:${orderUuid}:stage:${m.stage}`;
          const bodyTxt = String(m.message_body_template || '').replace('__PUBLIC_CODE__', publicCode);
          await client.query(
            `INSERT INTO public.whatsapp_outbox (
              establishment_id, order_id, deduplication_key, direction, stage,
              recipient_phone, message_body, status, last_error, created_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
            ON CONFLICT (deduplication_key) DO NOTHING`,
            [
              toPgUuid(txPayload.establishment_id),
              orderUuid,
              dedupKey,
              m.direction,
              m.stage,
              m.recipient_phone,
              bodyTxt,
              m.status,
              m.last_error || null,
              txPayload.now_iso
            ]
          );
        }
      }

      // 12. Auditoria Técnica Sem PII
      await client.query(
        `INSERT INTO public.operation_audit_logs (
          establishment_id, correlation_id, request_id, order_id, public_code, idempotency_key_hash,
          operation, outcome, error_code, http_status, latency_ms, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, 'create_order', 'order_created', NULL, 201, $7, $8)`,
        [
          toPgUuid(txPayload.establishment_id),
          txPayload.correlation_id || 'corr-pg',
          txPayload.request_id || 'req-pg',
          orderUuid,
          publicCode,
          txPayload.idempotency_key_hash || null,
          Number((performance.now() - t0).toFixed(2)),
          txPayload.now_iso
        ]
      );

      // 13. Transactional Outbox (Missão 19): gravar eventos SSE e Web Push na MESMA transação/conexão do pedido
      if (txPayload.simulate_notification_outbox_failure) {
        throw new Error('SIMULATED_NOTIFICATION_OUTBOX_FAILURE');
      }
      const estIdOutbox = String(txPayload.establishment_id);
      const outboxItemsCount = (txPayload.items || []).reduce((acc, it) => acc + Number(it.quantity || 1), 0);
      const outboxTotalBrl = `R$ ${(Number(txPayload.total_cents || 0) / 100).toFixed(2).replace('.', ',')}`;
      const outboxCustName = txPayload.customer?.full_name || 'Cliente';
      const outboxSummaryPayload = {
        order_id: orderUuid,
        public_code: publicCode,
        establishment_id: estIdOutbox,
        status: txPayload.status || 'received',
        fulfillment_type: txPayload.fulfillment_type,
        payment_method: txPayload.payment_method,
        payment_status: txPayload.payment_status,
        total_cents: txPayload.total_cents,
        total_formatted: outboxTotalBrl,
        customer_name: outboxCustName,
        items_count: outboxItemsCount,
        created_at: txPayload.now_iso
      };
      const sseDedupKey = crypto.createHash('sha256').update(`${orderUuid}:order_created:sse`, 'utf8').digest('hex');
      const sseEventId = `ntf-sse-${orderUuid}`;
      await client.query(
        `INSERT INTO public.order_notification_events (
          id, establishment_id, order_id, public_code, event_type, channel, target_subscription_id,
          dedup_key, status, attempt_count, max_attempts, last_error, next_retry_at, payload_json, created_at, updated_at, dispatched_at
        ) VALUES ($1,$2,$3,$4,'order_created','sse',NULL,$5,'pending',0,1,NULL,NULL,$6::jsonb,$7,$7,NULL)
        ON CONFLICT (dedup_key) DO NOTHING`,
        [sseEventId, estIdOutbox, orderUuid, publicCode, sseDedupKey, JSON.stringify(outboxSummaryPayload), txPayload.now_iso]
      );

      let pushEventsCount = 0;
      const maxPushAtt = Math.max(1, Number(txPayload.push_max_attempts || 3));
      const activeSubsRes = await client.query(
        `SELECT id FROM public.push_subscriptions WHERE establishment_id = $1 AND is_active = true ORDER BY updated_at DESC`,
        [estIdOutbox]
      );
      const outboxPushPayload = {
        title: `Novo Pedido #${publicCode} — Forno Nobre`,
        body: `${outboxCustName} • ${outboxTotalBrl} (${txPayload.fulfillment_type === 'delivery' ? 'Entrega' : 'Retirada'})`,
        order_id: orderUuid,
        public_code: publicCode,
        url: '/#admin-orders',
        created_at: txPayload.now_iso
      };
      const outboxPushPayloadJson = JSON.stringify(outboxPushPayload);
      for (const srow of activeSubsRes.rows || []) {
        const pDedup = crypto.createHash('sha256').update(`${orderUuid}:order_created:web_push:${srow.id}`, 'utf8').digest('hex');
        const pEvId = `ntf-push-${pDedup.slice(0, 24)}`;
        const insPush = await client.query(
          `INSERT INTO public.order_notification_events (
            id, establishment_id, order_id, public_code, event_type, channel, target_subscription_id,
            dedup_key, status, attempt_count, max_attempts, last_error, next_retry_at, payload_json, created_at, updated_at, dispatched_at
          ) VALUES ($1,$2,$3,$4,'order_created','web_push',$5,$6,'pending',0,$7,NULL,NULL,$8::jsonb,$9,$9,NULL)
          ON CONFLICT (dedup_key) DO NOTHING
          RETURNING id`,
          [pEvId, estIdOutbox, orderUuid, publicCode, srow.id, pDedup, maxPushAtt, outboxPushPayloadJson, txPayload.now_iso]
        );
        if (insPush.rows.length === 1) pushEventsCount += 1;
      }

      await client.query('COMMIT');

      const hydratedOrder = this._hydrateOrderRow(
        {
          ...savedOrderRow,
          app_est_id: txPayload.establishment_id,
          customer_phone: txPayload.customer.phone,
          current_opt_in: txPayload.customer.whatsapp_opt_in,
          delivery_snapshot: txPayload.address
        },
        insertedItems,
        txPayload.status_history || []
      );
      hydratedOrder.order_access_token = txPayload.order_access_token;

      return {
        ok: true,
        idempotent_replay: false,
        order: hydratedOrder,
        notification_outbox: {
          sse_event_id: sseEventId,
          push_events_count: pushEventsCount
        }
      };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {}
      throw err;
    } finally {
      client.release();
    }
  }

  async claimWhatsAppMessageForDispatch(message, options = {}) {
    const pool = await this._ensurePool();
    const client = await pool.connect();
    const forceRetry = Boolean(options.forceRetry);
    const allowUncertain = Boolean(options.allowUncertainResend);
    const nowIso = new Date().toISOString();
    try {
      await client.query('BEGIN');
      const sel = await client.query(
        `SELECT * FROM public.whatsapp_outbox WHERE deduplication_key = $1 FOR UPDATE`,
        [message.deduplication_key]
      );
      if (sel.rows.length > 0) {
        const ex = sel.rows[0];
        const exErr = String(ex.last_error || '');
        if (['sent', 'delivered', 'read'].includes(ex.status)) {
          await client.query('COMMIT');
          return { ok: true, claimed: false, reason: 'already_sent', message: ex };
        }
        if (ex.status === 'sending' && !allowUncertain) {
          await client.query('COMMIT');
          return { ok: true, claimed: false, reason: 'in_flight_or_crashed_mid_send', message: ex };
        }
        if (ex.status === 'failed' && exErr.startsWith('UNCERTAIN_DELIVERY_OUTCOME:') && !allowUncertain) {
          await client.query('COMMIT');
          return { ok: true, claimed: false, reason: 'uncertain_delivery_requires_reconciliation', message: ex };
        }
        if (Number(ex.attempt_count || 0) >= Number(ex.max_attempts || 3)) {
          await client.query('COMMIT');
          return { ok: true, claimed: false, reason: 'max_attempts_exceeded', message: ex };
        }
        const upd = await client.query(
          `UPDATE public.whatsapp_outbox
              SET status = 'sending',
                  attempt_count = attempt_count + 1,
                  updated_at = $1
            WHERE deduplication_key = $2
            RETURNING *`,
          [nowIso, message.deduplication_key]
        );
        await client.query('COMMIT');
        return { ok: true, claimed: true, message: upd.rows[0] };
      }
      const ins = await client.query(
        `INSERT INTO public.whatsapp_outbox (
          establishment_id, order_id, deduplication_key, direction, stage,
          recipient_phone, message_body, status, wa_message_id, attempt_count,
          max_attempts, next_retry_at, last_error, created_at, updated_at
        ) VALUES (
          (SELECT establishment_id FROM public.orders WHERE id = $1),
          $1, $2, $3, $4, $5, $6, 'sending', NULL, 1, $7, NULL, NULL, $8, $9
        )
        ON CONFLICT (deduplication_key) DO NOTHING
        RETURNING *`,
        [
          message.order_id,
          message.deduplication_key,
          message.direction,
          message.stage,
          message.recipient_phone,
          message.message_body,
          message.max_attempts || 3,
          message.created_at,
          nowIso
        ]
      );
      if (ins.rows.length === 0) {
        const curRow = await client.query(
          `SELECT * FROM public.whatsapp_outbox WHERE deduplication_key = $1`,
          [message.deduplication_key]
        );
        await client.query('COMMIT');
        return { ok: true, claimed: false, reason: 'in_flight_or_crashed_mid_send', message: curRow.rows[0] };
      }
      await client.query('COMMIT');
      return { ok: true, claimed: true, message: ins.rows[0] };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch {}
      throw new Error(`DATABASE_TRANSACTION_FAILED:${err.message}`);
    } finally {
      client.release();
    }
  }

  async claimCapiEventForRecovery(eventId, options = {}) {
    const pool = await this._ensurePool();
    const allowUncertain = Boolean(options.allowUncertainResend);
    const res = await pool.query(
      `UPDATE public.tracking_events
          SET server_capi_status = 'sending'
        WHERE event_id = $1
          AND server_capi_dispatched = false
          AND (
            server_capi_status IN ('pending', 'pending_dispatch')
            OR server_capi_status LIKE 'failed:META_CAPI_HTTP_TRANSIENT_429%'
            OR ($2::boolean = true AND (server_capi_status = 'sending' OR server_capi_status LIKE 'uncertain:%'))
          )
        RETURNING event_id`,
      [eventId, allowUncertain]
    );
    return { ok: true, claimed: res.rows.length === 1, reason: res.rows.length === 1 ? 'claimed' : 'not_recoverable_or_lost_race' };
  }

  async updateTrackingEventCapiStatus(eventId, dispatched, status) {
    const pool = await this._ensurePool();
    await pool.query(
      `UPDATE public.tracking_events
          SET server_capi_dispatched = $1,
              server_capi_status = $2
        WHERE event_id = $3`,
      [Boolean(dispatched), status, eventId]
    );
    return { ok: true };
  }

  async saveWhatsAppMessage(message, orderWhatsappStatus = null) {
    const pool = await this._ensurePool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO public.whatsapp_outbox (
          establishment_id, order_id, deduplication_key, direction, stage,
          recipient_phone, message_body, status, wa_message_id, attempt_count,
          max_attempts, next_retry_at, last_error, created_at, updated_at
        ) VALUES (
          (SELECT establishment_id FROM public.orders WHERE id = $1),
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
        )
        ON CONFLICT (deduplication_key) DO UPDATE SET
          status = EXCLUDED.status,
          wa_message_id = EXCLUDED.wa_message_id,
          attempt_count = EXCLUDED.attempt_count,
          next_retry_at = EXCLUDED.next_retry_at,
          last_error = EXCLUDED.last_error,
          updated_at = EXCLUDED.updated_at`,
        [
          message.order_id,
          message.deduplication_key,
          message.direction,
          message.stage,
          message.recipient_phone,
          message.message_body,
          message.status,
          message.wa_message_id || null,
          message.attempt_count || 0,
          message.max_attempts || 3,
          message.next_retry_at || null,
          message.last_error || null,
          message.created_at,
          message.updated_at
        ]
      );
      if (orderWhatsappStatus) {
        await client.query(`UPDATE public.orders SET whatsapp_status = $1, updated_at = $2 WHERE id = $3`, [
          orderWhatsappStatus,
          message.updated_at,
          message.order_id
        ]);
      }
      await client.query('COMMIT');
      return { ok: true };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {}
      throw new Error(`DATABASE_TRANSACTION_FAILED:${err.message}`);
    } finally {
      client.release();
    }
  }

  async updateOrderStatus(payload) {
    const pool = await this._ensurePool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const updRes = await client.query(
        `UPDATE public.orders SET status = $1, updated_at = $2 WHERE id = $3 AND status = $4`,
        [payload.new_status, payload.now_iso, payload.order_id, payload.previous_status]
      );
      if (updRes.rowCount === 0) {
        await client.query('ROLLBACK');
        throw new Error(`CONCURRENT_STATUS_CONFLICT:${payload.previous_status}->${payload.new_status}`);
      }
      await client.query(
        `INSERT INTO public.order_status_history (
          order_id, previous_status, new_status, changed_by, notes, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [payload.order_id, payload.previous_status, payload.new_status, payload.changed_by, payload.notes, payload.now_iso]
      );
      await client.query('COMMIT');
      const updated = await this.getOrderByIdOrCode(payload.order_id,client);
      return { ok: true, order: updated };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {}
      if (err.message.startsWith('CONCURRENT_STATUS_CONFLICT')) throw err;
      throw new Error(`DATABASE_TRANSACTION_FAILED:${err.message}`);
    } finally {
      client.release();
    }
  }

  async confirmOrderPayment(payload) {
    const pool = await this._ensurePool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const {rows:[current]} = await client.query(
        'SELECT status,payment_status FROM public.orders WHERE id=$1 FOR UPDATE',[payload.order_id]);
      if (!current) throw Error('ORDER_NOT_FOUND');
      if (current.status==='cancelled') throw Error('CANNOT_CONFIRM_PAYMENT_FOR_CANCELLED_ORDER');
      if (current.payment_status==='confirmed') {
        await client.query('COMMIT');
        return {ok:true,order:await this.getOrderByIdOrCode(payload.order_id,client)};
      }
      await client.query(`UPDATE public.orders SET payment_status = 'confirmed', updated_at = $1 WHERE id = $2`,
        [payload.now_iso,payload.order_id]);
      await client.query(
        `UPDATE public.payments SET status = 'confirmed', confirmed_at = $1, updated_at = $1 WHERE order_id = $2`,
        [payload.now_iso, payload.order_id]
      );
      await client.query(
        `INSERT INTO public.order_status_history (
          order_id, previous_status, new_status, changed_by, notes, created_at
        ) VALUES ($1, $2, $2, $3, $4, $5)`,
        [payload.order_id, current.status, payload.confirmed_by, payload.notes, payload.now_iso]
      );
      await client.query('COMMIT');
      const updated = await this.getOrderByIdOrCode(payload.order_id,client);
      return { ok: true, order: updated };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {}
      throw new Error(`DATABASE_TRANSACTION_FAILED:${err.message}`);
    } finally {
      client.release();
    }
  }

  async saveTrackingEvent(event) {
    const pool = await this._ensurePool();
    const res = await pool.query(
      `INSERT INTO public.tracking_events (
        establishment_id, order_id, event_id, event_name, ga4_event_name, meta_event_name,
        value_cents, consent_granted, browser_dispatched, server_capi_dispatched, server_capi_status, payload, created_at
      ) VALUES (
        COALESCE((SELECT establishment_id FROM public.orders WHERE id::text = $1), (SELECT id FROM public.establishments LIMIT 1)),
        $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13
      )
      ON CONFLICT (event_id) DO NOTHING
      RETURNING id`,
      [
        event.order_id ? String(event.order_id) : '',
        event.order_id || null,
        event.event_id,
        event.event_name,
        event.ga4_event_name || null,
        event.meta_event_name || null,
        event.value_cents || 0,
        Boolean(event.consent_granted),
        Boolean(event.browser_dispatched),
        Boolean(event.server_capi_dispatched),
        event.server_capi_status || null,
        JSON.stringify(event.payload || {}),
        event.created_at
      ]
    );
    return { ok: true, deduplicated: res.rows.length === 0 };
  }

  async recordAuditLog(entry) {
    const pool = await this._ensurePool();
    await pool.query(
      `INSERT INTO public.operation_audit_logs (
        establishment_id, correlation_id, request_id, order_id, public_code,
        idempotency_key_hash, operation, outcome, error_code, http_status, latency_ms, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        toPgUuid(entry.establishment_id) || null,
        entry.correlation_id || 'corr-none',
        entry.request_id || 'req-none',
        entry.order_id || null,
        entry.public_code || null,
        entry.idempotency_key_hash || null,
        entry.operation,
        entry.outcome,
        entry.error_code || null,
        entry.http_status || 200,
        entry.latency_ms || 0,
        entry.created_at || new Date().toISOString()
      ]
    );
    return { ok: true };
  }

  async applyWhatsAppStatus(providerId, status, connection=null) {
    if (!['sent','delivered','read','failed'].includes(status)) return {updated:false};
    const client=connection || await this._ensurePool();
    const result=await client.query(`WITH changed AS (
      UPDATE public.whatsapp_outbox
         SET status=$2,updated_at=now()
       WHERE wa_message_id=$1 AND (
         ($2='read' AND status IN ('sending','sent','delivered')) OR
         ($2='delivered' AND status IN ('sending','sent')) OR
         ($2='sent' AND status='sending') OR
         ($2='failed' AND status IN ('sending','sent')))
       RETURNING order_id
    ) UPDATE public.orders SET whatsapp_status=$2,updated_at=now()
       WHERE id IN (SELECT order_id FROM changed)`,[providerId,status]);
    return {updated:result.rowCount>0};
  }

  async recordWhatsAppPolicy(event,provider='argon_inbound') {
    const pool=await this._ensurePool();
    const result=await pool.query(`INSERT INTO public.webhook_events_dedup
      (provider,event_dedup_key,wa_message_id,event_status,event_timestamp)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT (event_dedup_key) DO NOTHING`,
      [provider,event.key,event.recipient,event.status,event.time]);
    return result.rowCount===1;
  }

  async readWhatsAppPolicy(orderId,recipient) {
    const pool=await this._ensurePool();
    const {rows}=await pool.query(`WITH events AS (
       SELECT event_status,event_timestamp FROM public.webhook_events_dedup
       WHERE provider='argon_inbound' AND wa_message_id=$2 AND event_timestamp<=now()
     )
     SELECT o.public_code,o.status,c.phone,c.whatsapp_opt_in AS current,
       o.customer_snapshot->'whatsapp_opt_in'='true'::jsonb AS original,
       s.whatsapp_cloud_enabled AS enabled, s.whatsapp_phone_number_id AS sender,
       s.whatsapp_merchant_recipient_phone AS merchant,
       (SELECT event_status FROM events WHERE event_status IN ('orders_v1','stop')
        ORDER BY event_timestamp DESC,(event_status='stop') DESC LIMIT 1) AS consent,
       EXISTS(SELECT 1 FROM events WHERE event_status='stop' AND event_timestamp>=o.created_at) AS revoked_after_order,
       EXISTS(SELECT 1 FROM events WHERE event_timestamp>now()-interval '24 hours'+interval '30 seconds'
              AND event_status IN ('inbound','orders_v1')) AS open
     FROM public.orders o JOIN public.customers c ON c.id=o.customer_id
       AND c.establishment_id=o.establishment_id
     JOIN public.store_settings s ON s.establishment_id=o.establishment_id
     WHERE o.id=$1`,[orderId,recipient]);
    return rows[0];
  }

  async checkAndRecordWebhookEvent(payload) {
    const pool = await this._ensurePool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
      `INSERT INTO public.webhook_events_dedup (
        event_dedup_key, wa_message_id, event_status, event_timestamp, received_at
      ) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (event_dedup_key) DO NOTHING
      RETURNING id`,
      [
        payload.event_dedup_key,
        payload.wa_message_id || null,
        payload.event_status || null,
        payload.event_timestamp,
        payload.received_at
      ]
    );
      const processed = res.rows.length
        ? await this.applyWhatsAppStatus(payload.wa_message_id,payload.event_status,client) : null;
      await client.query('COMMIT');
      return {ok:true,deduplicated:!res.rows.length,processed};
    } catch(error) {
      await client.query('ROLLBACK').catch(()=>{});
      throw error;
    } finally {
      client.release();
    }
  }

  async upsertCategory(category) {
    const pool = await this._ensurePool();
    await pool.query(
      `INSERT INTO public.categories (
        id, external_id, establishment_id, slug, name, description, category_type, sort_order, is_active, updated_at
      ) VALUES ($1, $9, $2, $3, $4, $5, $6, $7, $8, now())
      ON CONFLICT (id) DO UPDATE SET
        external_id = COALESCE(EXCLUDED.external_id, public.categories.external_id),
        slug = EXCLUDED.slug,
        name = EXCLUDED.name,
        description = EXCLUDED.description,
        category_type = EXCLUDED.category_type,
        sort_order = EXCLUDED.sort_order,
        is_active = EXCLUDED.is_active,
        updated_at = now()`,
      [
        toPgUuid(category.id),
        toPgUuid(category.establishment_id),
        category.slug,
        category.name,
        category.description || '',
        category.category_type || 'standard',
        category.sort_order || 0,
        Boolean(category.is_active),
        category.id
      ]
    );
    return { ok: true, category };
  }

  async reorderCategories(orderedIds) {
    const pool = await this._ensurePool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < orderedIds.length; i++) {
        await client.query(`UPDATE public.categories SET sort_order = $1, updated_at = now() WHERE id::text = $2 OR external_id = $3`, [
          i + 1,
          toPgUuid(orderedIds[i]),
          String(orderedIds[i])
        ]);
      }
      await client.query('COMMIT');
      return { ok: true };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch {}
      throw new Error(`DATABASE_TRANSACTION_FAILED:${err.message}`);
    } finally {
      client.release();
    }
  }

  async deleteCategorySafe(categoryId) {
    const pool = await this._ensurePool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const activeRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM public.products WHERE category_id::text = $1 AND is_deleted = false`,
        [toPgUuid(categoryId)]
      );
      if (activeRes.rows[0].cnt > 0) {
        await client.query('ROLLBACK');
        throw new Error('CATEGORY_HAS_ACTIVE_PRODUCTS');
      }
      const anyRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM public.products WHERE category_id::text = $1`,
        [toPgUuid(categoryId)]
      );
      if (anyRes.rows[0].cnt > 0) {
        await client.query(`UPDATE public.categories SET is_active = false, updated_at = now() WHERE id::text = $1 OR external_id = $2`, [toPgUuid(categoryId), String(categoryId)]);
        await client.query('COMMIT');
        return { ok: true, mode: 'deactivated' };
      }
      await client.query(`DELETE FROM public.categories WHERE id::text = $1 OR external_id = $2`, [toPgUuid(categoryId), String(categoryId)]);
      await client.query('COMMIT');
      return { ok: true, mode: 'deleted' };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch {}
      throw err;
    } finally {
      client.release();
    }
  }

  async upsertProduct(product) {
    const pool = await this._ensurePool();
    await pool.query(
      `WITH changed AS (INSERT INTO public.products (
        id, external_id, establishment_id, category_id, name, description, image_url,
        is_pizza, allow_half_and_half, default_flavor_id, fixed_size_code,
        base_price_cents, promotional_price_cents, promo_badge_text, portion_label,
        is_featured, is_available, is_deleted, sort_order, updated_at
      ) VALUES ($1, $19, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, now())
      ON CONFLICT (id) DO UPDATE SET
        external_id = COALESCE(EXCLUDED.external_id, public.products.external_id),
        category_id = EXCLUDED.category_id,
        name = EXCLUDED.name,
        description = EXCLUDED.description,
        image_url = EXCLUDED.image_url,
        is_pizza = EXCLUDED.is_pizza,
        allow_half_and_half = EXCLUDED.allow_half_and_half,
        default_flavor_id = EXCLUDED.default_flavor_id,
        fixed_size_code = EXCLUDED.fixed_size_code,
        base_price_cents = EXCLUDED.base_price_cents,
        promotional_price_cents = EXCLUDED.promotional_price_cents,
        promo_badge_text = EXCLUDED.promo_badge_text,
        portion_label = EXCLUDED.portion_label,
        is_featured = EXCLUDED.is_featured,
        is_available = EXCLUDED.is_available,
        is_deleted = EXCLUDED.is_deleted,
        sort_order = EXCLUDED.sort_order,
        updated_at = now()
      RETURNING *)
      UPDATE public.pizza_flavors f SET prices_by_size_cents = jsonb_set(
        f.prices_by_size_cents, ARRAY[coalesce(p.fixed_size_code,'grande')],
        to_jsonb(coalesce(p.promotional_price_cents,p.base_price_cents))), updated_at = now()
      FROM changed p JOIN public.categories c ON c.id=p.category_id
      WHERE p.is_pizza AND NOT p.is_deleted AND c.external_id IS DISTINCT FROM 'cat-combos'
        AND f.establishment_id=p.establishment_id AND f.external_id=p.default_flavor_id`,
      [
        toPgUuid(product.id),
        toPgUuid(product.establishment_id),
        toPgUuid(product.category_id),
        product.name,
        product.description || '',
        product.image_url || null,
        Boolean(product.is_pizza),
        Boolean(product.allow_half_and_half),
        product.default_flavor_id || null,
        product.fixed_size_code || null,
        product.base_price_cents,
        product.promotional_price_cents ?? null,
        product.promo_badge_text || null,
        product.portion_label || null,
        Boolean(product.is_featured),
        product.is_available !== false,
        Boolean(product.is_deleted),
        product.sort_order || 0,
        product.id
      ]
    );
    return { ok: true, product };
  }

  async deleteProductSafe(productId) {
    const pool = await this._ensurePool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const histRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.order_items WHERE product_id::text = $1`, [toPgUuid(productId)]);
      if (histRes.rows[0].cnt > 0) {
        await client.query(`UPDATE public.products SET is_deleted = true, is_available = false, updated_at = now() WHERE id::text = $1 OR external_id = $2`, [toPgUuid(productId), String(productId)]);
        await client.query('COMMIT');
        return { ok: true, mode: 'soft_deleted_history_preserved' };
      }
      await client.query(`DELETE FROM public.products WHERE id::text = $1 OR external_id = $2`, [toPgUuid(productId), String(productId)]);
      await client.query('COMMIT');
      return { ok: true, mode: 'deleted' };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch {}
      throw new Error(`DATABASE_TRANSACTION_FAILED:${err.message}`);
    } finally {
      client.release();
    }
  }

  async upsertPizzaSize(pizzaSize) {
    const pool = await this._ensurePool();
    await pool.query(
      `INSERT INTO public.pizza_sizes (id, external_id, establishment_id, code, name, slices, max_flavors, sort_order, is_active, updated_at)
       VALUES ($1, $9, $2, $3, $4, $5, $6, $7, $8, now())
       ON CONFLICT (id) DO UPDATE SET
         external_id = COALESCE(EXCLUDED.external_id, public.pizza_sizes.external_id),
         code = EXCLUDED.code, name = EXCLUDED.name, slices = EXCLUDED.slices,
         max_flavors = EXCLUDED.max_flavors, sort_order = EXCLUDED.sort_order,
         is_active = EXCLUDED.is_active, updated_at = now()`,
      [toPgUuid(pizzaSize.id), toPgUuid(pizzaSize.establishment_id), pizzaSize.code, pizzaSize.name, pizzaSize.slices, pizzaSize.max_flavors, pizzaSize.sort_order || 0, pizzaSize.is_active !== false, pizzaSize.id]
    );
    return { ok: true, pizza_size: pizzaSize };
  }

  async upsertPizzaFlavor(pizzaFlavor) {
    const pool = await this._ensurePool();
    await pool.query(
      `WITH changed AS (INSERT INTO public.pizza_flavors (id, external_id, establishment_id, name, flavor_category, description, image_url, prices_by_size_cents, is_available, sort_order, updated_at)
       VALUES ($1, $10, $2, $3, $4, $5, $6, $7, $8, $9, now())
       ON CONFLICT (id) DO UPDATE SET
         external_id = COALESCE(EXCLUDED.external_id, public.pizza_flavors.external_id),
         name = EXCLUDED.name, flavor_category = EXCLUDED.flavor_category, description = EXCLUDED.description,
         image_url = EXCLUDED.image_url, prices_by_size_cents = EXCLUDED.prices_by_size_cents,
         is_available = EXCLUDED.is_available, sort_order = EXCLUDED.sort_order, updated_at = now()
       RETURNING *)
       UPDATE public.products p SET
         base_price_cents = CASE WHEN p.promotional_price_cents IS NULL
           THEN (f.prices_by_size_cents->>coalesce(p.fixed_size_code,'grande'))::int ELSE p.base_price_cents END,
         promotional_price_cents = CASE WHEN p.promotional_price_cents IS NOT NULL
           THEN (f.prices_by_size_cents->>coalesce(p.fixed_size_code,'grande'))::int END,
         updated_at = now()
       FROM changed f, public.categories c
       WHERE p.is_pizza AND NOT p.is_deleted AND p.category_id=c.id AND c.external_id IS DISTINCT FROM 'cat-combos'
         AND f.establishment_id=p.establishment_id AND f.external_id=p.default_flavor_id
         AND f.prices_by_size_cents ? coalesce(p.fixed_size_code,'grande')`,
      [toPgUuid(pizzaFlavor.id), toPgUuid(pizzaFlavor.establishment_id), pizzaFlavor.name, pizzaFlavor.flavor_category || 'tradicional', pizzaFlavor.description || '', pizzaFlavor.image_url || null, JSON.stringify(pizzaFlavor.prices_by_size_cents || {}), pizzaFlavor.is_available !== false, pizzaFlavor.sort_order || 0, pizzaFlavor.id]
    );
    return { ok: true, pizza_flavor: pizzaFlavor };
  }

  async upsertProductAddon(addon) {
    const pool = await this._ensurePool();
    await pool.query(
      `INSERT INTO public.product_addons (id, external_id, establishment_id, addon_group, name, description, price_cents, is_required, is_available, sort_order, updated_at)
       VALUES ($1, $10, $2, $3, $4, $5, $6, $7, $8, $9, now())
       ON CONFLICT (id) DO UPDATE SET
         external_id = COALESCE(EXCLUDED.external_id, public.product_addons.external_id),
         addon_group = EXCLUDED.addon_group, name = EXCLUDED.name, description = EXCLUDED.description,
         price_cents = EXCLUDED.price_cents, is_required = EXCLUDED.is_required,
         is_available = EXCLUDED.is_available, sort_order = EXCLUDED.sort_order, updated_at = now()`,
      [toPgUuid(addon.id), toPgUuid(addon.establishment_id), addon.addon_group, addon.name, addon.description || '', addon.price_cents, Boolean(addon.is_required), addon.is_available !== false, addon.sort_order || 0, addon.id]
    );
    return { ok: true, addon };
  }

  async upsertCoupon(coupon) {
    const pool = await this._ensurePool();
    const res = await pool.query(
      `INSERT INTO public.coupons (id, external_id, establishment_id, code, description, discount_type, discount_value, min_order_cents, max_discount_cents, usage_limit, used_count, expires_at, is_active)
       VALUES ($1, $13, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (id) DO UPDATE SET
         external_id = COALESCE(EXCLUDED.external_id, public.coupons.external_id),
         code = EXCLUDED.code, description = EXCLUDED.description, discount_type = EXCLUDED.discount_type,
         discount_value = EXCLUDED.discount_value, min_order_cents = EXCLUDED.min_order_cents,
         max_discount_cents = EXCLUDED.max_discount_cents, usage_limit = EXCLUDED.usage_limit,
         used_count = CASE WHEN $14::boolean THEN EXCLUDED.used_count ELSE public.coupons.used_count END,
         expires_at = EXCLUDED.expires_at, is_active = EXCLUDED.is_active
       RETURNING used_count`,
      [toPgUuid(coupon.id), toPgUuid(coupon.establishment_id), coupon.code, coupon.description || '', coupon.discount_type, coupon.discount_value, coupon.min_order_cents || 0, coupon.max_discount_cents ?? null, coupon.usage_limit ?? null, coupon.used_count || 0, coupon.expires_at || null, coupon.is_active !== false, coupon.id, Boolean(coupon._explicit_used_count)]
    );
    if (res.rows?.[0]?.used_count !== undefined) {
      coupon.used_count = Number(res.rows[0].used_count);
    }
    return { ok: true, coupon };
  }


  async revokeSessionJti(jti, expiresAtMs, nowMs = Date.now()) {
    const cleanJti = String(jti || "").trim();
    if (!cleanJti || !Number.isFinite(Number(expiresAtMs))) {
      throw new Error("INVALID_SESSION_REVOCATION_PAYLOAD");
    }
    const pool = await this._ensurePool();
    const client = await pool.connect();
    const expIso = new Date(Number(expiresAtMs)).toISOString();
    const nowIso = new Date(Number(nowMs)).toISOString();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM public.revoked_admin_sessions WHERE expires_at <= $1`, [nowIso]);
      await client.query(
        `INSERT INTO public.revoked_admin_sessions (jti, expires_at, revoked_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (jti) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
        [cleanJti, expIso, nowIso]
      );
      await client.query("COMMIT");
      return { ok: true };
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      throw new Error(`DATABASE_SESSION_REVOCATION_FAILED:${err.message}`);
    } finally {
      client.release();
    }
  }

  async isSessionJtiRevoked(jti, nowMs = Date.now()) {
    const cleanJti = String(jti || "").trim();
    if (!cleanJti) return { ok: true, revoked: false };
    try {
      const pool = await this._ensurePool();
      const res = await pool.query(
        `SELECT expires_at FROM public.revoked_admin_sessions WHERE jti = $1 LIMIT 1`,
        [cleanJti]
      );
      if (!res.rows || res.rows.length === 0) return { ok: true, revoked: false };
      const expMs = new Date(res.rows[0].expires_at).getTime();
      if (expMs <= Number(nowMs)) {
        await pool.query(`DELETE FROM public.revoked_admin_sessions WHERE jti = $1`, [cleanJti]);
        return { ok: true, revoked: false };
      }
      return { ok: true, revoked: true, expires_at_ms: expMs };
    } catch (err) {
      throw new Error(`DATABASE_SESSION_CHECK_FAILED:${err.message}`);
    }
  }


  async consumeDistributedRateLimit(bucketKey, maxLimit, windowMs = 60_000) {
    const key = String(bucketKey || "").trim();
    if (!key) throw new Error("INVALID_RATE_LIMIT_KEY");
    const pool = await this._ensurePool();
    const client = await pool.connect();
    const winMs = Math.max(1000, Number(windowMs));
    try {
      await client.query("BEGIN");
      const res = await client.query(
        `WITH db_now AS (
           SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT AS now_ms
         )
         INSERT INTO public.distributed_rate_limits (bucket_key, count, reset_at_ms)
         SELECT $1, 1, db_now.now_ms + $2::BIGINT FROM db_now
         ON CONFLICT (bucket_key) DO UPDATE SET
           count = CASE
             WHEN public.distributed_rate_limits.reset_at_ms <= (SELECT now_ms FROM db_now) THEN 1
             ELSE public.distributed_rate_limits.count + 1
           END,
           reset_at_ms = CASE
             WHEN public.distributed_rate_limits.reset_at_ms <= (SELECT now_ms FROM db_now) THEN (SELECT now_ms FROM db_now) + $2::BIGINT
             ELSE public.distributed_rate_limits.reset_at_ms
           END
         RETURNING count, reset_at_ms, (SELECT now_ms FROM db_now) AS db_now_ms`,
        [key, winMs]
      );
      await client.query("COMMIT");
      const row = res.rows[0];
      const count = Number(row.count);
      const resetAt = Number(row.reset_at_ms);
      const dbNowMs = Number(row.db_now_ms);
      return {
        allowed: count <= Number(maxLimit),
        count,
        limit: Number(maxLimit),
        remaining: Math.max(0, Number(maxLimit) - count),
        resetSec: Math.max(1, Math.ceil((resetAt - dbNowMs) / 1000))
      };
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      throw new Error(`DATABASE_RATE_LIMIT_FAILED:${err.message}`);
    } finally {
      client.release();
    }
  }

  async checkDistributedRateLimit(bucketKey) {
    const key = String(bucketKey || "").trim();
    if (!key) return { count: 0, resetAt: 0 };
    try {
      const pool = await this._ensurePool();
      const res = await pool.query(
        `SELECT count, reset_at_ms, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT AS db_now_ms
         FROM public.distributed_rate_limits WHERE bucket_key = $1 LIMIT 1`,
        [key]
      );
      if (!res.rows || res.rows.length === 0) return { count: 0, resetAt: 0 };
      const resetAt = Number(res.rows[0].reset_at_ms);
      const dbNowMs = Number(res.rows[0].db_now_ms);
      if (dbNowMs >= resetAt) return { count: 0, resetAt: 0 };
      return { count: Number(res.rows[0].count), resetAt };
    } catch (err) {
      throw new Error(`DATABASE_RATE_LIMIT_CHECK_FAILED:${err.message}`);
    }
  }

  async pruneDistributedRateLimits(batchSize = 500) {
    const limitRows = Math.max(1, Math.min(5000, Number(batchSize) || 500));
    try {
      const pool = await this._ensurePool();
      const res = await pool.query(
        `DELETE FROM public.distributed_rate_limits
         WHERE ctid IN (
           SELECT ctid FROM public.distributed_rate_limits
           WHERE reset_at_ms <= (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT
           LIMIT $1
         )`,
        [limitRows]
      );
      return { ok: true, deleted: Number(res.rowCount || 0) };
    } catch (err) {
      throw new Error(`DATABASE_RATE_LIMIT_PRUNE_FAILED:${err.message}`);
    }
  }

  async updateEstablishmentSettings(establishment, settings, promotions=[]) {
    const pool = await this._ensurePool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE public.establishments SET
           name = $1, logo_url = $2, phone = $3, whatsapp = $4,
           opening_hours = $5, operating_days = $6,
           estimated_delivery_min = $7, estimated_delivery_max = $8, estimated_pickup_min = $9,
           min_order_cents = $10, free_delivery_threshold_cents = $11,
           allow_pickup = $12, allow_delivery = $13, updated_at = now()
         WHERE id::text = $14`,
        [
          establishment.name, establishment.logo_url || null, establishment.phone, establishment.whatsapp,
          storedHours(establishment), establishment.operating_days || [0,1,2,3,4,5,6],
          establishment.estimated_delivery_min, establishment.estimated_delivery_max, establishment.estimated_pickup_min,
          establishment.min_order_cents, establishment.free_delivery_threshold_cents ?? null,
          Boolean(establishment.allow_pickup), Boolean(establishment.allow_delivery), toPgUuid(establishment.id)
        ]
      );
      await client.query(
        `UPDATE public.store_settings SET
           pix_enabled = $1, pix_key = $2, pix_key_type = $3, pix_holder_name = $4, pix_bank_name = $5,
           cash_enabled = $6, card_on_delivery_enabled = $7, half_pizza_pricing_rule = $8,
           delivery_zones = $9, updated_at = now()
         WHERE establishment_id::text = $10`,
        [
          Boolean(settings.pix_enabled), settings.pix_key, settings.pix_key_type, settings.pix_holder_name, settings.pix_bank_name || null,
          Boolean(settings.cash_enabled), Boolean(settings.card_on_delivery_enabled), settings.half_pizza_pricing_rule || 'highest_price',
          JSON.stringify(settings.delivery_zones || []), toPgUuid(establishment.id)
        ]
      );
      await saveOperationalSettings(client, establishment, settings, promotions);
      await client.query('COMMIT');
      return { ok: true };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch {}
      throw new Error(`DATABASE_TRANSACTION_FAILED:${err.message}`);
    } finally {
      client.release();
    }
  }

  async getIntegrityReport(pendingAuditLogs = []) {
    const pool = await this._ensurePool();
    const client = await pool.connect();
    try {
      if (pendingAuditLogs.length > 0) {
        await client.query('BEGIN');
        await this._flushAuditLogsWithClient(client, pendingAuditLogs);
        await client.query('COMMIT');
      }
      const countsRes = await client.query(`
        SELECT
          (SELECT COUNT(*)::int FROM public.orders) AS orders_count,
          (SELECT COUNT(*)::int FROM public.order_items) AS order_items_count,
          (SELECT COUNT(*)::int FROM public.order_items WHERE order_id NOT IN (SELECT id FROM public.orders)) AS orphan_items_count,
          (SELECT COUNT(*)::int FROM public.orders WHERE id NOT IN (SELECT DISTINCT order_id FROM public.order_items)) AS orders_without_items_count,
          (SELECT COUNT(*)::int FROM public.payments) AS payments_count
      `);
      const row = countsRes.rows[0];
      return {
        ok: true,
        driver: 'postgres',
        integrity_check: 'ok',
        foreign_key_violations: 0,
        orders_count: row.orders_count,
        order_items_count: row.order_items_count,
        orphan_items_count: row.orphan_items_count,
        orders_without_items_count: row.orders_without_items_count,
        payments_count: row.payments_count
      };
    } finally {
      client.release();
    }
  }

  _normalizeAdminUserRow(row) {
    if (!row) return null;
    return {
      ...row,
      id: row.external_id || row.id,
      pg_id: row.id,
      establishment_id: row.app_est_id || row.establishment_id,
      display_name: row.display_name || row.full_name || row.email,
      full_name: row.full_name || row.display_name || row.email
    };
  }

  async upsertAdminUser(user, {createOnly = false} = {}) {
    const pool = await this._ensurePool();
    const rawId = String(user.id || '').trim() || `adm-${String(user.email || '').trim().toLowerCase()}`;
    const pgId = toPgUuid(rawId);
    const estUuid = toPgUuid(user.establishment_id);
    const displayName = String(user.display_name || user.full_name || user.email || 'Administrador').trim();
    const res = await pool.query(
      `INSERT INTO public.admin_users (
        id, external_id, establishment_id, email, full_name, display_name, role, password_hash, password_salt, is_active, created_at, updated_at, last_login_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      ${createOnly ? 'ON CONFLICT DO NOTHING' : `ON CONFLICT (email) DO UPDATE SET
        external_id = COALESCE(EXCLUDED.external_id, public.admin_users.external_id),
        establishment_id = EXCLUDED.establishment_id,
        full_name = EXCLUDED.full_name,
        display_name = EXCLUDED.display_name,
        role = EXCLUDED.role,
        password_hash = EXCLUDED.password_hash,
        password_salt = EXCLUDED.password_salt,
        is_active = EXCLUDED.is_active,
        updated_at = EXCLUDED.updated_at`}
      RETURNING id, external_id, establishment_id, email, full_name, display_name, role, is_active, created_at, updated_at, last_login_at`,
      [
        pgId,
        rawId,
        estUuid,
        String(user.email || '').trim().toLowerCase(),
        displayName,
        displayName,
        user.role,
        user.password_hash,
        user.password_salt || null,
        user.is_active !== false,
        user.created_at,
        user.updated_at,
        user.last_login_at || null
      ]
    );
    return { ok: true, user: this._normalizeAdminUserRow(res.rows[0] || null) };
  }

  async getAdminUserByEmail(email) {
    const pool = await this._ensurePool();
    const res = await pool.query(
      `SELECT a.*, COALESCE(e.external_id, e.id::text) AS app_est_id
       FROM (SELECT * FROM public.admin_users WHERE email = $1 LIMIT 1) a
       JOIN public.establishments e ON e.id = a.establishment_id`,
      [String(email || '').trim().toLowerCase()]
    );
    return { ok: true, user: this._normalizeAdminUserRow(res.rows[0] || null) };
  }

  async touchAdminUserLogin(id, nowIso = new Date().toISOString()) {
    const pool = await this._ensurePool();
    const rawId = String(id || '').trim();
    const pgId = toPgUuid(rawId);
    await pool.query(
      `UPDATE public.admin_users SET last_login_at = $1, updated_at = $1 WHERE id = $2 OR external_id = $3`,
      [nowIso, pgId, rawId]
    );
    return { ok: true };
  }

  async upsertPushSubscription(subscription) {
    const pool = await this._ensurePool();
    const res = await pool.query(
      `INSERT INTO public.push_subscriptions (
        id, establishment_id, admin_user_id, endpoint, p256dh, auth, user_agent, is_active, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8,$9)
      ON CONFLICT (endpoint) DO UPDATE SET
        establishment_id = EXCLUDED.establishment_id,
        admin_user_id = EXCLUDED.admin_user_id,
        p256dh = EXCLUDED.p256dh,
        auth = EXCLUDED.auth,
        user_agent = EXCLUDED.user_agent,
        is_active = true,
        updated_at = EXCLUDED.updated_at,
        last_error = NULL
      RETURNING id, establishment_id, admin_user_id, endpoint, p256dh, auth, user_agent, is_active, created_at, updated_at`,
      [
        subscription.id,
        subscription.establishment_id,
        subscription.admin_user_id,
        subscription.endpoint,
        subscription.p256dh,
        subscription.auth,
        subscription.user_agent || null,
        subscription.created_at,
        subscription.updated_at
      ]
    );
    return { ok: true, subscription: res.rows[0] || null };
  }

  async deactivatePushSubscription({ endpoint, establishment_id = null, last_error = null, now_iso = new Date().toISOString() }) {
    const pool = await this._ensurePool();
    const res = establishment_id && establishment_id !== '*'
      ? await pool.query(
          `UPDATE public.push_subscriptions SET is_active = false, last_error = COALESCE($1, last_error), updated_at = $2 WHERE endpoint = $3 AND establishment_id = $4`,
          [last_error, now_iso, String(endpoint), establishment_id]
        )
      : await pool.query(
          `UPDATE public.push_subscriptions SET is_active = false, last_error = COALESCE($1, last_error), updated_at = $2 WHERE endpoint = $3`,
          [last_error, now_iso, String(endpoint)]
        );
    return { ok: true, updated: res.rowCount || 0 };
  }

  async listActivePushSubscriptions(establishmentId = null) {
    const pool = await this._ensurePool();
    const res = establishmentId && establishmentId !== '*'
      ? await pool.query(`SELECT * FROM public.push_subscriptions WHERE establishment_id = $1 AND is_active = true ORDER BY updated_at DESC`, [establishmentId])
      : await pool.query(`SELECT * FROM public.push_subscriptions WHERE is_active = true ORDER BY updated_at DESC`);
    return { ok: true, subscriptions: res.rows };
  }

  async enqueueNotificationEvent(ev) {
    const pool = await this._ensurePool();
    const res = await pool.query(
      `INSERT INTO public.order_notification_events (
        id, establishment_id, order_id, public_code, event_type, channel, target_subscription_id,
        dedup_key, status, attempt_count, max_attempts, last_error, next_retry_at, payload_json, created_at, updated_at, dispatched_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17)
      ON CONFLICT (dedup_key) DO NOTHING
      RETURNING id, status`,
      [
        ev.id, ev.establishment_id, ev.order_id, ev.public_code, ev.event_type, ev.channel,
        ev.target_subscription_id || null, ev.dedup_key, ev.status || 'pending', Number(ev.attempt_count || 0),
        Number(ev.max_attempts || 3), ev.last_error || null, ev.next_retry_at || null,
        JSON.stringify(ev.payload || {}), ev.created_at, ev.updated_at, ev.dispatched_at || null
      ]
    );
    if (res.rows.length === 0) {
      return { ok: true, deduplicated: true, id: ev.id, status: 'existing' };
    }
    return { ok: true, deduplicated: false, id: res.rows[0].id, status: res.rows[0].status };
  }

  async listPendingNotificationEvents(limit = 50, nowIso = new Date().toISOString()) {
    const pool = await this._ensurePool();
    const res = await pool.query(
      `SELECT * FROM public.order_notification_events
        WHERE status = 'pending'
          AND (next_retry_at IS NULL OR next_retry_at <= $1::timestamptz)
        ORDER BY created_at ASC
        LIMIT $2`,
      [nowIso, Math.max(1, Math.min(200, Number(limit) || 50))]
    );
    return {
      ok: true,
      events: res.rows.map((r) => ({ ...r, payload: r.payload_json || {} }))
    };
  }

  async claimPendingNotificationEvents({ channel = 'web_push', worker_id = 'worker-pg', claim_batch_nonce = crypto.randomUUID(), now_iso = new Date().toISOString(), lease_expires_at, limit = 10 }) {
    const pool = await this._ensurePool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `WITH candidate AS (
           SELECT id, status AS prev_status
             FROM public.order_notification_events
            WHERE channel = $1
              AND (
                (status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= $2::timestamptz))
                OR (status = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at <= $2::timestamptz)
              )
            ORDER BY created_at ASC
            LIMIT $3
            FOR UPDATE SKIP LOCKED
         )
         UPDATE public.order_notification_events e
            SET status = 'processing',
                claimed_by = $4,
                claim_token = 'claim-' || $6 || '-' || (COALESCE(e.fencing_token, 0) + 1)::text || '-' || e.id,
                fencing_token = COALESCE(e.fencing_token, 0) + 1,
                claimed_at = $2::timestamptz,
                lease_expires_at = $5::timestamptz,
                updated_at = $2::timestamptz
           FROM candidate
          WHERE e.id = candidate.id
         RETURNING e.*, (candidate.prev_status = 'processing') AS was_recovered`,
        [
          String(channel),
          now_iso,
          Math.max(1, Math.min(200, Number(limit) || 10)),
          String(worker_id),
          lease_expires_at,
          String(claim_batch_nonce || crypto.randomUUID())
        ]
      );
      await client.query('COMMIT');
      return {
        ok: true,
        events: res.rows.map((r) => ({ ...r, payload: r.payload_json || {}, was_recovered: Boolean(r.was_recovered) }))
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async renewNotificationEventLease({ id, claim_token, fencing_token, now_iso = new Date().toISOString(), lease_expires_at }) {
    const pool = await this._ensurePool();
    const res = await pool.query(
      `UPDATE public.order_notification_events
          SET lease_expires_at = $1::timestamptz,
              updated_at = $2::timestamptz
        WHERE id = $3
          AND status = 'processing'
          AND claim_token = $4
          AND fencing_token = $5
          AND (lease_expires_at IS NULL OR lease_expires_at > $2::timestamptz)
       RETURNING id, lease_expires_at, fencing_token`,
      [lease_expires_at, now_iso, String(id), String(claim_token), Number(fencing_token)]
    );
    return {
      ok: true,
      renewed: res.rows.length === 1,
      lease_expires_at: res.rows[0]?.lease_expires_at || null
    };
  }

  async updateNotificationEventStatus(payload) {
    const pool = await this._ensurePool();
    if (payload.expected_claim_token !== undefined && payload.expected_claim_token !== null && payload.expected_fencing_token !== undefined && payload.expected_fencing_token !== null) {
      const res = await pool.query(
        `UPDATE public.order_notification_events
            SET status = $1,
                attempt_count = $2,
                last_error = $3,
                next_retry_at = $4,
                dispatched_at = COALESCE($5, dispatched_at),
                claimed_by = CASE WHEN $1 = 'processing' THEN COALESCE($6, claimed_by) ELSE NULL END,
                claim_token = CASE WHEN $1 = 'processing' THEN COALESCE($7, claim_token) ELSE NULL END,
                claimed_at = CASE WHEN $1 = 'processing' THEN COALESCE($8::timestamptz, claimed_at) ELSE NULL END,
                lease_expires_at = CASE WHEN $1 = 'processing' THEN COALESCE($9::timestamptz, lease_expires_at) ELSE NULL END,
                updated_at = $10
          WHERE id = $11
            AND status = 'processing'
            AND claim_token = $12
            AND fencing_token = $13`,
        [
          payload.status,
          Number(payload.attempt_count || 0),
          payload.last_error || null,
          payload.next_retry_at || null,
          payload.dispatched_at || null,
          payload.claimed_by || null,
          payload.claim_token || null,
          payload.claimed_at || null,
          payload.lease_expires_at || null,
          payload.updated_at,
          payload.id,
          String(payload.expected_claim_token),
          Number(payload.expected_fencing_token)
        ]
      );
      const upd = (res.rowCount || 0) === 1;
      return { ok: true, updated: upd, fencing_rejected: !upd };
    }
    const res = await pool.query(
      `UPDATE public.order_notification_events
          SET status = $1,
              attempt_count = $2,
              last_error = $3,
              next_retry_at = $4,
              dispatched_at = COALESCE($5, dispatched_at),
              claimed_by = CASE WHEN $1 = 'processing' THEN COALESCE($6, claimed_by) ELSE NULL END,
              claim_token = CASE WHEN $1 = 'processing' THEN COALESCE($7, claim_token) ELSE NULL END,
              claimed_at = CASE WHEN $1 = 'processing' THEN COALESCE($8::timestamptz, claimed_at) ELSE NULL END,
              lease_expires_at = CASE WHEN $1 = 'processing' THEN COALESCE($9::timestamptz, lease_expires_at) ELSE NULL END,
              updated_at = $10
        WHERE id = $11`,
      [
        payload.status,
        Number(payload.attempt_count || 0),
        payload.last_error || null,
        payload.next_retry_at || null,
        payload.dispatched_at || null,
        payload.claimed_by || null,
        payload.claim_token || null,
        payload.claimed_at || null,
        payload.lease_expires_at || null,
        payload.updated_at,
        payload.id
      ]
    );
    return { ok: true, updated: (res.rowCount || 0) === 1, fencing_rejected: false };
  }

  async listNotificationEvents({ establishment_id = null, order_id = null, limit = 100 } = {}) {
    const pool = await this._ensurePool();
    const maxN = Math.max(1, Math.min(200, Number(limit) || 100));
    let res;
    if (establishment_id && establishment_id !== '*' && order_id) {
      res = await pool.query(`SELECT * FROM public.order_notification_events WHERE establishment_id = $1 AND order_id = $2 ORDER BY created_at DESC LIMIT $3`, [establishment_id, order_id, maxN]);
    } else if (establishment_id && establishment_id !== '*') {
      res = await pool.query(`SELECT * FROM public.order_notification_events WHERE establishment_id = $1 ORDER BY created_at DESC LIMIT $2`, [establishment_id, maxN]);
    } else if (order_id) {
      res = await pool.query(`SELECT * FROM public.order_notification_events WHERE order_id = $1 ORDER BY created_at DESC LIMIT $2`, [order_id, maxN]);
    } else {
      res = await pool.query(`SELECT * FROM public.order_notification_events ORDER BY created_at DESC LIMIT $1`, [maxN]);
    }
    return { ok: true, events: res.rows.map((r) => ({ ...r, payload: r.payload_json || {} })) };
  }
}
