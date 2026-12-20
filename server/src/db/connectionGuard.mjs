// Mesma validação para o servidor e a sonda de leitura. Não incluir URIs nos erros.
export function connectionTarget(env = process.env) {
  const ref = env.CARDAPIO_PROJECT_REF;
  if (!ref && !env.DATABASE_URL) return null;
  let url;
  try { url = new URL(env.DATABASE_URL); }
  catch { throw Error('ARGON_DB_INVALID_URL'); }
  const host = url.hostname;
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(host);
  if (!ref && !/\.(supabase\.co|supabase\.com)$/i.test(host)) return local ? 'local' : 'postgres';
  if (!/^[a-z0-9]{20}$/.test(ref || '') || env.DATABASE_DRIVER !== 'postgres') {
    throw Error('ARGON_DB_PROJECT_REF_OR_DRIVER');
  }
  if (!['postgresql:', 'postgres:'].includes(url.protocol) || url.pathname !== '/postgres' ||
      !url.username || !url.password || url.search || url.hash || /\s/.test(env.DATABASE_URL)) {
    throw Error('ARGON_DB_INVALID_URL');
  }
  if ((url.port || '5432') !== '5432') throw Error('ARGON_DB_SESSION_PORT_5432');
  if (String(env.PG_SSL_REJECT_UNAUTHORIZED ?? 'true') !== 'true') throw Error('ARGON_DB_TLS_REQUIRED');
  const direct = host === 'db.' + ref + '.supabase.co';
  const session = /^[a-z0-9-]+\.pooler\.supabase\.com$/i.test(host);
  let user;
  try { user = decodeURIComponent(url.username); decodeURIComponent(url.password); }
  catch { throw Error('ARGON_DB_INVALID_URL'); }
  if ((!direct && !(session && /^[a-zA-Z0-9_-]+\.[a-z0-9]{20}$/.test(user) && user.endsWith('.' + ref))) ||
      (env.PROJECT_HOST && env.PROJECT_HOST !== host) || (env.PROJECT_DB && env.PROJECT_DB !== 'postgres')) {
    throw Error('ARGON_DB_WRONG_TARGET');
  }
  return direct ? 'direct' : 'session';
}

export function managed(target) {
  return target === 'direct' || target === 'session';
}

const tables = [
  'admin_users', 'campaign_attributions', 'categories', 'coupons', 'customer_addresses', 'customers',
  'distributed_rate_limits', 'establishments', 'operation_audit_logs', 'order_items', 'order_notification_events',
  'order_status_history', 'orders', 'payments', 'pizza_flavors', 'pizza_sizes', 'product_addons',
  'product_variations', 'products', 'promotions', 'push_subscriptions', 'revoked_admin_sessions',
  'store_settings', 'tracking_events', 'webhook_events_dedup', 'whatsapp_messages', 'whatsapp_outbox'
];

export async function inspectConnection(pool, target) {
  const client = await pool.connect();
  try {
    // TLS deve alcançar o endpoint escolhido, mesmo quando o pooler termina TLS antes do banco.
    const tls = client.connection.stream.authorized === true && client.connection.stream.encrypted === true;
    if (managed(target) && !tls) throw Error('ARGON_DB_TLS_REQUIRED');
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      const {rows:[status]} = await client.query(`SELECT
        current_setting('server_version_num')::int AS version,
        current_database()='postgres' AS expected_db,
        count(*)::int AS tables,
        count(*) FILTER (WHERE relrowsecurity AND relname=ANY($1::text[]))::int AS protected,
        NOT has_table_privilege('anon','public.orders','SELECT') AS orders_private,
        EXISTS(SELECT FROM pg_attribute WHERE attrelid='public.orders'::regclass
          AND attname='customer_snapshot' AND atttypid='jsonb'::regtype AND NOT attisdropped) AS snapshot
        FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p')`, [tables]);
      if ((managed(target) && !status.expected_db) || status.version < 150000 ||
          status.tables !== tables.length || status.protected !== tables.length ||
          !status.orders_private || !status.snapshot) throw Error('ARGON_DB_SCHEMA_OR_RLS');
      const {rows:[store]} = await client.query(`SELECT count(*)::int AS stores,
        count(s.establishment_id)::int AS settings FROM public.establishments e
        LEFT JOIN public.store_settings s ON s.establishment_id=e.id`);
      if (store.stores > 1 || store.stores !== store.settings) throw Error('ARGON_DB_STORE_INTEGRITY');
      return {target, tls, version:status.version, tables:status.tables, rls:status.protected,
        catalog:store.stores === 1 ? 'visible' : 'empty_or_invisible'};
    } finally {
      await client.query('ROLLBACK');
    }
  } finally {
    client.release();
  }
}

export function safeConnectionError(error) {
  if (/^ARGON_DB_[A-Z0-9_]+$/.test(error?.message)) return error.message;
  const code = error?.code;
  if (['28P01','28000','42501','3D000','42P01','53300','57P03','ENOTFOUND','EAI_AGAIN',
    'ETIMEDOUT','ECONNREFUSED','ECONNRESET','EHOSTUNREACH','ENETUNREACH','ERR_TLS_CERT_ALTNAME_INVALID',
    'SELF_SIGNED_CERT_IN_CHAIN','UNABLE_TO_VERIFY_LEAF_SIGNATURE','CERT_HAS_EXPIRED'].includes(code)) return code;
  return 'ARGON_DB_CONNECTION_FAILED';
}
