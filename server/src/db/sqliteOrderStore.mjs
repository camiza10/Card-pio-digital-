/**
 * ARGON 4 — REPOSITÓRIO RELACIONAL TRANSACIONAL EM BANCO DE DADOS (SQLite 3 ACID Engine — Missão 03)
 *
 * Melhorias da Missão 03 sobre a Missão 02:
 * - Índices explícitos para alta concorrência:
 *   idx_orders_idempotency_key, idx_orders_public_code, idx_order_items_order_id,
 *   idx_order_status_history_order_id, idx_whatsapp_outbox_order_id, idx_operation_audit_logs_corr
 * - Tabela de observabilidade técnica `operation_audit_logs` (Zero PII: sem telefones, endereços ou tokens)
 * - Consultas pontuais indexadas O(1) (`getOrderByIdempotencyKey`, `getOrderByIdOrCode`, `getDatabaseIntegrityReport`)
 *   eliminando leituras O(N^2) sob 100+ clientes concorrentes
 * - Gravação transacional unificada (`BEGIN IMMEDIATE ... COMMIT / ROLLBACK`) de pedido, itens,
 *   pagamento, histórico, atribuição, evento purchase, outbox inicial e log de auditoria.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PYTHON_SQLITE_SCRIPT = `
import hashlib, json, sqlite3, sys, time

db_path = sys.argv[1]
op = sys.argv[2]
payload = json.loads(sys.stdin.read() or "{}")

t0 = time.perf_counter()
conn = sqlite3.connect(db_path, timeout=30.0, isolation_level=None)
conn.row_factory = sqlite3.Row
cur = conn.cursor()
cur.execute("PRAGMA foreign_keys = ON;")
cur.execute("PRAGMA journal_mode = WAL;")
cur.execute("PRAGMA synchronous = FULL;")
cur.execute("PRAGMA busy_timeout = 30000;")

def init_schema():
    cur.execute("BEGIN IMMEDIATE;")
    cur.execute("""
    CREATE TABLE IF NOT EXISTS metadata_counters (
      key TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    );
    """)
    cur.execute("INSERT OR IGNORE INTO metadata_counters (key, value) VALUES ('order_sequence', 9040);")
    cur.execute("INSERT OR IGNORE INTO metadata_counters (key, value) VALUES ('fencing_counter', 1000);")

    cur.execute("""
    CREATE TABLE IF NOT EXISTS coupons_usage (
      coupon_id TEXT PRIMARY KEY,
      used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0)
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      establishment_id TEXT NOT NULL,
      order_number INTEGER NOT NULL UNIQUE,
      public_code TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      idempotency_payload_hash TEXT NOT NULL,
      customer_scope_hash TEXT NOT NULL,
      access_token_hash TEXT NOT NULL,
      order_access_token TEXT NOT NULL,
      access_token_expires_at TEXT NOT NULL,
      fulfillment_type TEXT NOT NULL CHECK (fulfillment_type IN ('delivery', 'pickup')),
      status TEXT NOT NULL CHECK (status IN (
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
      )),
      persistence_status TEXT NOT NULL DEFAULT 'persisted' CHECK (persistence_status IN ('received', 'persisted', 'failed')),
      whatsapp_status TEXT NOT NULL DEFAULT 'not_configured' CHECK (whatsapp_status IN (
        'not_configured', 'queued_outbox', 'sending', 'sent', 'delivered', 'read', 'failed'
      )),
      payment_method TEXT NOT NULL CHECK (payment_method IN ('pix', 'card_on_delivery', 'cash')),
      payment_status TEXT NOT NULL CHECK (payment_status IN ('pending', 'awaiting_pix', 'confirmed', 'refunded')),
      pix_details_json TEXT,
      cash_needs_change INTEGER NOT NULL DEFAULT 0,
      cash_change_for_cents INTEGER,
      cash_change_amount_cents INTEGER NOT NULL DEFAULT 0,
      subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0),
      discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
      delivery_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee_cents >= 0),
      total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
      coupon_code TEXT,
      customer_json TEXT NOT NULL,
      address_json TEXT,
      customer_notes TEXT NOT NULL DEFAULT '',
      pricing_snapshot_json TEXT NOT NULL,
      estimated_minutes INTEGER NOT NULL,
      attribution_json TEXT,
      purchase_event_id TEXT NOT NULL,
      correlation_id TEXT,
      request_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(establishment_id, idempotency_key),
      UNIQUE(establishment_id, public_code)
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS order_items (
      cart_item_id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      item_index INTEGER NOT NULL,
      product_id TEXT NOT NULL,
      product_name TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity >= 1 AND quantity <= 50),
      is_pizza INTEGER NOT NULL DEFAULT 0,
      pizza_size_code TEXT,
      pizza_size_name TEXT,
      is_half_and_half INTEGER NOT NULL DEFAULT 0,
      pricing_rule_applied TEXT NOT NULL,
      selected_flavor_ids_json TEXT NOT NULL,
      selected_flavors_json TEXT NOT NULL,
      selected_dough_json TEXT,
      selected_crust_json TEXT,
      selected_addons_json TEXT NOT NULL,
      item_notes TEXT NOT NULL DEFAULT '',
      unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
      addons_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (addons_price_cents >= 0),
      unit_final_price_cents INTEGER NOT NULL CHECK (unit_final_price_cents >= 0),
      line_total_cents INTEGER NOT NULL CHECK (line_total_cents >= 0),
      price_snapshot_json TEXT NOT NULL
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
      payment_method TEXT NOT NULL,
      status TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
      pix_key_used TEXT,
      pix_copy_paste_payload TEXT,
      change_for_cents INTEGER,
      change_amount_cents INTEGER,
      confirmed_by TEXT,
      confirmed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS order_status_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      previous_status TEXT,
      new_status TEXT NOT NULL,
      changed_by TEXT NOT NULL,
      notes TEXT,
      timestamp TEXT NOT NULL
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS whatsapp_outbox (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      public_code TEXT NOT NULL,
      deduplication_key TEXT NOT NULL UNIQUE,
      direction TEXT NOT NULL CHECK (direction IN ('to_merchant', 'to_customer')),
      stage TEXT NOT NULL,
      recipient_phone TEXT NOT NULL,
      message_body TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued', 'not_configured', 'sending', 'sent', 'delivered', 'read', 'failed')),
      wa_message_id TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      next_retry_at TEXT,
      last_error TEXT,
      fencing_token INTEGER NOT NULL DEFAULT 0,
      sent_at TEXT,
      delivered_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS campaign_attributions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
      public_code TEXT NOT NULL,
      attribution_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS tracking_events (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL UNIQUE,
      order_id TEXT,
      event_name TEXT NOT NULL,
      ga4_event_name TEXT,
      meta_event_name TEXT,
      value_cents INTEGER NOT NULL DEFAULT 0,
      consent_granted INTEGER NOT NULL DEFAULT 0,
      browser_dispatched INTEGER NOT NULL DEFAULT 0,
      server_capi_dispatched INTEGER NOT NULL DEFAULT 0,
      server_capi_status TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS operation_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      correlation_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      order_id TEXT,
      public_code TEXT,
      idempotency_key_hash TEXT,
      operation TEXT NOT NULL,
      outcome TEXT NOT NULL,
      error_code TEXT,
      http_status INTEGER NOT NULL,
      latency_ms REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS revoked_admin_sessions (
      jti TEXT PRIMARY KEY,
      expires_at_ms INTEGER NOT NULL,
      revoked_at_ms INTEGER NOT NULL
    );
    """)
    cur.execute("CREATE INDEX IF NOT EXISTS idx_revoked_admin_sessions_exp ON revoked_admin_sessions(expires_at_ms);")
    cur.execute("""
    CREATE TABLE IF NOT EXISTS distributed_rate_limits (
      bucket_key TEXT PRIMARY KEY,
      count INTEGER NOT NULL,
      reset_at_ms INTEGER NOT NULL
    );
    """)
    cur.execute("CREATE INDEX IF NOT EXISTS idx_distributed_rate_limits_reset ON distributed_rate_limits(reset_at_ms);")
    cur.execute("""
    CREATE TABLE IF NOT EXISTS admin_users (
      id TEXT PRIMARY KEY,
      establishment_id TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_login_at TEXT
    );
    """)
    cur.execute("CREATE INDEX IF NOT EXISTS idx_admin_users_est_email ON admin_users(establishment_id, email);")
    cur.execute("""
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      establishment_id TEXT NOT NULL,
      admin_user_id TEXT NOT NULL,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_success_at TEXT,
      last_error TEXT
    );
    """)
    cur.execute("CREATE INDEX IF NOT EXISTS idx_push_subscriptions_est_active ON push_subscriptions(establishment_id, is_active);")
    cur.execute("""
    CREATE TABLE IF NOT EXISTS order_notification_events (
      id TEXT PRIMARY KEY,
      establishment_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      public_code TEXT NOT NULL,
      event_type TEXT NOT NULL,
      channel TEXT NOT NULL,
      target_subscription_id TEXT,
      dedup_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      last_error TEXT,
      next_retry_at TEXT,
      payload_json TEXT NOT NULL,
      claimed_by TEXT,
      claimed_at TEXT,
      lease_expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      dispatched_at TEXT
    );
    """)
    cur.execute("CREATE INDEX IF NOT EXISTS idx_order_notif_events_status_retry ON order_notification_events(status, next_retry_at, created_at);")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_order_notif_events_claimable ON order_notification_events(channel, status, next_retry_at, lease_expires_at, created_at);")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_order_notif_events_order ON order_notification_events(establishment_id, order_id);")
    cur.execute("""
    CREATE TABLE IF NOT EXISTS webhook_events_dedup (
      event_dedup_key TEXT PRIMARY KEY,
      wa_message_id TEXT,
      event_status TEXT,
      event_timestamp TEXT NOT NULL,
      received_at TEXT NOT NULL
    );
    """)
    # Índices de alta concorrência (Missão 03 & 04)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS establishment_config (
      id TEXT PRIMARY KEY,
      establishment_json TEXT NOT NULL,
      settings_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      establishment_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      category_type TEXT NOT NULL DEFAULT 'standard',
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS pizza_sizes (
      id TEXT PRIMARY KEY,
      establishment_id TEXT NOT NULL,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      slices INTEGER NOT NULL CHECK (slices >= 1),
      max_flavors INTEGER NOT NULL DEFAULT 2 CHECK (max_flavors >= 1 AND max_flavors <= 4),
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      establishment_id TEXT NOT NULL,
      category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      image_url TEXT,
      is_pizza INTEGER NOT NULL DEFAULT 0,
      allow_half_and_half INTEGER NOT NULL DEFAULT 0,
      default_flavor_id TEXT,
      fixed_size_code TEXT,
      base_price_cents INTEGER NOT NULL CHECK (base_price_cents >= 0),
      promotional_price_cents INTEGER CHECK (promotional_price_cents IS NULL OR promotional_price_cents >= 0),
      promo_badge_text TEXT,
      portion_label TEXT,
      is_featured INTEGER NOT NULL DEFAULT 0,
      is_available INTEGER NOT NULL DEFAULT 1,
      is_deleted INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS pizza_flavors (
      id TEXT PRIMARY KEY,
      establishment_id TEXT NOT NULL,
      name TEXT NOT NULL,
      flavor_category TEXT NOT NULL DEFAULT 'tradicional',
      description TEXT NOT NULL DEFAULT '',
      image_url TEXT,
      prices_by_size_cents_json TEXT NOT NULL,
      is_available INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS product_addons (
      id TEXT PRIMARY KEY,
      establishment_id TEXT NOT NULL,
      addon_group TEXT NOT NULL CHECK (addon_group IN ('dough', 'crust', 'extra_ingredient', 'beverage_upsell')),
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      price_cents INTEGER NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
      is_required INTEGER NOT NULL DEFAULT 0,
      is_available INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    """)

    cur.execute("""
    CREATE TABLE IF NOT EXISTS coupons (
      id TEXT PRIMARY KEY,
      establishment_id TEXT NOT NULL,
      code TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      discount_type TEXT NOT NULL CHECK (discount_type IN ('percentage', 'fixed_cents', 'free_delivery')),
      discount_value INTEGER NOT NULL CHECK (discount_value >= 0),
      min_order_cents INTEGER NOT NULL DEFAULT 0,
      max_discount_cents INTEGER,
      usage_limit INTEGER,
      used_count INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT,
      is_active INTEGER NOT NULL DEFAULT 1
    );
    """)

    cur.execute("CREATE INDEX IF NOT EXISTS idx_orders_idempotency_key ON orders(idempotency_key);")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_orders_public_code ON orders(public_code);")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id, item_index);")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_order_status_history_order_id ON order_status_history(order_id, id);")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_whatsapp_outbox_order_id ON whatsapp_outbox(order_id);")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_operation_audit_logs_corr ON operation_audit_logs(correlation_id);")
    cur.execute("COMMIT;")

def hydrate_order(row):
    oid = row["id"]
    cur.execute("SELECT * FROM order_items WHERE order_id = ? ORDER BY item_index ASC", (oid,))
    item_rows = cur.fetchall()
    items = []
    for ir in item_rows:
        items.append({
            "cart_item_id": ir["cart_item_id"],
            "product_id": ir["product_id"],
            "product_name": ir["product_name"],
            "is_pizza": bool(ir["is_pizza"]),
            "quantity": ir["quantity"],
            "pizza_size_code": ir["pizza_size_code"],
            "pizza_size_name": ir["pizza_size_name"],
            "is_half_and_half": bool(ir["is_half_and_half"]),
            "pricing_rule_applied": ir["pricing_rule_applied"],
            "selected_flavor_ids": json.loads(ir["selected_flavor_ids_json"]),
            "selected_flavors": json.loads(ir["selected_flavors_json"]),
            "selected_dough": json.loads(ir["selected_dough_json"]) if ir["selected_dough_json"] else None,
            "selected_crust": json.loads(ir["selected_crust_json"]) if ir["selected_crust_json"] else None,
            "selected_addons": json.loads(ir["selected_addons_json"]),
            "item_notes": ir["item_notes"],
            "unit_price_cents": ir["unit_price_cents"],
            "addons_price_cents": ir["addons_price_cents"],
            "unit_final_price_cents": ir["unit_final_price_cents"],
            "line_total_cents": ir["line_total_cents"],
            "price_snapshot": json.loads(ir["price_snapshot_json"])
        })

    cur.execute("SELECT previous_status, new_status, changed_by, notes, timestamp FROM order_status_history WHERE order_id = ? ORDER BY id ASC", (oid,))
    history = [dict(hr) for hr in cur.fetchall()]

    return {
        "id": row["id"],
        "establishment_id": row["establishment_id"],
        "order_number": row["order_number"],
        "public_code": row["public_code"],
        "idempotency_key": row["idempotency_key"],
        "idempotency_payload_hash": row["idempotency_payload_hash"],
        "customer_scope_hash": row["customer_scope_hash"],
        "access_token_hash": row["access_token_hash"],
        "order_access_token": row["order_access_token"],
        "access_token_expires_at": row["access_token_expires_at"],
        "fulfillment_type": row["fulfillment_type"],
        "status": row["status"],
        "persistence_status": row["persistence_status"],
        "whatsapp_status": row["whatsapp_status"],
        "payment_method": row["payment_method"],
        "payment_status": row["payment_status"],
        "pix_details": json.loads(row["pix_details_json"]) if row["pix_details_json"] else None,
        "cash_needs_change": bool(row["cash_needs_change"]),
        "cash_change_for_cents": row["cash_change_for_cents"],
        "cash_change_amount_cents": row["cash_change_amount_cents"],
        "subtotal_cents": row["subtotal_cents"],
        "discount_cents": row["discount_cents"],
        "delivery_fee_cents": row["delivery_fee_cents"],
        "total_cents": row["total_cents"],
        "coupon_code": row["coupon_code"],
        "customer": json.loads(row["customer_json"]),
        "address": json.loads(row["address_json"]) if row["address_json"] else None,
        "items": items,
        "customer_notes": row["customer_notes"],
        "pricing_snapshot": json.loads(row["pricing_snapshot_json"]),
        "estimated_minutes": row["estimated_minutes"],
        "status_history": history,
        "attribution": json.loads(row["attribution_json"]) if row["attribution_json"] else None,
        "purchase_event_id": row["purchase_event_id"],
        "correlation_id": row["correlation_id"],
        "request_id": row["request_id"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"]
    }

def hydrate_wa(r):
    return {
        "id": r["id"],
        "order_id": r["order_id"],
        "public_code": r["public_code"],
        "deduplication_key": r["deduplication_key"],
        "direction": r["direction"],
        "stage": r["stage"],
        "recipient_phone": r["recipient_phone"],
        "message_body": r["message_body"],
        "status": r["status"],
        "wa_message_id": r["wa_message_id"],
        "attempt_count": r["attempt_count"],
        "max_attempts": r["max_attempts"],
        "next_retry_at": r["next_retry_at"],
        "last_error": r["last_error"],
        "fencing_token": r["fencing_token"],
        "sent_at": r["sent_at"],
        "delivered_at": r["delivered_at"],
        "created_at": r["created_at"],
        "updated_at": r["updated_at"]
    }

try:
    cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='categories'")
    if cur.fetchone() is None:
        init_schema()

    if payload.get("pending_audit_logs"):
        cur.execute("BEGIN IMMEDIATE;")
        for al in payload["pending_audit_logs"]:
            cur.execute("""
            INSERT INTO operation_audit_logs (
              correlation_id, request_id, order_id, public_code, idempotency_key_hash,
              operation, outcome, error_code, http_status, latency_ms, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (
                al.get("correlation_id") or "corr-none",
                al.get("request_id") or "req-none",
                al.get("order_id"),
                al.get("public_code"),
                al.get("idempotency_key_hash"),
                al["operation"],
                al["outcome"],
                al.get("error_code"),
                al.get("http_status", 200),
                al.get("latency_ms", 0.0),
                al["created_at"]
            ))
        cur.execute("COMMIT;")

    if op == "load_all":
        cur.execute("SELECT * FROM orders ORDER BY order_number DESC")
        orders = [hydrate_order(r) for r in cur.fetchall()]
        cur.execute("SELECT * FROM whatsapp_outbox ORDER BY rowid DESC")
        wa = [hydrate_wa(r) for r in cur.fetchall()]
        cur.execute("SELECT * FROM campaign_attributions ORDER BY id ASC")
        attrs = []
        for r in cur.fetchall():
            d = json.loads(r["attribution_json"])
            d["order_id"] = r["order_id"]
            d["public_code"] = r["public_code"]
            d["created_at"] = r["created_at"]
            attrs.append(d)
        cur.execute("SELECT * FROM tracking_events ORDER BY rowid DESC")
        trks = []
        for r in cur.fetchall():
            trks.append({
                "id": r["id"],
                "event_id": r["event_id"],
                "order_id": r["order_id"],
                "event_name": r["event_name"],
                "ga4_event_name": r["ga4_event_name"],
                "meta_event_name": r["meta_event_name"],
                "value_cents": r["value_cents"],
                "consent_granted": bool(r["consent_granted"]),
                "browser_dispatched": bool(r["browser_dispatched"]),
                "server_capi_dispatched": bool(r["server_capi_dispatched"]),
                "server_capi_status": r["server_capi_status"],
                "payload": json.loads(r["payload_json"]),
                "created_at": r["created_at"]
            })
        cur.execute("SELECT key, value FROM metadata_counters")
        counters = {r["key"]: r["value"] for r in cur.fetchall()}
        cur.execute("SELECT coupon_id, used_count FROM coupons_usage")
        coupons_usage = {r["coupon_id"]: r["used_count"] for r in cur.fetchall()}

        cur.execute("SELECT * FROM establishment_config LIMIT 1")
        est_row = cur.fetchone()
        cur.execute("SELECT * FROM categories ORDER BY sort_order ASC, name ASC")
        db_categories = [{
            "id": r["id"],
            "establishment_id": r["establishment_id"],
            "slug": r["slug"],
            "name": r["name"],
            "description": r["description"],
            "category_type": r["category_type"],
            "sort_order": r["sort_order"],
            "is_active": bool(r["is_active"])
        } for r in cur.fetchall()]
        cur.execute("SELECT * FROM pizza_sizes ORDER BY sort_order ASC, slices ASC")
        db_sizes = [{
            "id": r["id"],
            "establishment_id": r["establishment_id"],
            "code": r["code"],
            "name": r["name"],
            "slices": r["slices"],
            "max_flavors": r["max_flavors"],
            "sort_order": r["sort_order"],
            "is_active": bool(r["is_active"])
        } for r in cur.fetchall()]
        cur.execute("SELECT * FROM products ORDER BY sort_order ASC, name ASC")
        db_products = [{
            "id": r["id"],
            "establishment_id": r["establishment_id"],
            "category_id": r["category_id"],
            "name": r["name"],
            "description": r["description"],
            "image_url": r["image_url"],
            "is_pizza": bool(r["is_pizza"]),
            "allow_half_and_half": bool(r["allow_half_and_half"]),
            "default_flavor_id": r["default_flavor_id"],
            "fixed_size_code": r["fixed_size_code"],
            "base_price_cents": r["base_price_cents"],
            "promotional_price_cents": r["promotional_price_cents"],
            "promo_badge_text": r["promo_badge_text"],
            "portion_label": r["portion_label"],
            "is_featured": bool(r["is_featured"]),
            "is_available": bool(r["is_available"]),
            "is_deleted": bool(r["is_deleted"]),
            "sort_order": r["sort_order"]
        } for r in cur.fetchall()]
        cur.execute("SELECT * FROM pizza_flavors ORDER BY sort_order ASC, name ASC")
        db_flavors = [{
            "id": r["id"],
            "establishment_id": r["establishment_id"],
            "name": r["name"],
            "flavor_category": r["flavor_category"],
            "description": r["description"],
            "image_url": r["image_url"],
            "prices_by_size_cents": json.loads(r["prices_by_size_cents_json"]),
            "is_available": bool(r["is_available"]),
            "sort_order": r["sort_order"]
        } for r in cur.fetchall()]
        cur.execute("SELECT * FROM product_addons ORDER BY sort_order ASC, name ASC")
        db_addons = [{
            "id": r["id"],
            "establishment_id": r["establishment_id"],
            "addon_group": r["addon_group"],
            "name": r["name"],
            "description": r["description"],
            "price_cents": r["price_cents"],
            "is_required": bool(r["is_required"]),
            "is_available": bool(r["is_available"]),
            "sort_order": r["sort_order"]
        } for r in cur.fetchall()]
        cur.execute("SELECT * FROM coupons ORDER BY code ASC")
        db_coupons = [{
            "id": r["id"],
            "establishment_id": r["establishment_id"],
            "code": r["code"],
            "description": r["description"],
            "discount_type": r["discount_type"],
            "discount_value": r["discount_value"],
            "min_order_cents": r["min_order_cents"],
            "max_discount_cents": r["max_discount_cents"],
            "usage_limit": r["usage_limit"],
            "used_count": r["used_count"],
            "expires_at": r["expires_at"],
            "is_active": bool(r["is_active"])
        } for r in cur.fetchall()]
        cur.execute("SELECT * FROM operation_audit_logs ORDER BY id DESC LIMIT 500")
        audit_logs = [dict(r) for r in cur.fetchall()]
        print(json.dumps({
            "ok": True,
            "orders": orders,
            "whatsapp_messages": wa,
            "campaign_attributions": attrs,
            "tracking_events": trks,
            "counters": counters,
            "coupons_usage": coupons_usage,
            "audit_logs": audit_logs,
            "catalog_initialized": est_row is not None,
            "establishment": json.loads(est_row["establishment_json"]) if est_row else None,
            "settings": json.loads(est_row["settings_json"]) if est_row else None,
            "categories": db_categories,
            "pizza_sizes": db_sizes,
            "products": db_products,
            "pizza_flavors": db_flavors,
            "product_addons": db_addons,
            "coupons": db_coupons
        }))

    elif op == "get_order_by_idempotency_key":
        if payload.get("establishment_id"):
            cur.execute("SELECT * FROM orders WHERE establishment_id = ? AND idempotency_key = ? LIMIT 1", (payload["establishment_id"], payload["idempotency_key"]))
        else:
            cur.execute("SELECT * FROM orders WHERE idempotency_key = ? LIMIT 1", (payload["idempotency_key"],))
        r = cur.fetchone()
        print(json.dumps({"ok": True, "order": hydrate_order(r) if r else None}))

    elif op == "check_and_record_webhook_event":
        cur.execute("BEGIN IMMEDIATE;")
        k = payload["event_dedup_key"]
        cur.execute("SELECT event_dedup_key FROM webhook_events_dedup WHERE event_dedup_key = ? LIMIT 1", (k,))
        if cur.fetchone() is not None:
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "deduplicated": True}))
        else:
            cur.execute("""
            INSERT INTO webhook_events_dedup (event_dedup_key, wa_message_id, event_status, event_timestamp, received_at)
            VALUES (?, ?, ?, ?, ?)
            """, (k, payload.get("wa_message_id"), payload.get("event_status"), payload["event_timestamp"], payload["received_at"]))
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "deduplicated": False}))

    elif op == "get_order_by_id_or_code":
        val = payload["id_or_code"]
        cur.execute("SELECT * FROM orders WHERE id = ? OR public_code = ? LIMIT 1", (val, val))
        r = cur.fetchone()
        print(json.dumps({"ok": True, "order": hydrate_order(r) if r else None}))

    elif op == "record_audit_log":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("""
        INSERT INTO operation_audit_logs (
          correlation_id, request_id, order_id, public_code, idempotency_key_hash,
          operation, outcome, error_code, http_status, latency_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (
            payload.get("correlation_id") or "corr-none",
            payload.get("request_id") or "req-none",
            payload.get("order_id"),
            payload.get("public_code"),
            payload.get("idempotency_key_hash"),
            payload["operation"],
            payload["outcome"],
            payload.get("error_code"),
            payload.get("http_status", 200),
            payload.get("latency_ms", 0.0),
            payload["created_at"]
        ))
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True}))

    elif op == "integrity_report":
        cur.execute("PRAGMA integrity_check;")
        ic = cur.fetchone()[0]
        cur.execute("PRAGMA foreign_key_check;")
        fk_violations = [dict(r) for r in cur.fetchall()]
        cur.execute("SELECT COUNT(*) AS cnt FROM orders")
        orders_cnt = cur.fetchone()["cnt"]
        cur.execute("SELECT COUNT(*) AS cnt FROM order_items")
        items_cnt = cur.fetchone()["cnt"]
        cur.execute("SELECT COUNT(*) AS cnt FROM order_items WHERE order_id NOT IN (SELECT id FROM orders)")
        orphan_items = cur.fetchone()["cnt"]
        cur.execute("SELECT COUNT(*) AS cnt FROM orders WHERE id NOT IN (SELECT DISTINCT order_id FROM order_items)")
        orders_without_items = cur.fetchone()["cnt"]
        cur.execute("SELECT COUNT(*) AS cnt FROM payments")
        payments_cnt = cur.fetchone()["cnt"]
        cur.execute("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%' ORDER BY name")
        indexes = [r["name"] for r in cur.fetchall()]
        print(json.dumps({
            "ok": True,
            "integrity_check": ic,
            "foreign_key_violations": len(fk_violations),
            "orders_count": orders_cnt,
            "order_items_count": items_cnt,
            "orphan_items_count": orphan_items,
            "orders_without_items_count": orders_without_items,
            "payments_count": payments_cnt,
            "indexes": indexes
        }))

    elif op == "create_order_tx":
        cur.execute("BEGIN IMMEDIATE;")
        idem_key = payload["idempotency_key"]
        cur.execute("SELECT * FROM orders WHERE establishment_id = ? AND idempotency_key = ? LIMIT 1", (payload["establishment_id"], idem_key))
        existing = cur.fetchone()
        if existing is not None:
            if existing["customer_scope_hash"] != payload["customer_scope_hash"]:
                cur.execute("""
                INSERT INTO operation_audit_logs (
                  correlation_id, request_id, order_id, public_code, idempotency_key_hash,
                  operation, outcome, error_code, http_status, latency_ms, created_at
                ) VALUES (?, ?, ?, ?, ?, 'create_order', 'idempotency_cross_customer_conflict', 'IDEMPOTENCY_CROSS_CUSTOMER_CONFLICT', 409, ?, ?)
                """, (
                    payload.get("correlation_id") or "corr-internal",
                    payload.get("request_id") or "req-internal",
                    existing["id"],
                    existing["public_code"],
                    payload.get("idempotency_key_hash"),
                    round((time.perf_counter() - t0) * 1000, 2),
                    payload["now_iso"]
                ))
                cur.execute("COMMIT;")
                print(json.dumps({"ok": False, "error": "IDEMPOTENCY_CROSS_CUSTOMER_CONFLICT"}))
                sys.exit(0)
            if existing["idempotency_payload_hash"] != payload["idempotency_payload_hash"]:
                cur.execute("""
                INSERT INTO operation_audit_logs (
                  correlation_id, request_id, order_id, public_code, idempotency_key_hash,
                  operation, outcome, error_code, http_status, latency_ms, created_at
                ) VALUES (?, ?, ?, ?, ?, 'create_order', 'idempotency_payload_conflict', 'IDEMPOTENCY_PAYLOAD_CONFLICT', 409, ?, ?)
                """, (
                    payload.get("correlation_id") or "corr-internal",
                    payload.get("request_id") or "req-internal",
                    existing["id"],
                    existing["public_code"],
                    payload.get("idempotency_key_hash"),
                    round((time.perf_counter() - t0) * 1000, 2),
                    payload["now_iso"]
                ))
                cur.execute("COMMIT;")
                print(json.dumps({"ok": False, "error": "IDEMPOTENCY_PAYLOAD_CONFLICT"}))
                sys.exit(0)
            hydrated = hydrate_order(existing)
            cur.execute("""
            INSERT INTO operation_audit_logs (
              correlation_id, request_id, order_id, public_code, idempotency_key_hash,
              operation, outcome, error_code, http_status, latency_ms, created_at
            ) VALUES (?, ?, ?, ?, ?, 'create_order', 'idempotent_replay', NULL, 200, ?, ?)
            """, (
                payload.get("correlation_id") or "corr-internal",
                payload.get("request_id") or "req-internal",
                hydrated["id"],
                hydrated["public_code"],
                payload.get("idempotency_key_hash"),
                round((time.perf_counter() - t0) * 1000, 2),
                payload["now_iso"]
            ))
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "idempotent_replay": True, "order": hydrated}))
            sys.exit(0)

        cur.execute("UPDATE metadata_counters SET value = value + 1 WHERE key = 'order_sequence'")
        cur.execute("SELECT value FROM metadata_counters WHERE key = 'order_sequence'")
        order_num = cur.fetchone()["value"]
        public_code = f"PZ-{order_num}"
        order_id = f"ord-{order_num}-{payload['timestamp_ms']}"
        purchase_event_id = payload.get("event_id") or f"evt_purchase_{public_code}"

        pix_details = payload.get("pix_details")
        cur.execute("""
        INSERT INTO orders (
          id, establishment_id, order_number, public_code, idempotency_key,
          idempotency_payload_hash, customer_scope_hash, access_token_hash, order_access_token, access_token_expires_at,
          fulfillment_type, status, persistence_status, whatsapp_status,
          payment_method, payment_status, pix_details_json,
          cash_needs_change, cash_change_for_cents, cash_change_amount_cents,
          subtotal_cents, discount_cents, delivery_fee_cents, total_cents,
          coupon_code, customer_json, address_json, customer_notes,
          pricing_snapshot_json, estimated_minutes, attribution_json,
          purchase_event_id, correlation_id, request_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (
            order_id,
            payload["establishment_id"],
            order_num,
            public_code,
            idem_key,
            payload["idempotency_payload_hash"],
            payload["customer_scope_hash"],
            payload["access_token_hash"],
            payload["order_access_token"],
            payload["access_token_expires_at"],
            payload["fulfillment_type"],
            payload["status"],
            "persisted",
            payload["whatsapp_status"],
            payload["payment_method"],
            payload["payment_status"],
            json.dumps(pix_details) if pix_details else None,
            1 if payload["cash_needs_change"] else 0,
            payload["cash_change_for_cents"],
            payload["cash_change_amount_cents"],
            payload["subtotal_cents"],
            payload["discount_cents"],
            payload["delivery_fee_cents"],
            payload["total_cents"],
            payload["coupon_code"],
            json.dumps(payload["customer"]),
            json.dumps(payload["address"]) if payload["address"] else None,
            payload["customer_notes"],
            json.dumps(payload["pricing_snapshot"]),
            payload["estimated_minutes"],
            json.dumps(payload["attribution"]) if payload["attribution"] else None,
            purchase_event_id,
            payload.get("correlation_id") or "corr-internal",
            payload.get("request_id") or "req-internal",
            payload["now_iso"],
            payload["now_iso"]
        ))

        for idx, it in enumerate(payload["items"]):
            if payload.get("simulate_mid_tx_failure") and idx == 1:
                raise RuntimeError("SIMULATED_MID_TRANSACTION_DB_FAILURE")
            if payload.get("simulate_fk_violation"):
                cur.execute("""
                INSERT INTO order_items (
                  cart_item_id, order_id, item_index, product_id, product_name,
                  quantity, is_pizza, pizza_size_code, pizza_size_name, is_half_and_half,
                  pricing_rule_applied, selected_flavor_ids_json, selected_flavors_json,
                  selected_dough_json, selected_crust_json, selected_addons_json,
                  item_notes, unit_price_cents, addons_price_cents, unit_final_price_cents,
                  line_total_cents, price_snapshot_json
                ) VALUES (?, 'ord-non-existent-foreign-key', ?, ?, ?, ?, 0, NULL, NULL, 0, 'single', '[]', '[]', NULL, NULL, '[]', '', 100, 0, 100, 100, '{}')
                """, (f"bad-fk-{order_id}", idx, it["product_id"], it["product_name"], it["quantity"]))

            cur.execute("""
            INSERT INTO order_items (
              cart_item_id, order_id, item_index, product_id, product_name,
              quantity, is_pizza, pizza_size_code, pizza_size_name, is_half_and_half,
              pricing_rule_applied, selected_flavor_ids_json, selected_flavors_json,
              selected_dough_json, selected_crust_json, selected_addons_json,
              item_notes, unit_price_cents, addons_price_cents, unit_final_price_cents,
              line_total_cents, price_snapshot_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (
                f"{order_id}-item-{idx+1}-{it['cart_item_id']}",
                order_id,
                idx,
                it["product_id"],
                it["product_name"],
                it["quantity"],
                1 if it.get("is_pizza") else 0,
                it.get("pizza_size_code"),
                it.get("pizza_size_name"),
                1 if it.get("is_half_and_half") else 0,
                it.get("pricing_rule_applied") or "single",
                json.dumps(it.get("selected_flavor_ids") or []),
                json.dumps(it.get("selected_flavors") or []),
                json.dumps(it.get("selected_dough")) if it.get("selected_dough") else None,
                json.dumps(it.get("selected_crust")) if it.get("selected_crust") else None,
                json.dumps(it.get("selected_addons") or []),
                it.get("item_notes") or "",
                it["unit_price_cents"],
                it["addons_price_cents"],
                it["unit_final_price_cents"],
                it["line_total_cents"],
                json.dumps(it.get("price_snapshot") or {
                    "unit_price_cents": it["unit_price_cents"],
                    "addons_price_cents": it["addons_price_cents"],
                    "unit_final_price_cents": it["unit_final_price_cents"]
                })
            ))

        cur.execute("""
        INSERT INTO payments (
          id, order_id, payment_method, status, amount_cents,
          pix_key_used, pix_copy_paste_payload, change_for_cents, change_amount_cents,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (
            f"pay-{order_id}",
            order_id,
            payload["payment_method"],
            payload["payment_status"],
            payload["total_cents"],
            pix_details.get("pix_key") if pix_details else None,
            pix_details.get("copy_paste_code") if pix_details else None,
            payload["cash_change_for_cents"],
            payload["cash_change_amount_cents"],
            payload["now_iso"],
            payload["now_iso"]
        ))

        for sh in payload["status_history"]:
            cur.execute("""
            INSERT INTO order_status_history (order_id, previous_status, new_status, changed_by, notes, timestamp)
            VALUES (?, ?, ?, ?, ?, ?)
            """, (order_id, sh["previous_status"], sh["new_status"], sh["changed_by"], sh["notes"], sh["timestamp"]))

        if payload.get("applied_coupon_id"):
            cur.execute("SELECT id, usage_limit, used_count FROM coupons WHERE id = ?", (payload["applied_coupon_id"],))
            cp_row = cur.fetchone()
            if cp_row is not None:
                if cp_row["usage_limit"] is not None and cp_row["used_count"] >= cp_row["usage_limit"]:
                    conn.rollback()
                    print(json.dumps({"ok": False, "error": "COUPON_USAGE_LIMIT_REACHED"}))
                    sys.exit(0)
                cur.execute("UPDATE coupons SET used_count = used_count + 1 WHERE id = ?", (payload["applied_coupon_id"],))
            cur.execute("""
            INSERT INTO coupons_usage (coupon_id, used_count) VALUES (?, 1)
            ON CONFLICT(coupon_id) DO UPDATE SET used_count = used_count + 1
            """, (payload["applied_coupon_id"],))

        if payload.get("attribution"):
            cur.execute("""
            INSERT INTO campaign_attributions (order_id, public_code, attribution_json, created_at)
            VALUES (?, ?, ?, ?)
            """, (order_id, public_code, json.dumps(payload["attribution"]), payload["now_iso"]))

        if payload.get("initial_tracking_event"):
            ev = payload["initial_tracking_event"]
            ev_id = ev.get("event_id") or purchase_event_id
            ev_payload = ev.get("payload") or {}
            ev_payload["transaction_id"] = public_code
            cur.execute("""
            INSERT OR IGNORE INTO tracking_events (
              id, event_id, order_id, event_name, ga4_event_name, meta_event_name,
              value_cents, consent_granted, browser_dispatched, server_capi_dispatched,
              server_capi_status, payload_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (
                ev["id"], ev_id, order_id, ev["event_name"],
                ev.get("ga4_event_name"), ev.get("meta_event_name"), ev["value_cents"],
                1 if ev.get("consent_granted") else 0,
                1 if ev.get("browser_dispatched") else 0,
                1 if ev.get("server_capi_dispatched") else 0,
                ev.get("server_capi_status"),
                json.dumps(ev_payload),
                payload["now_iso"]
            ))

        if payload.get("initial_wa_messages"):
            for m in payload["initial_wa_messages"]:
                cur.execute("UPDATE metadata_counters SET value = value + 1 WHERE key = 'fencing_counter'")
                cur.execute("SELECT value FROM metadata_counters WHERE key = 'fencing_counter'")
                ftok = cur.fetchone()["value"]
                dedup_k = f"order:{order_id}:stage:{m['stage']}"
                body_txt = m["message_body_template"].replace("__PUBLIC_CODE__", public_code)
                cur.execute("""
                INSERT OR IGNORE INTO whatsapp_outbox (
                  id, order_id, public_code, deduplication_key, direction, stage,
                  recipient_phone, message_body, status, wa_message_id,
                  attempt_count, max_attempts, next_retry_at, last_error,
                  fencing_token, sent_at, delivered_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 3, NULL, ?, ?, NULL, NULL, ?, ?)
                """, (
                    m["id"], order_id, public_code, dedup_k,
                    m["direction"], m["stage"], m["recipient_phone"], body_txt,
                    m["status"], m.get("last_error"), ftok,
                    payload["now_iso"], payload["now_iso"]
                ))

        cur.execute("""
        INSERT INTO operation_audit_logs (
          correlation_id, request_id, order_id, public_code, idempotency_key_hash,
          operation, outcome, error_code, http_status, latency_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, 'create_order', 'order_created', NULL, 201, ?, ?)
        """, (
            payload.get("correlation_id") or "corr-internal",
            payload.get("request_id") or "req-internal",
            order_id,
            public_code,
            payload.get("idempotency_key_hash"),
            round((time.perf_counter() - t0) * 1000, 2),
            payload["now_iso"]
        ))

        # 12.5 Transactional Outbox (Missão 19): registrar eventos SSE e Web Push na MESMA transação do pedido
        if payload.get("simulate_notification_outbox_failure"):
            raise RuntimeError("SIMULATED_NOTIFICATION_OUTBOX_FAILURE")

        est_id_str = str(payload["establishment_id"])
        items_count = sum(int(it.get("quantity") or 1) for it in (payload.get("items") or []))
        total_cents_val = int(payload.get("total_cents") or 0)
        total_brl = f"R$ {(total_cents_val / 100.0):.2f}".replace(".", ",")
        cust_name = (payload.get("customer") or {}).get("full_name") or "Cliente"
        fulfillment_t = payload.get("fulfillment_type") or "delivery"
        summary_payload = {
            "order_id": order_id,
            "public_code": public_code,
            "establishment_id": est_id_str,
            "status": payload.get("status") or "received",
            "fulfillment_type": fulfillment_t,
            "payment_method": payload.get("payment_method"),
            "payment_status": payload.get("payment_status"),
            "total_cents": total_cents_val,
            "total_formatted": total_brl,
            "customer_name": cust_name,
            "items_count": items_count,
            "created_at": payload["now_iso"]
        }
        sse_dedup_key = hashlib.sha256(f"{order_id}:order_created:sse".encode("utf-8")).hexdigest()
        sse_event_id = f"ntf-sse-{order_id}"
        cur.execute("""
        INSERT OR IGNORE INTO order_notification_events (
          id, establishment_id, order_id, public_code, event_type, channel, target_subscription_id,
          dedup_key, status, attempt_count, max_attempts, last_error, next_retry_at, payload_json, created_at, updated_at, dispatched_at
        ) VALUES (?, ?, ?, ?, 'order_created', 'sse', NULL, ?, 'pending', 0, 1, NULL, NULL, ?, ?, ?, NULL)
        """, (
            sse_event_id, est_id_str, order_id, public_code, sse_dedup_key,
            json.dumps(summary_payload), payload["now_iso"], payload["now_iso"]
        ))

        push_events_count = 0
        max_push_att = max(1, int(payload.get("push_max_attempts") or 3))
        cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='push_subscriptions'")
        if cur.fetchone() is not None:
            cur.execute("SELECT id FROM push_subscriptions WHERE establishment_id = ? AND is_active = 1 ORDER BY updated_at DESC", (est_id_str,))
            active_sub_rows = cur.fetchall()
            push_payload = {
                "title": f"Novo Pedido #{public_code} — Forno Nobre",
                "body": f"{cust_name} • {total_brl} ({'Entrega' if fulfillment_t == 'delivery' else 'Retirada'})",
                "order_id": order_id,
                "public_code": public_code,
                "url": "/#admin-orders",
                "created_at": payload["now_iso"]
            }
            push_payload_json = json.dumps(push_payload)
            for srow in active_sub_rows:
                sub_id = srow["id"]
                p_dedup = hashlib.sha256(f"{order_id}:order_created:web_push:{sub_id}".encode("utf-8")).hexdigest()
                p_ev_id = f"ntf-push-{p_dedup[:24]}"
                cur.execute("""
                INSERT OR IGNORE INTO order_notification_events (
                  id, establishment_id, order_id, public_code, event_type, channel, target_subscription_id,
                  dedup_key, status, attempt_count, max_attempts, last_error, next_retry_at, payload_json, created_at, updated_at, dispatched_at
                ) VALUES (?, ?, ?, ?, 'order_created', 'web_push', ?, ?, 'pending', 0, ?, NULL, NULL, ?, ?, ?, NULL)
                """, (
                    p_ev_id, est_id_str, order_id, public_code, sub_id, p_dedup,
                    max_push_att, push_payload_json, payload["now_iso"], payload["now_iso"]
                ))
                if cur.rowcount == 1:
                    push_events_count += 1

        cur.execute("SELECT * FROM orders WHERE id = ?", (order_id,))
        saved_order = hydrate_order(cur.fetchone())
        cur.execute("COMMIT;")
        print(json.dumps({
            "ok": True,
            "idempotent_replay": False,
            "order": saved_order,
            "notification_outbox": {
                "sse_event_id": sse_event_id,
                "push_events_count": push_events_count
            }
        }))

    elif op == "claim_wa_message":
        cur.execute("BEGIN IMMEDIATE;")
        m = payload["message"]
        force_retry = bool(payload.get("force_retry"))
        allow_uncertain = bool(payload.get("allow_uncertain_resend"))
        now_iso = payload.get("now_iso") or m["updated_at"]
        cur.execute("SELECT * FROM whatsapp_outbox WHERE deduplication_key = ? LIMIT 1", (m["deduplication_key"],))
        ex = cur.fetchone()
        if ex is not None:
            ex_d = dict(ex)
            ex_status = ex_d["status"]
            ex_err = ex_d.get("last_error") or ""
            if ex_status in ("sent", "delivered", "read") and not force_retry:
                cur.execute("COMMIT;")
                print(json.dumps({"ok": True, "claimed": False, "reason": "already_sent", "message": ex_d}))
            elif ex_status == "sending" and not allow_uncertain:
                cur.execute("COMMIT;")
                print(json.dumps({"ok": True, "claimed": False, "reason": "in_flight_or_crashed_mid_send", "message": ex_d}))
            elif ex_status == "failed" and ex_err.startswith("UNCERTAIN_DELIVERY_OUTCOME:") and not allow_uncertain:
                cur.execute("COMMIT;")
                print(json.dumps({"ok": True, "claimed": False, "reason": "uncertain_delivery_requires_reconciliation", "message": ex_d}))
            elif int(ex_d.get("attempt_count") or 0) >= int(ex_d.get("max_attempts") or 3):
                cur.execute("COMMIT;")
                print(json.dumps({"ok": True, "claimed": False, "reason": "max_attempts_exceeded", "message": ex_d}))
            else:
                new_attempt = int(ex_d.get("attempt_count") or 0) + 1
                new_fencing = max(int(ex_d.get("fencing_token") or 0), int(m.get("fencing_token") or 0)) + 1
                cur.execute("""
                UPDATE whatsapp_outbox
                   SET status = 'sending',
                       attempt_count = ?,
                       fencing_token = ?,
                       updated_at = ?
                 WHERE deduplication_key = ?
                """, (new_attempt, new_fencing, now_iso, m["deduplication_key"]))
                cur.execute("SELECT * FROM whatsapp_outbox WHERE deduplication_key = ? LIMIT 1", (m["deduplication_key"],))
                claimed_row = dict(cur.fetchone())
                cur.execute("COMMIT;")
                print(json.dumps({"ok": True, "claimed": True, "message": claimed_row}))
        else:
            cur.execute("""
            INSERT INTO whatsapp_outbox (
              id, order_id, public_code, deduplication_key, direction, stage,
              recipient_phone, message_body, status, wa_message_id,
              attempt_count, max_attempts, next_retry_at, last_error,
              fencing_token, sent_at, delivered_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sending', NULL, 1, ?, NULL, NULL, ?, NULL, NULL, ?, ?)
            """, (
                m["id"], m["order_id"], m["public_code"], m["deduplication_key"],
                m["direction"], m["stage"], m["recipient_phone"], m["message_body"],
                m["max_attempts"], max(1, int(m.get("fencing_token") or 1)),
                m["created_at"], now_iso
            ))
            cur.execute("SELECT * FROM whatsapp_outbox WHERE deduplication_key = ? LIMIT 1", (m["deduplication_key"],))
            claimed_row = dict(cur.fetchone())
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "claimed": True, "message": claimed_row}))

    elif op == "claim_capi_event_recovery":
        cur.execute("BEGIN IMMEDIATE;")
        ev_id = payload["event_id"]
        allow_uncertain = bool(payload.get("allow_uncertain_resend"))
        cur.execute("SELECT server_capi_dispatched, server_capi_status FROM tracking_events WHERE event_id = ? LIMIT 1", (ev_id,))
        row = cur.fetchone()
        if row is None or int(row["server_capi_dispatched"] or 0) == 1:
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "claimed": False, "reason": "already_dispatched_or_missing"}))
        else:
            st = str(row["server_capi_status"] or "")
            recoverable = (
                st in ("pending", "pending_dispatch")
                or st.startswith("failed:META_CAPI_HTTP_TRANSIENT_429")
                or (allow_uncertain and (st == "sending" or st.startswith("uncertain:")))
            )
            if not recoverable:
                cur.execute("COMMIT;")
                print(json.dumps({"ok": True, "claimed": False, "reason": f"not_recoverable:{st}"}))
            else:
                cur.execute("""
                UPDATE tracking_events
                   SET server_capi_status = 'sending'
                 WHERE event_id = ?
                   AND server_capi_dispatched = 0
                   AND server_capi_status = ?
                """, (ev_id, st))
                claimed = cur.rowcount == 1
                cur.execute("COMMIT;")
                print(json.dumps({"ok": True, "claimed": claimed, "reason": "claimed" if claimed else "lost_race"}))

    elif op == "update_tracking_event_capi":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("""
        UPDATE tracking_events
           SET server_capi_dispatched = ?,
               server_capi_status = ?
         WHERE event_id = ?
        """, (1 if payload["server_capi_dispatched"] else 0, payload["server_capi_status"], payload["event_id"]))
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True}))

    elif op == "save_wa_message":
        cur.execute("BEGIN IMMEDIATE;")
        m = payload["message"]
        cur.execute("""
        INSERT INTO whatsapp_outbox (
          id, order_id, public_code, deduplication_key, direction, stage,
          recipient_phone, message_body, status, wa_message_id,
          attempt_count, max_attempts, next_retry_at, last_error,
          fencing_token, sent_at, delivered_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(deduplication_key) DO UPDATE SET
          status = excluded.status,
          wa_message_id = excluded.wa_message_id,
          attempt_count = excluded.attempt_count,
          next_retry_at = excluded.next_retry_at,
          last_error = excluded.last_error,
          fencing_token = excluded.fencing_token,
          sent_at = excluded.sent_at,
          delivered_at = excluded.delivered_at,
          updated_at = excluded.updated_at
        """, (
            m["id"], m["order_id"], m["public_code"], m["deduplication_key"],
            m["direction"], m["stage"], m["recipient_phone"], m["message_body"],
            m["status"], m["wa_message_id"], m["attempt_count"], m["max_attempts"],
            m["next_retry_at"], m["last_error"], m["fencing_token"],
            m["sent_at"], m["delivered_at"], m["created_at"], m["updated_at"]
        ))
        if payload.get("order_whatsapp_status"):
            cur.execute("UPDATE orders SET whatsapp_status = ?, updated_at = ? WHERE id = ?", (
                payload["order_whatsapp_status"], m["updated_at"], m["order_id"]
            ))
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True}))

    elif op == "update_order_status":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND status = ?", (
            payload["new_status"], payload["now_iso"], payload["order_id"], payload["previous_status"]
        ))
        if cur.rowcount == 0:
            conn.rollback()
            print(json.dumps({"ok": False, "error": f"CONCURRENT_STATUS_CONFLICT:{payload['previous_status']}->{payload['new_status']}"}))
            sys.exit(0)
        cur.execute("""
        INSERT INTO order_status_history (order_id, previous_status, new_status, changed_by, notes, timestamp)
        VALUES (?, ?, ?, ?, ?, ?)
        """, (
            payload["order_id"], payload["previous_status"], payload["new_status"],
            payload["changed_by"], payload["notes"], payload["now_iso"]
        ))
        cur.execute("SELECT * FROM orders WHERE id = ?", (payload["order_id"],))
        updated = hydrate_order(cur.fetchone())
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True, "order": updated}))

    elif op == "confirm_payment":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("UPDATE orders SET payment_status = 'confirmed', updated_at = ? WHERE id = ?", (
            payload["now_iso"], payload["order_id"]
        ))
        cur.execute("UPDATE payments SET status = 'confirmed', confirmed_by = ?, confirmed_at = ?, updated_at = ? WHERE order_id = ?", (
            payload["confirmed_by"], payload["now_iso"], payload["now_iso"], payload["order_id"]
        ))
        cur.execute("""
        INSERT INTO order_status_history (order_id, previous_status, new_status, changed_by, notes, timestamp)
        VALUES (?, ?, ?, ?, ?, ?)
        """, (
            payload["order_id"], payload["current_status"], payload["current_status"],
            payload["confirmed_by"], payload["notes"], payload["now_iso"]
        ))
        cur.execute("SELECT * FROM orders WHERE id = ?", (payload["order_id"],))
        updated = hydrate_order(cur.fetchone())
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True, "order": updated}))

    elif op == "save_tracking_event":
        cur.execute("BEGIN IMMEDIATE;")
        ev = payload["event"]
        cur.execute("SELECT * FROM tracking_events WHERE event_id = ? LIMIT 1", (ev["event_id"],))
        ex = cur.fetchone()
        if ex is not None:
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "deduplicated": True}))
        else:
            cur.execute("""
            INSERT INTO tracking_events (
              id, event_id, order_id, event_name, ga4_event_name, meta_event_name,
              value_cents, consent_granted, browser_dispatched, server_capi_dispatched,
              server_capi_status, payload_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (
                ev["id"], ev["event_id"], ev.get("order_id"), ev["event_name"],
                ev.get("ga4_event_name"), ev.get("meta_event_name"), ev["value_cents"],
                1 if ev["consent_granted"] else 0,
                1 if ev["browser_dispatched"] else 0,
                1 if ev["server_capi_dispatched"] else 0,
                ev["server_capi_status"],
                json.dumps(ev["payload"]),
                ev["created_at"]
            ))
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "deduplicated": False}))

    elif op == "seed_catalog_if_empty":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("SELECT COUNT(*) AS cnt FROM establishment_config")
        if cur.fetchone()["cnt"] == 0:
            now_iso = payload["now_iso"]
            cur.execute("INSERT INTO establishment_config (id, establishment_json, settings_json, updated_at) VALUES (?, ?, ?, ?)", (
                payload["establishment"]["id"],
                json.dumps(payload["establishment"]),
                json.dumps(payload["settings"]),
                now_iso
            ))
            for idx, c in enumerate(payload.get("categories", [])):
                cur.execute("""
                INSERT OR IGNORE INTO categories (id, establishment_id, slug, name, description, category_type, sort_order, is_active, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, (c["id"], c.get("establishment_id") or payload["establishment"]["id"], c["slug"], c["name"], c.get("description") or "", c.get("category_type") or "standard", c.get("sort_order", idx + 1), 1 if c.get("is_active", True) else 0, now_iso))
            for idx, sz in enumerate(payload.get("pizza_sizes", [])):
                cur.execute("""
                INSERT OR IGNORE INTO pizza_sizes (id, establishment_id, code, name, slices, max_flavors, sort_order, is_active, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, (sz.get("id") or f"size-{sz['code']}", sz.get("establishment_id") or payload["establishment"]["id"], sz["code"], sz["name"], sz["slices"], sz["max_flavors"], sz.get("sort_order", idx + 1), 1 if sz.get("is_active", True) else 0, now_iso))
            for idx, p in enumerate(payload.get("products", [])):
                cur.execute("""
                INSERT OR IGNORE INTO products (
                  id, establishment_id, category_id, name, description, image_url,
                  is_pizza, allow_half_and_half, default_flavor_id, fixed_size_code,
                  base_price_cents, promotional_price_cents, promo_badge_text, portion_label,
                  is_featured, is_available, is_deleted, sort_order, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, (
                    p["id"], p.get("establishment_id") or payload["establishment"]["id"], p["category_id"],
                    p["name"], p.get("description") or "", p.get("image_url"),
                    1 if p.get("is_pizza") else 0, 1 if p.get("allow_half_and_half") else 0,
                    p.get("default_flavor_id"), p.get("fixed_size_code"),
                    p["base_price_cents"], p.get("promotional_price_cents"),
                    p.get("promo_badge_text"), p.get("portion_label"),
                    1 if p.get("is_featured") else 0, 1 if p.get("is_available", True) else 0,
                    1 if p.get("is_deleted", False) else 0, p.get("sort_order", idx + 1), now_iso
                ))
            for idx, f in enumerate(payload.get("pizza_flavors", [])):
                cur.execute("""
                INSERT OR IGNORE INTO pizza_flavors (
                  id, establishment_id, name, flavor_category, description, image_url,
                  prices_by_size_cents_json, is_available, sort_order, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, (
                    f.get("id") or f"flav-{idx}", f.get("establishment_id") or payload["establishment"]["id"], f["name"],
                    f.get("flavor_category") or "tradicional", f.get("description") or "", f.get("image_url"),
                    json.dumps(f.get("prices_by_size_cents") or {}), 1 if f.get("is_available", True) else 0,
                    f.get("sort_order", idx + 1), now_iso
                ))
            for idx, a in enumerate(payload.get("product_addons", [])):
                cur.execute("""
                INSERT OR IGNORE INTO product_addons (
                  id, establishment_id, addon_group, name, description, price_cents,
                  is_required, is_available, sort_order, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, (
                    a.get("id") or f"addon-{idx}", a.get("establishment_id") or payload["establishment"]["id"], a["addon_group"],
                    a["name"], a.get("description") or "", a["price_cents"],
                    1 if a.get("is_required") else 0, 1 if a.get("is_available", True) else 0,
                    a.get("sort_order", idx + 1), now_iso
                ))
            for cp in payload.get("coupons", []):
                cur.execute("""
                INSERT OR IGNORE INTO coupons (
                  id, establishment_id, code, description, discount_type, discount_value,
                  min_order_cents, max_discount_cents, usage_limit, used_count, expires_at, is_active
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, (
                    cp["id"], cp.get("establishment_id") or payload["establishment"]["id"], cp["code"],
                    cp.get("description") or "", cp["discount_type"], cp["discount_value"],
                    cp.get("min_order_cents", 0), cp.get("max_discount_cents"),
                    cp.get("usage_limit"), cp.get("used_count", 0), cp.get("expires_at"),
                    1 if cp.get("is_active", True) else 0
                ))
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True}))

    elif op == "upsert_category":
        cur.execute("BEGIN IMMEDIATE;")
        c = payload["category"]
        cur.execute("""
        INSERT INTO categories (id, establishment_id, slug, name, description, category_type, sort_order, is_active, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          slug = excluded.slug,
          name = excluded.name,
          description = excluded.description,
          category_type = excluded.category_type,
          sort_order = excluded.sort_order,
          is_active = excluded.is_active,
          updated_at = excluded.updated_at
        """, (c["id"], c["establishment_id"], c["slug"], c["name"], c.get("description") or "", c.get("category_type") or "standard", c["sort_order"], 1 if c["is_active"] else 0, payload["now_iso"]))
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True, "category": c}))

    elif op == "reorder_categories":
        cur.execute("BEGIN IMMEDIATE;")
        for idx, cid in enumerate(payload["ordered_ids"], 1):
            cur.execute("UPDATE categories SET sort_order = ?, updated_at = ? WHERE id = ?", (idx, payload["now_iso"], cid))
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True}))

    elif op == "delete_category_safe":
        cur.execute("BEGIN IMMEDIATE;")
        cid = payload["category_id"]
        cur.execute("SELECT COUNT(*) AS cnt FROM products WHERE category_id = ? AND is_deleted = 0", (cid,))
        if cur.fetchone()["cnt"] > 0:
            cur.execute("ROLLBACK;")
            print(json.dumps({"ok": False, "error": "CATEGORY_HAS_ACTIVE_PRODUCTS"}))
            sys.exit(0)
        cur.execute("SELECT COUNT(*) AS cnt FROM products WHERE category_id = ?", (cid,))
        if cur.fetchone()["cnt"] > 0:
            cur.execute("UPDATE categories SET is_active = 0, updated_at = ? WHERE id = ?", (payload["now_iso"], cid))
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "mode": "deactivated"}))
        else:
            cur.execute("DELETE FROM categories WHERE id = ?", (cid,))
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "mode": "deleted"}))

    elif op == "upsert_product":
        cur.execute("BEGIN IMMEDIATE;")
        p = payload["product"]
        cur.execute("SELECT id FROM categories WHERE id = ? LIMIT 1", (p["category_id"],))
        if cur.fetchone() is None:
            cur.execute("ROLLBACK;")
            print(json.dumps({"ok": False, "error": "CATEGORY_NOT_FOUND"}))
            sys.exit(0)
        cur.execute("""
        INSERT INTO products (
          id, establishment_id, category_id, name, description, image_url,
          is_pizza, allow_half_and_half, default_flavor_id, fixed_size_code,
          base_price_cents, promotional_price_cents, promo_badge_text, portion_label,
          is_featured, is_available, is_deleted, sort_order, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          category_id = excluded.category_id,
          name = excluded.name,
          description = excluded.description,
          image_url = excluded.image_url,
          is_pizza = excluded.is_pizza,
          allow_half_and_half = excluded.allow_half_and_half,
          default_flavor_id = excluded.default_flavor_id,
          fixed_size_code = excluded.fixed_size_code,
          base_price_cents = excluded.base_price_cents,
          promotional_price_cents = excluded.promotional_price_cents,
          promo_badge_text = excluded.promo_badge_text,
          portion_label = excluded.portion_label,
          is_featured = excluded.is_featured,
          is_available = excluded.is_available,
          is_deleted = excluded.is_deleted,
          sort_order = excluded.sort_order,
          updated_at = excluded.updated_at
        """, (
            p["id"], p["establishment_id"], p["category_id"], p["name"], p.get("description") or "", p.get("image_url"),
            1 if p.get("is_pizza") else 0, 1 if p.get("allow_half_and_half") else 0,
            p.get("default_flavor_id"), p.get("fixed_size_code"),
            p["base_price_cents"], p.get("promotional_price_cents"),
            p.get("promo_badge_text"), p.get("portion_label"),
            1 if p.get("is_featured") else 0, 1 if p.get("is_available", True) else 0,
            1 if p.get("is_deleted", False) else 0, p.get("sort_order", 0), payload["now_iso"]
        ))
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True, "product": p}))

    elif op == "delete_product_safe":
        cur.execute("BEGIN IMMEDIATE;")
        pid = payload["product_id"]
        cur.execute("SELECT COUNT(*) AS cnt FROM order_items WHERE product_id = ?", (pid,))
        has_history = cur.fetchone()["cnt"] > 0
        if has_history:
            cur.execute("UPDATE products SET is_deleted = 1, is_available = 0, updated_at = ? WHERE id = ?", (payload["now_iso"], pid))
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "mode": "soft_deleted_history_preserved"}))
        else:
            cur.execute("DELETE FROM products WHERE id = ?", (pid,))
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "mode": "deleted"}))

    elif op == "upsert_pizza_size":
        cur.execute("BEGIN IMMEDIATE;")
        sz = payload["pizza_size"]
        cur.execute("""
        INSERT INTO pizza_sizes (id, establishment_id, code, name, slices, max_flavors, sort_order, is_active, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          code = excluded.code,
          name = excluded.name,
          slices = excluded.slices,
          max_flavors = excluded.max_flavors,
          sort_order = excluded.sort_order,
          is_active = excluded.is_active,
          updated_at = excluded.updated_at
        """, (sz["id"], sz["establishment_id"], sz["code"], sz["name"], sz["slices"], sz["max_flavors"], sz.get("sort_order", 0), 1 if sz.get("is_active", True) else 0, payload["now_iso"]))
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True, "pizza_size": sz}))

    elif op == "upsert_pizza_flavor":
        cur.execute("BEGIN IMMEDIATE;")
        f = payload["pizza_flavor"]
        cur.execute("""
        INSERT INTO pizza_flavors (id, establishment_id, name, flavor_category, description, image_url, prices_by_size_cents_json, is_available, sort_order, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          flavor_category = excluded.flavor_category,
          description = excluded.description,
          image_url = excluded.image_url,
          prices_by_size_cents_json = excluded.prices_by_size_cents_json,
          is_available = excluded.is_available,
          sort_order = excluded.sort_order,
          updated_at = excluded.updated_at
        """, (f["id"], f["establishment_id"], f["name"], f.get("flavor_category") or "tradicional", f.get("description") or "", f.get("image_url"), json.dumps(f["prices_by_size_cents"]), 1 if f.get("is_available", True) else 0, f.get("sort_order", 0), payload["now_iso"]))
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True, "pizza_flavor": f}))

    elif op == "upsert_product_addon":
        cur.execute("BEGIN IMMEDIATE;")
        a = payload["addon"]
        cur.execute("""
        INSERT INTO product_addons (id, establishment_id, addon_group, name, description, price_cents, is_required, is_available, sort_order, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          addon_group = excluded.addon_group,
          name = excluded.name,
          description = excluded.description,
          price_cents = excluded.price_cents,
          is_required = excluded.is_required,
          is_available = excluded.is_available,
          sort_order = excluded.sort_order,
          updated_at = excluded.updated_at
        """, (a["id"], a["establishment_id"], a["addon_group"], a["name"], a.get("description") or "", a["price_cents"], 1 if a.get("is_required") else 0, 1 if a.get("is_available", True) else 0, a.get("sort_order", 0), payload["now_iso"]))
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True, "addon": a}))

    elif op == "upsert_coupon":
        cur.execute("BEGIN IMMEDIATE;")
        cp = payload["coupon"]
        cur.execute("""
        INSERT INTO coupons (id, establishment_id, code, description, discount_type, discount_value, min_order_cents, max_discount_cents, usage_limit, used_count, expires_at, is_active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          code = excluded.code,
          description = excluded.description,
          discount_type = excluded.discount_type,
          discount_value = excluded.discount_value,
          min_order_cents = excluded.min_order_cents,
          max_discount_cents = excluded.max_discount_cents,
          usage_limit = excluded.usage_limit,
          used_count = CASE WHEN ? = 1 THEN excluded.used_count ELSE coupons.used_count END,
          expires_at = excluded.expires_at,
          is_active = excluded.is_active
        """, (cp["id"], cp["establishment_id"], cp["code"], cp.get("description") or "", cp["discount_type"], cp["discount_value"], cp.get("min_order_cents", 0), cp.get("max_discount_cents"), cp.get("usage_limit"), cp.get("used_count", 0), cp.get("expires_at"), 1 if cp.get("is_active", True) else 0, 1 if cp.get("_explicit_used_count") else 0))
        cur.execute("SELECT used_count FROM coupons WHERE id = ?", (cp["id"],))
        row_cp = cur.fetchone()
        if row_cp is not None:
            cp["used_count"] = row_cp["used_count"]
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True, "coupon": cp}))


    elif op == "revoke_session_jti":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("""
        CREATE TABLE IF NOT EXISTS revoked_admin_sessions (
          jti TEXT PRIMARY KEY,
          expires_at_ms INTEGER NOT NULL,
          revoked_at_ms INTEGER NOT NULL
        );
        """)
        now_ms = int(payload.get("now_ms") or 0)
        cur.execute("DELETE FROM revoked_admin_sessions WHERE expires_at_ms <= ?", (now_ms,))
        cur.execute("""
        INSERT INTO revoked_admin_sessions (jti, expires_at_ms, revoked_at_ms)
        VALUES (?, ?, ?)
        ON CONFLICT(jti) DO UPDATE SET expires_at_ms = excluded.expires_at_ms
        """, (payload["jti"], int(payload["expires_at_ms"]), now_ms))
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True}))

    elif op == "is_session_jti_revoked":
        cur.execute("""
        CREATE TABLE IF NOT EXISTS revoked_admin_sessions (
          jti TEXT PRIMARY KEY,
          expires_at_ms INTEGER NOT NULL,
          revoked_at_ms INTEGER NOT NULL
        );
        """)
        now_ms = int(payload.get("now_ms") or 0)
        cur.execute("SELECT expires_at_ms FROM revoked_admin_sessions WHERE jti = ? LIMIT 1", (payload["jti"],))
        row_jti = cur.fetchone()
        if row_jti is None:
            print(json.dumps({"ok": True, "revoked": False}))
        elif int(row_jti["expires_at_ms"]) <= now_ms:
            cur.execute("BEGIN IMMEDIATE;")
            cur.execute("DELETE FROM revoked_admin_sessions WHERE jti = ?", (payload["jti"],))
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "revoked": False}))
        else:
            print(json.dumps({"ok": True, "revoked": True, "expires_at_ms": int(row_jti["expires_at_ms"])}))


    elif op == "consume_distributed_rate_limit":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("""
        CREATE TABLE IF NOT EXISTS distributed_rate_limits (
          bucket_key TEXT PRIMARY KEY,
          count INTEGER NOT NULL,
          reset_at_ms INTEGER NOT NULL
        );
        """)
        now_ms = int(payload.get("now_ms") or 0)
        window_ms = int(payload.get("window_ms") or 60000)
        max_limit = int(payload.get("max_limit") or 1)
        new_reset = now_ms + window_ms
        bkey = str(payload["bucket_key"])
        cur.execute("SELECT count, reset_at_ms FROM distributed_rate_limits WHERE bucket_key = ? LIMIT 1", (bkey,))
        row_rl = cur.fetchone()
        if row_rl is None or now_ms >= int(row_rl["reset_at_ms"]):
            cur.execute("""
            INSERT INTO distributed_rate_limits (bucket_key, count, reset_at_ms)
            VALUES (?, 1, ?)
            ON CONFLICT(bucket_key) DO UPDATE SET count = 1, reset_at_ms = excluded.reset_at_ms
            """, (bkey, new_reset))
            cnt = 1
            res_at = new_reset
        else:
            cnt = int(row_rl["count"]) + 1
            res_at = int(row_rl["reset_at_ms"])
            cur.execute("UPDATE distributed_rate_limits SET count = ? WHERE bucket_key = ?", (cnt, bkey))
        cur.execute("COMMIT;")
        rem = max(0, max_limit - cnt)
        reset_sec = max(1, (res_at - now_ms + 999) // 1000)
        print(json.dumps({"ok": True, "allowed": cnt <= max_limit, "count": cnt, "limit": max_limit, "remaining": rem, "resetSec": reset_sec}))

    elif op == "check_distributed_rate_limit":
        cur.execute("""
        CREATE TABLE IF NOT EXISTS distributed_rate_limits (
          bucket_key TEXT PRIMARY KEY,
          count INTEGER NOT NULL,
          reset_at_ms INTEGER NOT NULL
        );
        """)
        now_ms = int(payload.get("now_ms") or 0)
        bkey = str(payload["bucket_key"])
        cur.execute("SELECT count, reset_at_ms FROM distributed_rate_limits WHERE bucket_key = ? LIMIT 1", (bkey,))
        row_rl = cur.fetchone()
        if row_rl is None or now_ms >= int(row_rl["reset_at_ms"]):
            print(json.dumps({"ok": True, "count": 0, "resetAt": 0}))
        else:
            print(json.dumps({"ok": True, "count": int(row_rl["count"]), "resetAt": int(row_rl["reset_at_ms"])}))


    elif op == "prune_distributed_rate_limits":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("""
        CREATE TABLE IF NOT EXISTS distributed_rate_limits (
          bucket_key TEXT PRIMARY KEY,
          count INTEGER NOT NULL,
          reset_at_ms INTEGER NOT NULL
        );
        """)
        now_ms = int(payload.get("now_ms") or 0)
        batch_size = max(1, min(5000, int(payload.get("batch_size") or 500)))
        cur.execute(
            "DELETE FROM distributed_rate_limits WHERE bucket_key IN (SELECT bucket_key FROM distributed_rate_limits WHERE reset_at_ms <= ? LIMIT ?)",
            (now_ms, batch_size)
        )
        deleted = cur.rowcount
        cur.execute("SELECT COUNT(*) AS cnt FROM distributed_rate_limits")
        remaining = int(cur.fetchone()["cnt"])
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True, "deleted": deleted, "remaining": remaining}))

    elif op == "upsert_admin_user":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("""
        CREATE TABLE IF NOT EXISTS admin_users (
          id TEXT PRIMARY KEY,
          establishment_id TEXT NOT NULL,
          email TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL,
          role TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          password_salt TEXT NOT NULL,
          is_active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_login_at TEXT
        );
        """)
        u = payload["user"]
        cur.execute("""
        INSERT INTO admin_users (
          id, establishment_id, email, display_name, role, password_hash, password_salt, is_active, created_at, updated_at, last_login_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(email) DO UPDATE SET
          establishment_id = excluded.establishment_id,
          display_name = excluded.display_name,
          role = excluded.role,
          password_hash = excluded.password_hash,
          password_salt = excluded.password_salt,
          is_active = excluded.is_active,
          updated_at = excluded.updated_at
        """, (
          u["id"], u["establishment_id"], u["email"].lower().strip(), u["display_name"], u["role"],
          u["password_hash"], u["password_salt"], 1 if u.get("is_active", True) else 0,
          u["created_at"], u["updated_at"], u.get("last_login_at")
        ))
        cur.execute("SELECT id, establishment_id, email, display_name, role, is_active, created_at, updated_at, last_login_at FROM admin_users WHERE email = ? LIMIT 1", (u["email"].lower().strip(),))
        row_u = dict(cur.fetchone())
        row_u["is_active"] = bool(row_u["is_active"])
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True, "user": row_u}))

    elif op == "get_admin_user_by_email":
        cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='admin_users'")
        if cur.fetchone() is None:
            print(json.dumps({"ok": True, "user": None}))
        else:
            cur.execute("SELECT * FROM admin_users WHERE email = ? LIMIT 1", (str(payload["email"]).lower().strip(),))
            row_u = cur.fetchone()
            if row_u is None:
                print(json.dumps({"ok": True, "user": None}))
            else:
                du = dict(row_u)
                du["is_active"] = bool(du["is_active"])
                print(json.dumps({"ok": True, "user": du}))

    elif op == "touch_admin_user_login":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("UPDATE admin_users SET last_login_at = ?, updated_at = ? WHERE id = ?", (payload["now_iso"], payload["now_iso"], payload["id"]))
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True}))

    elif op == "upsert_push_subscription":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("""
        CREATE TABLE IF NOT EXISTS push_subscriptions (
          id TEXT PRIMARY KEY,
          establishment_id TEXT NOT NULL,
          admin_user_id TEXT NOT NULL,
          endpoint TEXT NOT NULL UNIQUE,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          user_agent TEXT,
          is_active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_success_at TEXT,
          last_error TEXT
        );
        """)
        s = payload["subscription"]
        cur.execute("""
        INSERT INTO push_subscriptions (
          id, establishment_id, admin_user_id, endpoint, p256dh, auth, user_agent, is_active, created_at, updated_at, last_success_at, last_error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, NULL)
        ON CONFLICT(endpoint) DO UPDATE SET
          establishment_id = excluded.establishment_id,
          admin_user_id = excluded.admin_user_id,
          p256dh = excluded.p256dh,
          auth = excluded.auth,
          user_agent = excluded.user_agent,
          is_active = 1,
          updated_at = excluded.updated_at,
          last_error = NULL
        """, (
          s["id"], s["establishment_id"], s["admin_user_id"], s["endpoint"], s["p256dh"], s["auth"],
          s.get("user_agent"), s["created_at"], s["updated_at"]
        ))
        cur.execute("SELECT id, establishment_id, admin_user_id, endpoint, p256dh, auth, user_agent, is_active, created_at, updated_at FROM push_subscriptions WHERE endpoint = ? LIMIT 1", (s["endpoint"],))
        rs = dict(cur.fetchone())
        rs["is_active"] = bool(rs["is_active"])
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True, "subscription": rs}))

    elif op == "deactivate_push_subscription":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='push_subscriptions'")
        if cur.fetchone() is None:
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "updated": 0}))
        else:
            est_id = payload.get("establishment_id")
            if est_id and est_id != "*":
                cur.execute(
                  "UPDATE push_subscriptions SET is_active = 0, last_error = COALESCE(?, last_error), updated_at = ? WHERE endpoint = ? AND establishment_id = ?",
                  (payload.get("last_error"), payload["now_iso"], payload["endpoint"], est_id)
                )
            else:
                cur.execute(
                  "UPDATE push_subscriptions SET is_active = 0, last_error = COALESCE(?, last_error), updated_at = ? WHERE endpoint = ?",
                  (payload.get("last_error"), payload["now_iso"], payload["endpoint"])
                )
            upd = cur.rowcount
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "updated": upd}))

    elif op == "list_active_push_subscriptions":
        cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='push_subscriptions'")
        if cur.fetchone() is None:
            print(json.dumps({"ok": True, "subscriptions": []}))
        else:
            est_id = payload.get("establishment_id")
            if est_id and est_id != "*":
                cur.execute("SELECT * FROM push_subscriptions WHERE establishment_id = ? AND is_active = 1 ORDER BY updated_at DESC", (est_id,))
            else:
                cur.execute("SELECT * FROM push_subscriptions WHERE is_active = 1 ORDER BY updated_at DESC")
            subs = []
            for r in cur.fetchall():
                d = dict(r)
                d["is_active"] = bool(d["is_active"])
                subs.append(d)
            print(json.dumps({"ok": True, "subscriptions": subs}))

    elif op == "enqueue_notification_event":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("""
        CREATE TABLE IF NOT EXISTS order_notification_events (
          id TEXT PRIMARY KEY,
          establishment_id TEXT NOT NULL,
          order_id TEXT NOT NULL,
          public_code TEXT NOT NULL,
          event_type TEXT NOT NULL,
          channel TEXT NOT NULL,
          target_subscription_id TEXT,
          dedup_key TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL,
          attempt_count INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 3,
          last_error TEXT,
          next_retry_at TEXT,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          dispatched_at TEXT
        );
        """)
        ev = payload["event"]
        cur.execute("SELECT id, status FROM order_notification_events WHERE dedup_key = ? LIMIT 1", (ev["dedup_key"],))
        existing = cur.fetchone()
        if existing is not None:
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "deduplicated": True, "id": existing["id"], "status": existing["status"]}))
        else:
            cur.execute("""
            INSERT INTO order_notification_events (
              id, establishment_id, order_id, public_code, event_type, channel, target_subscription_id,
              dedup_key, status, attempt_count, max_attempts, last_error, next_retry_at, payload_json, created_at, updated_at, dispatched_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (
              ev["id"], ev["establishment_id"], ev["order_id"], ev["public_code"], ev["event_type"], ev["channel"],
              ev.get("target_subscription_id"), ev["dedup_key"], ev.get("status", "pending"), int(ev.get("attempt_count", 0)),
              int(ev.get("max_attempts", 3)), ev.get("last_error"), ev.get("next_retry_at"),
              json.dumps(ev.get("payload") or {}), ev["created_at"], ev["updated_at"], ev.get("dispatched_at")
            ))
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "deduplicated": False, "id": ev["id"], "status": ev.get("status", "pending")}))

    elif op == "list_pending_notification_events":
        cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='order_notification_events'")
        if cur.fetchone() is None:
            print(json.dumps({"ok": True, "events": []}))
        else:
            limit_n = max(1, min(200, int(payload.get("limit") or 50)))
            now_iso = str(payload["now_iso"])
            cur.execute("""
            SELECT * FROM order_notification_events
             WHERE status = 'pending'
               AND (next_retry_at IS NULL OR next_retry_at <= ?)
             ORDER BY created_at ASC
             LIMIT ?
            """, (now_iso, limit_n))
            evs = []
            for r in cur.fetchall():
                d = dict(r)
                try:
                    d["payload"] = json.loads(d.pop("payload_json") or "{}")
                except Exception:
                    d["payload"] = {}
                evs.append(d)
            print(json.dumps({"ok": True, "events": evs}))

    elif op == "claim_pending_notification_events":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='order_notification_events'")
        if cur.fetchone() is None:
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "events": []}))
        else:
            # Migração idempotente de bancos SQLite pré-20
            cur.execute("PRAGMA table_info(order_notification_events)")
            cols = {r["name"] for r in cur.fetchall()}
            if "claimed_by" not in cols:
                cur.execute("ALTER TABLE order_notification_events ADD COLUMN claimed_by TEXT;")
            if "claimed_at" not in cols:
                cur.execute("ALTER TABLE order_notification_events ADD COLUMN claimed_at TEXT;")
            if "lease_expires_at" not in cols:
                cur.execute("ALTER TABLE order_notification_events ADD COLUMN lease_expires_at TEXT;")
            if "claim_token" not in cols:
                cur.execute("ALTER TABLE order_notification_events ADD COLUMN claim_token TEXT;")
            if "fencing_token" not in cols:
                cur.execute("ALTER TABLE order_notification_events ADD COLUMN fencing_token INTEGER NOT NULL DEFAULT 0;")
            channel = str(payload.get("channel") or "web_push")
            worker_id = str(payload.get("worker_id") or "worker-sqlite")
            batch_nonce = str(payload.get("claim_batch_nonce") or f"{time.time_ns()}")
            now_iso = str(payload["now_iso"])
            lease_exp = str(payload["lease_expires_at"])
            limit_n = max(1, min(200, int(payload.get("limit") or 10)))
            cur.execute("""
            SELECT id, status, COALESCE(fencing_token, 0) AS fencing_token
              FROM order_notification_events
             WHERE channel = ?
               AND (
                 (status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?))
                 OR (status = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
               )
             ORDER BY created_at ASC
             LIMIT ?
            """, (channel, now_iso, now_iso, limit_n))
            candidates = cur.fetchall()
            claimed_rows = []
            for cand in candidates:
                cid = cand["id"]
                was_recovered = cand["status"] == "processing"
                next_fence = int(cand["fencing_token"] or 0) + 1
                claim_tok = f"claim-{batch_nonce}-{next_fence}-{cid}"
                cur.execute("""
                UPDATE order_notification_events
                   SET status = 'processing',
                       claimed_by = ?,
                       claim_token = ?,
                       fencing_token = COALESCE(fencing_token, 0) + 1,
                       claimed_at = ?,
                       lease_expires_at = ?,
                       updated_at = ?
                 WHERE id = ?
                   AND COALESCE(fencing_token, 0) = ?
                   AND (
                     (status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?))
                     OR (status = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
                   )
                """, (worker_id, claim_tok, now_iso, lease_exp, now_iso, cid, next_fence - 1, now_iso, now_iso))
                if cur.rowcount == 1:
                    cur.execute("SELECT * FROM order_notification_events WHERE id = ? LIMIT 1", (cid,))
                    r = cur.fetchone()
                    if r is not None:
                        d = dict(r)
                        d["was_recovered"] = was_recovered
                        try:
                            d["payload"] = json.loads(d.pop("payload_json") or "{}")
                        except Exception:
                            d["payload"] = {}
                        claimed_rows.append(d)
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "events": claimed_rows}))

    elif op == "renew_notification_event_lease":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("PRAGMA table_info(order_notification_events)")
        cols = {r["name"] for r in cur.fetchall()}
        if "claim_token" not in cols or "fencing_token" not in cols:
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "renewed": False}))
        else:
            cur.execute("""
            UPDATE order_notification_events
               SET lease_expires_at = ?,
                   updated_at = ?
             WHERE id = ?
               AND status = 'processing'
               AND claim_token = ?
               AND fencing_token = ?
               AND (lease_expires_at IS NULL OR lease_expires_at > ?)
            """, (
              payload["lease_expires_at"], payload["now_iso"], payload["id"],
              payload["claim_token"], int(payload["fencing_token"]), payload["now_iso"]
            ))
            renewed = cur.rowcount == 1
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "renewed": renewed, "lease_expires_at": payload["lease_expires_at"] if renewed else None}))

    elif op == "update_notification_event_status":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("PRAGMA table_info(order_notification_events)")
        cols = {r["name"] for r in cur.fetchall()}
        if "claim_token" not in cols:
            cur.execute("ALTER TABLE order_notification_events ADD COLUMN claim_token TEXT;")
        if "fencing_token" not in cols:
            cur.execute("ALTER TABLE order_notification_events ADD COLUMN fencing_token INTEGER NOT NULL DEFAULT 0;")
        exp_claim = payload.get("expected_claim_token")
        exp_fence = payload.get("expected_fencing_token")
        if exp_claim is not None and exp_fence is not None:
            cur.execute("""
            UPDATE order_notification_events
               SET status = ?,
                   attempt_count = ?,
                   last_error = ?,
                   next_retry_at = ?,
                   dispatched_at = COALESCE(?, dispatched_at),
                   claimed_by = CASE WHEN ? = 'processing' THEN COALESCE(?, claimed_by) ELSE NULL END,
                   claim_token = CASE WHEN ? = 'processing' THEN COALESCE(?, claim_token) ELSE NULL END,
                   claimed_at = CASE WHEN ? = 'processing' THEN COALESCE(?, claimed_at) ELSE NULL END,
                   lease_expires_at = CASE WHEN ? = 'processing' THEN COALESCE(?, lease_expires_at) ELSE NULL END,
                   updated_at = ?
             WHERE id = ?
               AND status = 'processing'
               AND claim_token = ?
               AND fencing_token = ?
            """, (
              payload["status"], int(payload["attempt_count"]), payload.get("last_error"),
              payload.get("next_retry_at"), payload.get("dispatched_at"),
              payload["status"], payload.get("claimed_by"),
              payload["status"], payload.get("claim_token"),
              payload["status"], payload.get("claimed_at"),
              payload["status"], payload.get("lease_expires_at"),
              payload["updated_at"], payload["id"],
              str(exp_claim), int(exp_fence)
            ))
            upd = cur.rowcount == 1
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "updated": upd, "fencing_rejected": not upd}))
        else:
            cur.execute("""
            UPDATE order_notification_events
               SET status = ?,
                   attempt_count = ?,
                   last_error = ?,
                   next_retry_at = ?,
                   dispatched_at = COALESCE(?, dispatched_at),
                   claimed_by = CASE WHEN ? = 'processing' THEN COALESCE(?, claimed_by) ELSE NULL END,
                   claim_token = CASE WHEN ? = 'processing' THEN COALESCE(?, claim_token) ELSE NULL END,
                   claimed_at = CASE WHEN ? = 'processing' THEN COALESCE(?, claimed_at) ELSE NULL END,
                   lease_expires_at = CASE WHEN ? = 'processing' THEN COALESCE(?, lease_expires_at) ELSE NULL END,
                   updated_at = ?
             WHERE id = ?
            """, (
              payload["status"], int(payload["attempt_count"]), payload.get("last_error"),
              payload.get("next_retry_at"), payload.get("dispatched_at"),
              payload["status"], payload.get("claimed_by"),
              payload["status"], payload.get("claim_token"),
              payload["status"], payload.get("claimed_at"),
              payload["status"], payload.get("lease_expires_at"),
              payload["updated_at"], payload["id"]
            ))
            cur.execute("COMMIT;")
            print(json.dumps({"ok": True, "updated": cur.rowcount == 1, "fencing_rejected": False}))

    elif op == "list_notification_events":
        cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='order_notification_events'")
        if cur.fetchone() is None:
            print(json.dumps({"ok": True, "events": []}))
        else:
            est_id = payload.get("establishment_id")
            order_id = payload.get("order_id")
            limit_n = max(1, min(2000, int(payload.get("limit") or 100)))
            if est_id and est_id != "*" and order_id:
                cur.execute("SELECT * FROM order_notification_events WHERE establishment_id = ? AND order_id = ? ORDER BY created_at DESC LIMIT ?", (est_id, order_id, limit_n))
            elif est_id and est_id != "*":
                cur.execute("SELECT * FROM order_notification_events WHERE establishment_id = ? ORDER BY created_at DESC LIMIT ?", (est_id, limit_n))
            elif order_id:
                cur.execute("SELECT * FROM order_notification_events WHERE order_id = ? ORDER BY created_at DESC LIMIT ?", (order_id, limit_n))
            else:
                cur.execute("SELECT * FROM order_notification_events ORDER BY created_at DESC LIMIT ?", (limit_n,))
            evs = []
            for r in cur.fetchall():
                d = dict(r)
                try:
                    d["payload"] = json.loads(d.pop("payload_json") or "{}")
                except Exception:
                    d["payload"] = {}
                evs.append(d)
            print(json.dumps({"ok": True, "events": evs}))

    elif op == "update_establishment_settings":
        cur.execute("BEGIN IMMEDIATE;")
        cur.execute("UPDATE establishment_config SET establishment_json = ?, settings_json = ?, updated_at = ? WHERE id = ?", (
            json.dumps(payload["establishment"]),
            json.dumps(payload["settings"]),
            payload["now_iso"],
            payload["establishment"]["id"]
        ))
        cur.execute("COMMIT;")
        print(json.dumps({"ok": True}))

except Exception as e:
    try:
        cur.execute("ROLLBACK;")
    except Exception:
        pass
    print(json.dumps({"ok": False, "error": str(e)}))
finally:
    conn.close()
`;


export class SqliteOrderStore {
  constructor(dbPath) {
    this.dbPath = dbPath;
    const dir = path.dirname(this.dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  _exec(op, payload = {}) {
    const res = spawnSync('python3', ['-c', PYTHON_SQLITE_SCRIPT, this.dbPath, op], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      maxBuffer: 50 * 1024 * 1024
    });
    if (res.error) {
      throw new Error(`DATABASE_CONNECTION_FAILED:${res.error.message}`);
    }
    if (res.status !== 0 && !res.stdout) {
      throw new Error(`DATABASE_TRANSACTION_FAILED:${res.stderr || 'unknown'}`);
    }
    let parsed;
    try {
      parsed = JSON.parse((res.stdout || '').trim());
    } catch {
      throw new Error(`DATABASE_PROTOCOL_ERROR:${res.stdout || res.stderr}`);
    }
    if (!parsed.ok) {
      throw new Error(parsed.error || 'DATABASE_TRANSACTION_FAILED');
    }
    return parsed;
  }

  loadAll(pendingAuditLogs = []) {
    return this._exec('load_all', { pending_audit_logs: pendingAuditLogs });
  }

  getOrderByIdempotencyKey(idempotencyKey) {
    return this._exec('get_order_by_idempotency_key', { idempotency_key: idempotencyKey }).order;
  }

  getOrderByIdOrCode(idOrCode) {
    return this._exec('get_order_by_id_or_code', { id_or_code: idOrCode }).order;
  }

  createOrderTransaction(txPayload) {
    return this._exec('create_order_tx', txPayload);
  }

  claimWhatsAppMessageForDispatch(message, options = {}) {
    return this._exec('claim_wa_message', {
      message,
      force_retry: Boolean(options.forceRetry),
      allow_uncertain_resend: Boolean(options.allowUncertainResend),
      now_iso: new Date().toISOString()
    });
  }

  saveWhatsAppMessage(message, orderWhatsappStatus = null) {
    return this._exec('save_wa_message', {
      message,
      order_whatsapp_status: orderWhatsappStatus
    });
  }

  claimCapiEventForRecovery(eventId, options = {}) {
    return this._exec('claim_capi_event_recovery', {
      event_id: eventId,
      allow_uncertain_resend: Boolean(options.allowUncertainResend)
    });
  }

  updateTrackingEventCapiStatus(eventId, dispatched, status) {
    return this._exec('update_tracking_event_capi', {
      event_id: eventId,
      server_capi_dispatched: Boolean(dispatched),
      server_capi_status: status
    });
  }

  updateOrderStatus(payload) {
    return this._exec('update_order_status', payload);
  }

  confirmOrderPayment(payload) {
    return this._exec('confirm_payment', payload);
  }

  saveTrackingEvent(event) {
    return this._exec('save_tracking_event', { event });
  }

  recordAuditLog(entry) {
    return this._exec('record_audit_log', entry);
  }

  getIntegrityReport(pendingAuditLogs = []) {
    return this._exec('integrity_report', { pending_audit_logs: pendingAuditLogs });
  }


  seedCatalogIfEmpty(payload) {
    return this._exec('seed_catalog_if_empty', payload);
  }

  upsertCategory(category) {
    return this._exec('upsert_category', { category, now_iso: new Date().toISOString() });
  }

  reorderCategories(orderedIds) {
    return this._exec('reorder_categories', { ordered_ids: orderedIds, now_iso: new Date().toISOString() });
  }

  deleteCategorySafe(categoryId) {
    return this._exec('delete_category_safe', { category_id: categoryId, now_iso: new Date().toISOString() });
  }

  upsertProduct(product) {
    return this._exec('upsert_product', { product, now_iso: new Date().toISOString() });
  }

  deleteProductSafe(productId) {
    return this._exec('delete_product_safe', { product_id: productId, now_iso: new Date().toISOString() });
  }

  upsertPizzaSize(pizzaSize) {
    return this._exec('upsert_pizza_size', { pizza_size: pizzaSize, now_iso: new Date().toISOString() });
  }

  upsertPizzaFlavor(pizzaFlavor) {
    return this._exec('upsert_pizza_flavor', { pizza_flavor: pizzaFlavor, now_iso: new Date().toISOString() });
  }

  upsertProductAddon(addon) {
    return this._exec('upsert_product_addon', { addon, now_iso: new Date().toISOString() });
  }

  upsertCoupon(coupon) {
    return this._exec('upsert_coupon', { coupon });
  }


  consumeDistributedRateLimit(bucketKey, maxLimit, windowMs = 60_000, nowMs = Date.now()) {
    return this._exec("consume_distributed_rate_limit", {
      bucket_key: String(bucketKey),
      max_limit: Number(maxLimit),
      window_ms: Number(windowMs),
      now_ms: Number(nowMs)
    });
  }

  checkDistributedRateLimit(bucketKey, nowMs = Date.now()) {
    return this._exec("check_distributed_rate_limit", {
      bucket_key: String(bucketKey),
      now_ms: Number(nowMs)
    });
  }

  pruneDistributedRateLimits(batchSize = 500, nowMs = Date.now()) {
    return this._exec("prune_distributed_rate_limits", {
      batch_size: Number(batchSize),
      now_ms: Number(nowMs)
    });
  }

  revokeSessionJti(jti, expiresAtMs, nowMs = Date.now()) {
    return this._exec("revoke_session_jti", { jti: String(jti), expires_at_ms: Number(expiresAtMs), now_ms: Number(nowMs) });
  }

  isSessionJtiRevoked(jti, nowMs = Date.now()) {
    return this._exec("is_session_jti_revoked", { jti: String(jti), now_ms: Number(nowMs) });
  }

  updateEstablishmentSettings(establishment, settings) {
    return this._exec('update_establishment_settings', { establishment, settings, now_iso: new Date().toISOString() });
  }

  checkAndRecordWebhookEvent(payload) {
    return this._exec('check_and_record_webhook_event', payload);
  }

  upsertAdminUser(user) {
    return this._exec('upsert_admin_user', { user });
  }

  getAdminUserByEmail(email) {
    return this._exec('get_admin_user_by_email', { email: String(email || '').trim().toLowerCase() });
  }

  touchAdminUserLogin(id, nowIso = new Date().toISOString()) {
    return this._exec('touch_admin_user_login', { id: String(id), now_iso: nowIso });
  }

  upsertPushSubscription(subscription) {
    return this._exec('upsert_push_subscription', { subscription });
  }

  deactivatePushSubscription({ endpoint, establishment_id = null, last_error = null, now_iso = new Date().toISOString() }) {
    return this._exec('deactivate_push_subscription', {
      endpoint: String(endpoint),
      establishment_id,
      last_error,
      now_iso
    });
  }

  listActivePushSubscriptions(establishmentId = null) {
    return this._exec('list_active_push_subscriptions', { establishment_id: establishmentId });
  }

  enqueueNotificationEvent(event) {
    return this._exec('enqueue_notification_event', { event });
  }

  listPendingNotificationEvents(limit = 50, nowIso = new Date().toISOString()) {
    return this._exec('list_pending_notification_events', { limit, now_iso: nowIso });
  }

  claimPendingNotificationEvents({ channel = 'web_push', worker_id = 'worker-sqlite', claim_batch_nonce = null, now_iso = new Date().toISOString(), lease_expires_at, limit = 10 }) {
    return this._exec('claim_pending_notification_events', {
      channel,
      worker_id,
      claim_batch_nonce,
      now_iso,
      lease_expires_at,
      limit
    });
  }

  renewNotificationEventLease({ id, claim_token, fencing_token, now_iso = new Date().toISOString(), lease_expires_at }) {
    return this._exec('renew_notification_event_lease', {
      id: String(id),
      claim_token: String(claim_token),
      fencing_token: Number(fencing_token),
      now_iso,
      lease_expires_at
    });
  }

  updateNotificationEventStatus(payload) {
    return this._exec('update_notification_event_status', payload);
  }

  listNotificationEvents({ establishment_id = null, order_id = null, limit = 100 } = {}) {
    return this._exec('list_notification_events', { establishment_id, order_id, limit });
  }
}
