-- =============================================================================
-- ARGON 4 — NEON MISSÃO 25.2 (R1 / R3): VERIFICADOR POSTGRESQL / SUPABASE FAIL-CLOSED (0001–0015)
-- Execute com: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify_staging_pg.sql
--
-- COMPORTAMENTO FAIL-CLOSED:
--   Qualquer ausência de tabela, coluna, tipo, índice, constraint, RLS, policy,
--   expressão USING/WITH CHECK enfraquecida, função RLS sem SECURITY DEFINER ou
--   sem search_path seguro, privilégio indevido em tabelas backend-only, privilégio
--   excessivo para anon/PUBLIC/authenticated ou AUSÊNCIA de privilégio obrigatório
--   para authenticated em tabelas RLS dispara RAISE EXCEPTION e encerra psql com exit != 0.
-- =============================================================================

-- 1. Verificar existência e RLS habilitado em todas as tabelas críticas (Migrations 0001–0015)
DO $$
DECLARE
  v_table TEXT;
  v_rls BOOLEAN;
  v_expected_tables TEXT[] := ARRAY[
    'establishments',
    'admin_users',
    'store_settings',
    'categories',
    'pizza_sizes',
    'products',
    'product_variations',
    'pizza_flavors',
    'product_addons',
    'promotions',
    'coupons',
    'customers',
    'customer_addresses',
    'orders',
    'order_items',
    'payments',
    'order_status_history',
    'whatsapp_messages',
    'whatsapp_outbox',
    'campaign_attributions',
    'tracking_events',
    'operation_audit_logs',
    'webhook_events_dedup',
    'revoked_admin_sessions',
    'distributed_rate_limits',
    'push_subscriptions',
    'order_notification_events'
  ];
BEGIN
  FOREACH v_table IN ARRAY v_expected_tables LOOP
    SELECT rowsecurity INTO v_rls
    FROM pg_tables
    WHERE schemaname = 'public' AND tablename = v_table;

    IF NOT FOUND THEN
      RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][TABLE_MISSING] Tabela obrigatória ausente: public.%', v_table;
    END IF;

    IF v_rls IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][RLS_DISABLED] RLS não está habilitado em public.%', v_table;
    END IF;
  END LOOP;
  RAISE NOTICE '[VERIFY_PG_OK] 1/8 Todas as 27 tabelas críticas existem com RLS habilitado.';
END $$;

-- 2. Verificar colunas obrigatórias e tipos críticos (Pedidos, Outbox, Lease/Fencing e Admin Reconciliado 0012–0015)
DO $$
DECLARE
  v_dtype TEXT;
  v_req RECORD;
BEGIN
  FOR v_req IN
    SELECT * FROM (VALUES
      ('orders', 'establishment_id', 'uuid'),
      ('orders', 'idempotency_key', 'text'),
      ('orders', 'public_code', 'text'),
      ('orders', 'total_cents', 'integer'),
      ('orders', 'status', 'text'),
      ('order_notification_events', 'establishment_id', 'text'),
      ('order_notification_events', 'order_id', 'text'),
      ('order_notification_events', 'channel', 'text'),
      ('order_notification_events', 'status', 'text'),
      ('order_notification_events', 'dedup_key', 'text'),
      ('order_notification_events', 'claimed_by', 'text'),
      ('order_notification_events', 'claimed_at', 'timestamp with time zone'),
      ('order_notification_events', 'lease_expires_at', 'timestamp with time zone'),
      ('order_notification_events', 'claim_token', 'text'),
      ('order_notification_events', 'fencing_token', 'bigint'),
      ('distributed_rate_limits', 'bucket_key', 'text'),
      ('revoked_admin_sessions', 'jti', 'text'),
      ('admin_users', 'id', 'uuid'),
      ('admin_users', 'establishment_id', 'uuid'),
      ('admin_users', 'email', 'text'),
      ('admin_users', 'full_name', 'text'),
      ('admin_users', 'display_name', 'text'),
      ('admin_users', 'password_hash', 'text'),
      ('admin_users', 'password_salt', 'text'),
      ('admin_users', 'updated_at', 'timestamp with time zone'),
      ('admin_users', 'external_id', 'text'),
      ('push_subscriptions', 'endpoint', 'text')
    ) AS t(tbl, col, expected_type)
  LOOP
    SELECT data_type INTO v_dtype
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = v_req.tbl
      AND column_name = v_req.col;

    IF NOT FOUND THEN
      RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][COLUMN_MISSING] Coluna obrigatória ausente: public.%.%', v_req.tbl, v_req.col;
    END IF;

    IF v_dtype <> v_req.expected_type AND NOT (v_req.expected_type = 'text' AND v_dtype IN ('character varying', 'text')) THEN
      RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][COLUMN_TYPE_MISMATCH] public.%.% tem tipo %, esperado %',
        v_req.tbl, v_req.col, v_dtype, v_req.expected_type;
    END IF;
  END LOOP;
  RAISE NOTICE '[VERIFY_PG_OK] 2/8 Colunas obrigatórias e tipos críticos (incluindo 0013–0015) validados.';
END $$;

-- 3. Verificar índices obrigatórios (idempotência, deduplicação, segurança, lease e fencing)
DO $$
DECLARE
  v_idx TEXT;
  v_exists BOOLEAN;
  v_required_indexes TEXT[] := ARRAY[
    'uq_orders_establishment_idempotency',
    'uq_orders_establishment_public_code',
    'idx_whatsapp_outbox_pending',
    'idx_revoked_admin_sessions_expires_at',
    'idx_distributed_rate_limits_reset',
    'idx_admin_users_est_email',
    'uq_admin_users_external_id',
    'idx_push_subscriptions_est_active',
    'idx_order_notif_events_status_retry',
    'idx_order_notif_events_order',
    'idx_order_notif_events_claimable',
    'idx_order_notif_events_fencing'
  ];
BEGIN
  FOREACH v_idx IN ARRAY v_required_indexes LOOP
    SELECT EXISTS (
      SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = v_idx
    ) INTO v_exists;

    IF NOT v_exists THEN
      RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][INDEX_MISSING] Índice obrigatório ausente: public.%', v_idx;
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname = 'uq_orders_establishment_idempotency'
      AND indexdef ILIKE 'CREATE UNIQUE INDEX%'
  ) THEN
    RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][INDEX_NOT_UNIQUE] uq_orders_establishment_idempotency deve ser UNIQUE.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'order_notification_events'
      AND indexdef ILIKE 'CREATE UNIQUE INDEX%'
      AND indexdef ILIKE '%dedup_key%'
  ) THEN
    RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][OUTBOX_DEDUP_INDEX_MISSING] Índice UNIQUE em order_notification_events(dedup_key) ausente.';
  END IF;

  RAISE NOTICE '[VERIFY_PG_OK] 3/8 Índices obrigatórios de idempotência, outbox, segurança, lease e fencing validados.';
END $$;

-- 4. Verificar políticas RLS multi-tenant obrigatórias E suas expressões USING / WITH CHECK (Migration 0006 + 24.1/25.1)
DO $$
DECLARE
  v_pol RECORD;
  v_qual TEXT;
  v_with_check TEXT;
BEGIN
  FOR v_pol IN
    SELECT * FROM (VALUES
      ('admin_users', 'rls_admin_users_select', TRUE, FALSE, 'owner', 'kitchen'),
      ('admin_users', 'rls_admin_users_manage', TRUE, TRUE, 'owner', 'manager'),
      ('store_settings', 'rls_store_settings_select', TRUE, FALSE, 'owner', 'kitchen'),
      ('store_settings', 'rls_store_settings_modify', TRUE, TRUE, 'owner', 'kitchen'),
      ('coupons', 'rls_coupons_admin_all', TRUE, TRUE, 'owner', 'kitchen'),
      ('orders', 'rls_orders_tenant_select', TRUE, FALSE, 'kitchen', NULL),
      ('orders', 'rls_orders_tenant_update', TRUE, TRUE, 'kitchen', NULL),
      ('order_items', 'rls_order_items_tenant_select', TRUE, FALSE, 'kitchen', NULL),
      ('payments', 'rls_payments_tenant_select', TRUE, FALSE, 'owner', 'kitchen'),
      ('payments', 'rls_payments_tenant_update', TRUE, TRUE, 'owner', 'kitchen'),
      ('customers', 'rls_customers_tenant_select', TRUE, FALSE, 'owner', NULL),
      ('customer_addresses', 'rls_customer_addresses_tenant_select', TRUE, FALSE, 'owner', NULL),
      ('whatsapp_outbox', 'rls_whatsapp_outbox_tenant_select', TRUE, FALSE, 'owner', NULL),
      ('operation_audit_logs', 'rls_operation_audit_logs_tenant_select', TRUE, FALSE, 'owner', 'kitchen')
    ) AS p(tbl, polname, require_qual, require_with_check, must_include_role, must_exclude_role)
  LOOP
    SELECT qual, with_check INTO v_qual, v_with_check
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = v_pol.tbl
      AND policyname = v_pol.polname;

    IF NOT FOUND THEN
      RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][POLICY_MISSING] Policy RLS obrigatória ausente: %.%', v_pol.tbl, v_pol.polname;
    END IF;

    IF v_pol.require_qual THEN
      IF v_qual IS NULL OR btrim(lower(v_qual)) IN ('true', '(true)') OR v_qual NOT ILIKE '%current_user_has_establishment_role%' THEN
        RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][POLICY_EXPRESSION_WEAK] Policy %.% possui expressão USING enfraquecida ou sem current_user_has_establishment_role: %',
          v_pol.tbl, v_pol.polname, COALESCE(v_qual, '<NULL>');
      END IF;
      IF v_pol.must_include_role IS NOT NULL AND v_qual NOT ILIKE ('%' || v_pol.must_include_role || '%') THEN
        RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][POLICY_EXPRESSION_WEAK] Policy %.% USING não contempla papel obrigatório %',
          v_pol.tbl, v_pol.polname, v_pol.must_include_role;
      END IF;
      IF v_pol.must_exclude_role IS NOT NULL AND v_qual ILIKE ('%' || v_pol.must_exclude_role || '%') THEN
        RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][POLICY_EXPRESSION_WEAK] Policy %.% USING concede acesso indevido ao papel %',
          v_pol.tbl, v_pol.polname, v_pol.must_exclude_role;
      END IF;
    END IF;

    IF v_pol.require_with_check THEN
      IF v_with_check IS NULL OR btrim(lower(v_with_check)) IN ('true', '(true)') OR v_with_check NOT ILIKE '%current_user_has_establishment_role%' THEN
        RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][POLICY_EXPRESSION_WEAK] Policy %.% possui expressão WITH CHECK enfraquecida ou ausente: %',
          v_pol.tbl, v_pol.polname, COALESCE(v_with_check, '<NULL>');
      END IF;
      IF v_pol.must_exclude_role IS NOT NULL AND v_with_check ILIKE ('%' || v_pol.must_exclude_role || '%') THEN
        RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][POLICY_EXPRESSION_WEAK] Policy %.% WITH CHECK concede escrita indevida ao papel %',
          v_pol.tbl, v_pol.polname, v_pol.must_exclude_role;
      END IF;
    END IF;
  END LOOP;
  RAISE NOTICE '[VERIFY_PG_OK] 4/8 Políticas RLS multi-tenant e suas expressões USING/WITH CHECK verificadas.';
END $$;

-- 5. Verificar privilégios (AUD-25-03 / R3): backend-only zero grants, RLS zero anon/PUBLIC,
--    sem privilégios excessivos para authenticated E com todos os privilégios obrigatórios presentes
DO $$
DECLARE
  v_bad_grant RECORD;
  v_rls_rule RECORD;
  v_req_priv TEXT;
BEGIN
  -- 5A. Tabelas estritamente backend-only: ZERO privilégios para anon, authenticated e PUBLIC
  SELECT grantee, table_name, privilege_type
  INTO v_bad_grant
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public'
    AND table_name IN (
      'revoked_admin_sessions',
      'distributed_rate_limits',
      'push_subscriptions',
      'order_notification_events',
      'webhook_events_dedup'
    )
    AND grantee IN ('anon', 'authenticated', 'PUBLIC')
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][EXCESSIVE_PRIVILEGE] Privilégio indevido em tabela backend-only: grantee=% tem % em public.%',
      v_bad_grant.grantee, v_bad_grant.privilege_type, v_bad_grant.table_name;
  END IF;

  -- 5B. Tabelas protegidas por RLS para authenticated: ZERO privilégios para anon e PUBLIC
  SELECT grantee, table_name, privilege_type
  INTO v_bad_grant
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public'
    AND table_name IN (
      'orders',
      'order_items',
      'customers',
      'customer_addresses',
      'payments',
      'whatsapp_outbox',
      'operation_audit_logs',
      'store_settings',
      'admin_users',
      'coupons'
    )
    AND grantee IN ('anon', 'PUBLIC')
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][EXCESSIVE_PRIVILEGE] Privilégio indevido para anon/PUBLIC em tabela RLS: grantee=% tem % em public.%',
      v_bad_grant.grantee, v_bad_grant.privilege_type, v_bad_grant.table_name;
  END IF;

  -- 5C & 5D. Matriz exata de privilégios para authenticated nas 10 tabelas RLS (Migration 0015):
  --   5C rejeita privilégios excedentes; 5D reprova ausência de qualquer privilégio obrigatório.
  FOR v_rls_rule IN
    SELECT * FROM (VALUES
      ('orders', ARRAY['SELECT', 'UPDATE']),
      ('order_items', ARRAY['SELECT']),
      ('payments', ARRAY['SELECT', 'UPDATE']),
      ('customers', ARRAY['SELECT']),
      ('customer_addresses', ARRAY['SELECT']),
      ('whatsapp_outbox', ARRAY['SELECT']),
      ('operation_audit_logs', ARRAY['SELECT']),
      ('store_settings', ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']),
      ('admin_users', ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']),
      ('coupons', ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
    ) AS r(tbl, required_privs)
  LOOP
    -- 5C. Tabelas protegidas por RLS: nenhum privilégio além da matriz permitida
    SELECT grantee, table_name, privilege_type
    INTO v_bad_grant
    FROM information_schema.role_table_grants
    WHERE table_schema = 'public'
      AND table_name = v_rls_rule.tbl
      AND grantee = 'authenticated'
      AND NOT (privilege_type = ANY(v_rls_rule.required_privs))
    LIMIT 1;

    IF FOUND THEN
      RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][EXCESSIVE_PRIVILEGE] Privilégio excessivo para authenticated em public.%: %',
        v_bad_grant.table_name, v_bad_grant.privilege_type;
    END IF;

    -- 5D (R3): confirmar que TODOS os privilégios obrigatórios estão presentes para authenticated
    FOREACH v_req_priv IN ARRAY v_rls_rule.required_privs LOOP
      IF NOT has_table_privilege('authenticated', format('public.%I', v_rls_rule.tbl), v_req_priv) THEN
        RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][MISSING_REQUIRED_PRIVILEGE] Privilégio obrigatório ausente para authenticated em public.%: %',
          v_rls_rule.tbl, v_req_priv;
      END IF;
    END LOOP;
  END LOOP;

  RAISE NOTICE '[VERIFY_PG_OK] 5/8 Privilégios backend-only (5A), bloqueio anon/PUBLIC (5B), sem excessos (5C) e todos os obrigatórios presentes para authenticated (5D) validados.';
END $$;

-- 6. Verificar view pública segura de vitrine e função RLS (SECURITY DEFINER + search_path + ACL nativa via aclexplode/acldefault — R1)
DO $$
DECLARE
  v_prosecdef BOOLEAN;
  v_proconfig TEXT[];
  v_proacl aclitem[];
  v_proowner OID;
  v_has_safe_search_path BOOLEAN := FALSE;
  v_cfg TEXT;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.views
    WHERE table_schema = 'public' AND table_name = 'v_public_storefront_settings'
  ) THEN
    RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][VIEW_MISSING] View pública public.v_public_storefront_settings ausente.';
  END IF;

  SELECT p.prosecdef, p.proconfig, p.proacl, p.proowner
  INTO v_prosecdef, v_proconfig, v_proacl, v_proowner
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'current_user_has_establishment_role'
    AND p.oid = to_regprocedure('public.current_user_has_establishment_role(uuid,text[])')
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][FUNCTION_MISSING] Função public.current_user_has_establishment_role(uuid, text[]) ausente.';
  END IF;

  IF v_prosecdef IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][FUNCTION_NOT_SECURITY_DEFINER] Função public.current_user_has_establishment_role deve ser SECURITY DEFINER (prosecdef=true).';
  END IF;

  IF v_proconfig IS NOT NULL THEN
    FOREACH v_cfg IN ARRAY v_proconfig LOOP
      IF lower(replace(replace(v_cfg, '"', ''), ' ', '')) = 'search_path=public,pg_temp' THEN
        v_has_safe_search_path := TRUE;
      END IF;
    END LOOP;
  END IF;

  IF NOT v_has_safe_search_path THEN
    RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][FUNCTION_SEARCH_PATH_UNSAFE] Função public.current_user_has_establishment_role deve fixar SET search_path = public, pg_temp (proconfig=%).',
      COALESCE(array_to_string(v_proconfig, '; '), '<NULL>');
  END IF;

  -- Verificação nativa da ACL da função: quando proacl IS NULL, acldefault('f', proowner) concede EXECUTE a PUBLIC (grantee = 0::oid)
  IF EXISTS (
    SELECT 1
    FROM aclexplode(COALESCE(v_proacl, acldefault('f', v_proowner))) AS acl
    WHERE acl.grantee = 0::oid
      AND acl.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][EXCESSIVE_PRIVILEGE] PUBLIC não pode possuir EXECUTE em public.current_user_has_establishment_role (proacl=%).',
      COALESCE(array_to_string(v_proacl, ', '), '<NULL/DEFAULT>');
  END IF;

  -- Confirmar que a role authenticated (quando existente) possui EXECUTE obrigatório na função RLS
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') AND NOT EXISTS (
    SELECT 1
    FROM aclexplode(COALESCE(v_proacl, acldefault('f', v_proowner))) AS acl
    JOIN pg_roles r ON r.oid = acl.grantee
    WHERE r.rolname = 'authenticated'
      AND acl.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][MISSING_REQUIRED_PRIVILEGE] Role authenticated deve possuir EXECUTE em public.current_user_has_establishment_role.';
  END IF;

  RAISE NOTICE '[VERIFY_PG_OK] 6/8 View pública de vitrine e função RLS (SECURITY DEFINER + search_path=public, pg_temp + ACL nativa sem PUBLIC e com authenticated) validadas.';
END $$;

-- 7. Verificar privacidade HMAC em distributed_rate_limits (zero IP/telefone em texto claro)
DO $$
DECLARE
  v_invalid_buckets BIGINT;
BEGIN
  SELECT COUNT(*) INTO v_invalid_buckets
  FROM public.distributed_rate_limits
  WHERE bucket_key !~ '^rl_v1:(order_ip|order_scope|auth_fail|auth_subnet):[0-9a-f]{32}$';

  IF v_invalid_buckets > 0 THEN
    RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][RATE_LIMIT_KEY_UNHASHED] % chave(s) fora do formato HMAC rl_v1:<cat>:<32hex> em distributed_rate_limits.', v_invalid_buckets;
  END IF;
  RAISE NOTICE '[VERIFY_PG_OK] 7/8 Chaves de distributed_rate_limits em conformidade estrita com HMAC.';
END $$;

-- 8. Verificar integridade básica de pedidos e fencing tokens na fila de notificações
DO $$
DECLARE
  v_bad_orders BIGINT;
  v_bad_fencing BIGINT;
BEGIN
  SELECT COUNT(*) INTO v_bad_orders
  FROM public.orders
  WHERE establishment_id IS NULL;

  IF v_bad_orders > 0 THEN
    RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][ORDER_TENANT_NULL] % pedido(s) sem establishment_id.', v_bad_orders;
  END IF;

  SELECT COUNT(*) INTO v_bad_fencing
  FROM public.order_notification_events
  WHERE fencing_token < 0;

  IF v_bad_fencing > 0 THEN
    RAISE EXCEPTION '[VERIFY_PG_FAIL_CLOSED][FENCING_NEGATIVE] % evento(s) com fencing_token negativo.', v_bad_fencing;
  END IF;

  RAISE NOTICE '[VERIFY_PG_OK] 8/8 Integridade de pedidos e fencing tokens validada. TODAS AS VERIFICAÇÕES PASSARAM.';
END $$;
