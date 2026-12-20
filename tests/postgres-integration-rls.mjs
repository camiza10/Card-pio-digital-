/**
 * ARGON 4 — NEON MISSÃO 25.1 (AUD-25-02): SUÍTE REAL DE VALIDAÇÃO RLS E ISOLAMENTO MULTI-TENANT (POSTGRESQL / SUPABASE)
 *
 * Cria fixtures reais e isoladas alinhadas estritamente ao schema final das migrations 0001–0015:
 *  - Estabelecimento A e Estabelecimento B (todas as colunas NOT NULL obrigatórias, sem colunas inexistentes)
 *  - store_settings (com pix_key, pix_key_type, pix_holder_name NOT NULL)
 *  - admin_users (UUID, auth_user_id, full_name, display_name, password_hash, password_salt, roles owner/manager/kitchen)
 *  - customers, orders e payments
 *
 * Comprova existência prévia das fixtures (garantindo que rowCount=0 prova negação sobre registros reais)
 * e testa acesso PERMITIDO e NEGADO para todos os papéis:
 *  - Owner A, Manager A, Kitchen A, Usuário sem vínculo, Anon e Service Role.
 * Garante limpeza completa dos dados de fixture em `finally`; se a limpeza falhar ou
 * restar qualquer registro residual, a suíte falha explicitamente (fail-closed).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { PostgresOrderStore } from '../server/src/db/postgresOrderStore.mjs';
import { loadDotEnvIfPresent } from '../server/src/envLoader.mjs';

loadDotEnvIfPresent();

export async function runPostgresRlsIntegrationSuite(client) {
  const tag = `rls25_${crypto.randomBytes(4).toString('hex')}`;
  const estA = crypto.randomUUID();
  const estB = crypto.randomUUID();
  const ownerRowId = crypto.randomUUID();
  const managerRowId = crypto.randomUUID();
  const kitchenRowId = crypto.randomUUID();
  const ownerAId = crypto.randomUUID();
  const managerAId = crypto.randomUUID();
  const kitchenAId = crypto.randomUUID();
  const unlinkedUserId = crypto.randomUUID();
  const custA = crypto.randomUUID();
  const custB = crypto.randomUUID();
  const ordA = crypto.randomUUID();
  const ordB = crypto.randomUUID();
  const payA = crypto.randomUUID();
  const payB = crypto.randomUUID();
  const fixtureHash = crypto.createHash('sha256').update(`fixture-pwd-${tag}`).digest('hex');
  const fixtureSalt = crypto.randomBytes(16).toString('hex');

  let cleanupError = null;

  async function withRoleAndClaims(role, claims, fn) {
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL ROLE ${role}`);
      if (claims) {
        await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
      }
      const res = await fn();
      await client.query('ROLLBACK');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  }

  try {
    // 0. Preparar fixtures reais no banco antes dos testes (alinhadas estritamente ao schema 0001–0015)
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO public.establishments (
         id, slug, name, phone, whatsapp, address_street, address_number, address_neighborhood, address_zip
       ) VALUES
         ($1, $2, 'Pizzaria Fixture A', '1238321001', '5512990001001', 'Rua Fixture A', '100', 'Centro', '11680-000'),
         ($3, $4, 'Pizzaria Fixture B', '1238321002', '5512990001002', 'Rua Fixture B', '200', 'Itaguá', '11680-001')`,
      [estA, `${tag}-est-a`, estB, `${tag}-est-b`]
    );
    await client.query(
      `INSERT INTO public.store_settings (
         establishment_id, pix_enabled, pix_key, pix_key_type, pix_holder_name, cash_enabled, card_on_delivery_enabled
       ) VALUES
         ($1, true, 'pix-secreta-est-a@forno.test', 'email', 'Forno Fixture A LTDA', true, true),
         ($2, true, 'pix-secreta-est-b@forno.test', 'email', 'Forno Fixture B LTDA', true, true)`,
      [estA, estB]
    );
    await client.query(
      `INSERT INTO public.admin_users (
         id, auth_user_id, establishment_id, full_name, display_name, email, password_hash, password_salt, role, is_active
       ) VALUES
         ($1, $4, $7, 'Owner A', 'Owner A', $8, $11, $12, 'owner', true),
         ($2, $5, $7, 'Manager A', 'Manager A', $9, $11, $12, 'manager', true),
         ($3, $6, $7, 'Kitchen A', 'Kitchen A', $10, $11, $12, 'kitchen', true)`,
      [
        ownerRowId, managerRowId, kitchenRowId,
        ownerAId, managerAId, kitchenAId,
        estA,
        `owner-${tag}@test.local`, `manager-${tag}@test.local`, `kitchen-${tag}@test.local`,
        fixtureHash, fixtureSalt
      ]
    );
    await client.query(
      `INSERT INTO public.customers (id, establishment_id, full_name, phone)
       VALUES ($1, $3, 'Cliente Fixture A', '12990001111'),
              ($2, $4, 'Cliente Fixture B', '12990002222')`,
      [custA, custB, estA, estB]
    );
    await client.query(
      `INSERT INTO public.orders (
         id, establishment_id, customer_id, public_code, idempotency_key,
         fulfillment_type, payment_method, status, subtotal_cents, total_cents
       ) VALUES
         ($1, $3, $5, $7, $9, 'pickup', 'pix', 'received', 6890, 6890),
         ($2, $4, $6, $8, $10, 'pickup', 'pix', 'received', 7290, 7290)`,
      [ordA, ordB, estA, estB, custA, custB, `RLA-${tag.slice(-4)}`, `RLB-${tag.slice(-4)}`, `idem-a-${tag}`, `idem-b-${tag}`]
    );
    await client.query(
      `INSERT INTO public.payments (id, order_id, payment_method, status, amount_cents)
       VALUES ($1, $3, 'pix', 'pending', 6890),
              ($2, $4, 'pix', 'pending', 7290)`,
      [payA, payB, ordA, ordB]
    );
    await client.query('COMMIT');

    // Confirmar existência efetiva das fixtures antes dos testes (rowCount=0 só vale sobre registros existentes)
    const fixtureCheck = await client.query(
      `SELECT
         (SELECT COUNT(*)::int FROM public.orders WHERE id IN ($1, $2)) AS orders_cnt,
         (SELECT COUNT(*)::int FROM public.payments WHERE id IN ($3, $4)) AS payments_cnt,
         (SELECT COUNT(*)::int FROM public.admin_users WHERE id IN ($5, $6, $7)) AS admins_cnt`,
      [ordA, ordB, payA, payB, ownerRowId, managerRowId, kitchenRowId]
    );
    assert.equal(Number(fixtureCheck.rows?.[0]?.orders_cnt || 0), 2, 'As 2 fixtures de pedidos A/B precisam existir antes dos testes RLS');
    assert.equal(Number(fixtureCheck.rows?.[0]?.payments_cnt || 0), 2, 'As 2 fixtures de pagamentos A/B precisam existir antes dos testes RLS');
    assert.equal(Number(fixtureCheck.rows?.[0]?.admins_cnt || 0), 3, 'As 3 fixtures de admin_users precisam existir antes dos testes RLS');

    // 1. OWNER A: lê próprios pedidos/configurações, bloqueado nos dados de B, gerencia admin_users de A
    await withRoleAndClaims('authenticated', { sub: ownerAId, role: 'authenticated' }, async () => {
      const ownOrders = await client.query(`SELECT id FROM public.orders WHERE id IN ($1, $2)`, [ordA, ordB]);
      assert.equal(ownOrders.rows.length, 1, 'Owner A deve ler exatamente 1 pedido (apenas de A)');
      assert.equal(ownOrders.rows[0].id, ordA);

      const crossOrders = await client.query(`SELECT id FROM public.orders WHERE establishment_id = $1`, [estB]);
      assert.equal(crossOrders.rows.length, 0, 'Owner A não pode consultar pedidos de B');

      const ownSettings = await client.query(`SELECT establishment_id FROM public.store_settings WHERE establishment_id = $1`, [estA]);
      assert.equal(ownSettings.rows.length, 1, 'Owner A deve acessar configurações de A');

      const crossSettings = await client.query(`SELECT establishment_id FROM public.store_settings WHERE establishment_id = $1`, [estB]);
      assert.equal(crossSettings.rows.length, 0, 'Owner A não pode acessar configurações de B');

      const ownerAdminUpd = await client.query(`UPDATE public.admin_users SET display_name = 'Owner A Verified', full_name = 'Owner A Verified' WHERE auth_user_id = $1`, [ownerAId]);
      assert.equal(ownerAdminUpd.rowCount, 1, 'Owner A deve poder gerenciar admin_users do próprio estabelecimento');
    });

    // 2. MANAGER A: acessa dados permitidos de A, bloqueado em B, bloqueado em operações exclusivas de owner (admin_users write)
    await withRoleAndClaims('authenticated', { sub: managerAId, role: 'authenticated' }, async () => {
      const ownOrders = await client.query(`SELECT id FROM public.orders WHERE id IN ($1, $2)`, [ordA, ordB]);
      assert.equal(ownOrders.rows.length, 1, 'Manager A deve consultar pedidos de A');
      assert.equal(ownOrders.rows[0].id, ordA);

      const crossOrders = await client.query(`SELECT id FROM public.orders WHERE establishment_id = $1`, [estB]);
      assert.equal(crossOrders.rows.length, 0, 'Manager A não pode acessar dados de B');

      const crossSettings = await client.query(`SELECT establishment_id FROM public.store_settings WHERE establishment_id = $1`, [estB]);
      assert.equal(crossSettings.rows.length, 0, 'Manager A não pode acessar configurações de B');

      const ownerOnlyOp = await client.query(`UPDATE public.admin_users SET display_name = 'Escalated' WHERE auth_user_id = $1`, [kitchenAId]);
      assert.equal(ownerOnlyOp.rowCount, 0, 'Manager A não pode executar operação reservada ao owner em admin_users');
    });

    // 3. KITCHEN A: consulta pedidos de A, bloqueado em B, bloqueado em payments
    await withRoleAndClaims('authenticated', { sub: kitchenAId, role: 'authenticated' }, async () => {
      const ownOrders = await client.query(`SELECT id FROM public.orders WHERE id IN ($1, $2)`, [ordA, ordB]);
      assert.equal(ownOrders.rows.length, 1, 'Kitchen A deve consultar pedidos autorizados de A');
      assert.equal(ownOrders.rows[0].id, ordA);

      const crossOrders = await client.query(`SELECT id FROM public.orders WHERE establishment_id = $1`, [estB]);
      assert.equal(crossOrders.rows.length, 0, 'Kitchen A não pode consultar pedidos de B');

      const payRead = await client.query(`SELECT id FROM public.payments WHERE id = $1`, [payA]);
      assert.equal(payRead.rows.length, 0, 'Kitchen A não pode ler pagamentos');

      const payUpd = await client.query(`UPDATE public.payments SET status = 'confirmed' WHERE id = $1`, [payA]);
      assert.equal(payUpd.rowCount, 0, 'Kitchen A não pode confirmar ou modificar pagamentos');
    });

    // 4. USUÁRIO SEM VÍNCULO: bloqueado em pedidos A/B, configurações e dados administrativos
    await withRoleAndClaims('authenticated', { sub: unlinkedUserId, role: 'authenticated' }, async () => {
      const anyOrders = await client.query(`SELECT id FROM public.orders WHERE id IN ($1, $2)`, [ordA, ordB]);
      assert.equal(anyOrders.rows.length, 0, 'Usuário sem vínculo não pode consultar pedidos de A ou B');

      const settingsUpd = await client.query(`UPDATE public.store_settings SET pix_key = 'hacked' WHERE establishment_id IN ($1, $2)`, [estA, estB]);
      assert.equal(settingsUpd.rowCount, 0, 'Usuário sem vínculo não pode alterar configurações');

      const adminRead = await client.query(`SELECT auth_user_id FROM public.admin_users WHERE establishment_id IN ($1, $2)`, [estA, estB]);
      assert.equal(adminRead.rows.length, 0, 'Usuário sem vínculo não pode consultar dados administrativos');
    });

    // A view SECURITY INVOKER mantém a proteção de store_settings. A vitrine usa GET /api/catalog.
    for (const table of ['orders','customers','admin_users','store_settings','payments']) {
      await withRoleAndClaims('anon', null, async () => {
        await assert.rejects(() => client.query('SELECT * FROM public.' + table), /permission denied/i);
      });
    }
    await withRoleAndClaims('anon', null, async () => {
      await assert.rejects(() => client.query('UPDATE public.products SET base_price_cents = 100 WHERE false'), /permission denied|row-level security/i);
    });
    // Somente campos da projeção pública, sem habilitar leitura de dados privados.
    const readProjection = () => client.query('SELECT * FROM public.v_public_storefront_settings WHERE establishment_id IN ($1, $2)', [estA, estB]);
    const viewRes = await withRoleAndClaims('anon', null, readProjection);
    await withRoleAndClaims('anon', null, async () => {
      await assert.rejects(() => client.query('SELECT pix_key FROM public.store_settings'), /permission denied/i);
    });
    assert.equal(viewRes.rows.length, 2);
    for (const forbidden of ['pix_key','whatsapp_access_token','meta_capi_access_token','service_role_key']) {
      assert.equal(Object.hasOwn(viewRes.rows[0],forbidden),false);
    }

    // 6. SERVICE ROLE: acesso privilegiado explícito (vê ambos A e B, distinto de authenticated)
    await withRoleAndClaims('service_role', { role: 'service_role' }, async () => {
      const srOrders = await client.query(`SELECT id FROM public.orders WHERE id IN ($1, $2)`, [ordA, ordB]);
      assert.equal(srOrders.rows.length, 2, 'service_role deve ter acesso privilegiado a ambos os estabelecimentos');
    });
  } finally {
    // Limpeza segura obrigatória em ordem de FK + verificação de zero registros residuais
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM public.payments WHERE id IN ($1, $2)`, [payA, payB]);
      await client.query(`DELETE FROM public.orders WHERE id IN ($1, $2)`, [ordA, ordB]);
      await client.query(`DELETE FROM public.customers WHERE id IN ($1, $2)`, [custA, custB]);
      await client.query(`DELETE FROM public.admin_users WHERE id IN ($1, $2, $3)`, [ownerRowId, managerRowId, kitchenRowId]);
      await client.query(`DELETE FROM public.store_settings WHERE establishment_id IN ($1, $2)`, [estA, estB]);
      await client.query(`DELETE FROM public.establishments WHERE id IN ($1, $2)`, [estA, estB]);

      const residual = await client.query(
        `SELECT
           (SELECT COUNT(*)::int FROM public.orders WHERE id IN ($1, $2)) +
           (SELECT COUNT(*)::int FROM public.admin_users WHERE id IN ($3, $4, $5)) +
           (SELECT COUNT(*)::int FROM public.establishments WHERE id IN ($6, $7)) AS cnt`,
        [ordA, ordB, ownerRowId, managerRowId, kitchenRowId, estA, estB]
      );
      await client.query('COMMIT');
      if (Number(residual.rows?.[0]?.cnt || 0) !== 0) {
        cleanupError = new Error(`RLS_FIXTURE_CLEANUP_INCOMPLETE: Restaram ${residual.rows[0].cnt} registro(s) residuais.`);
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      cleanupError = new Error(`RLS_FIXTURE_CLEANUP_FAILED: ${err?.message || err}`);
    }
  }

  if (cleanupError) {
    throw cleanupError;
  }
  return { ok: true, fixtures_cleaned: true };
}

const HAS_PG_URL = Boolean(process.env.DATABASE_URL);

if (process.argv[1] && process.argv[1].endsWith('postgres-integration-rls.mjs')) {
  test(
    'PostgreSQL Dynamic RLS (Missão 25.1): Fixtures reais 0001–0015 A/B + Owner/Manager/Kitchen/Sem-Vínculo/Anon/Service-Role + Limpeza Fail-Closed',
    { skip: !HAS_PG_URL ? 'DATABASE_URL não configurada neste ambiente offline; execute em staging com DATABASE_URL=... npm run test:pg:rls' : false },
    async () => {
      const store = new PostgresOrderStore({ connectionString: process.env.DATABASE_URL });
      const pool = await store._ensurePool();
      const client = await pool.connect();
      try {
        const res = await runPostgresRlsIntegrationSuite(client);
        assert.equal(res.ok, true);
        assert.equal(res.fixtures_cleaned, true);
      } finally {
        client.release();
        await store.close();
      }
    }
  );
}
