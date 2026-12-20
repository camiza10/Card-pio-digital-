# RUNBOOK OPERACIONAL DE STAGING — ARGON 4 (FORNO NOBRE PIZZARIA)

- **Projeto:** Forno Nobre Pizzaria Napoletana & Grill (`est-forno-nobre-01`)
- **Finalidade:** Guia operacional completo para provisionamento, homologação, login administrativo, notificações em tempo real (SSE + Web Push VAPID), monitoramento, backup e recuperação de falhas em **Staging** (estritamente separado de Produção).

## 1. Separação Rigorosa entre Staging e Produção
- **Nunca** reutilize `DATABASE_URL`, `ADMIN_API_TOKEN`, `SESSION_SECRET`, `VAPID_PRIVATE_KEY`, `WHATSAPP_ACCESS_TOKEN` ou `META_CAPI_ACCESS_TOKEN` de produção em staging.
- Utilize um projeto Supabase/PostgreSQL exclusivo para staging e um domínio dedicado com HTTPS (ex.: `staging.fornonobre.com.br`).
- O comando oficial único `npm run homolog:pg` (`scripts/run-postgres-homologation.mjs`) bloqueia execução quando `NODE_ENV=production` e exige confirmação explícita via `ARGON4_ALLOW_STAGING_HOMOLOGATION=true`, além de `DATABASE_DRIVER=postgres`, `DATABASE_URL`, `ADMIN_API_TOKEN` (>= 32 chars) e `SESSION_SECRET` (>= 32 chars).

## 2. Variáveis de Ambiente Obrigatórias em Staging
```bash
NODE_ENV=staging
PORT=3000
DATABASE_DRIVER=postgres
DATABASE_URL="postgresql://<user>:<pass>@<staging-host>:5432/postgres?sslmode=require"

# Segredos (>= 32 caracteres aleatórios — gerar com `openssl rand -hex 32`)
ADMIN_API_TOKEN="<>=32-chars-staging>"
SESSION_SECRET="<>=32-chars-staging>"
ADMIN_SESSION_TTL_SECONDS=28800
WHATSAPP_APP_SECRET="<meta-staging-app-secret>"

# Credencial inicial do proprietário (armazenada com hash scrypt + salt em admin_users)
ADMIN_OWNER_EMAIL="proprietario@fornonobre.com.br"
ADMIN_OWNER_NAME="Proprietário Forno Nobre"
ADMIN_OWNER_ROLE="establishment_admin"
ADMIN_OWNER_PASSWORD="<senha-forte-min-10-chars>"

# Web Push VAPID (gerar com node -e "import('./server/src/webPushVapid.mjs').then(m => console.log(m.generateVapidKeys()))")
VAPID_PUBLIC_KEY="<vapid-public-key-base64url>"
VAPID_PRIVATE_KEY="<vapid-private-key-base64url>"
VAPID_SUBJECT="mailto:contato@fornonobre.com.br"

# Proxy Reverso / Rede (ajustar para o CIDR real do provedor/load balancer)
TRUST_PROXY=true
TRUSTED_PROXY_HOPS=1
TRUSTED_PROXY_CIDRS="127.0.0.1/32,10.0.0.0/8,::1/128,2001:db8:abcd::/48"
DISTRIBUTED_RATE_LIMIT=true

# WhatsApp Cloud API (somente conta/número de homologação autorizado)
WHATSAPP_ACCESS_TOKEN="<meta-staging-wa-token>"
WHATSAPP_PHONE_NUMBER_ID="<meta-staging-phone-id>"
WHATSAPP_TIMEOUT_MS=8000

# Meta Conversions API (sempre com test_event_code em staging)
META_CAPI_ACCESS_TOKEN="<meta-staging-capi-token>"
META_PIXEL_ID="<meta-staging-pixel-id>"
META_CAPI_TEST_EVENT_CODE="<TESTxxxxx>"
META_CAPI_TIMEOUT_MS=8000
```

## 3. Instalação Limpa e Geração de `package-lock.json` (`AUD-09`)
Em ambiente online (Codespaces ou servidor de staging):
```bash
npm install --package-lock-only
git add package-lock.json
npm ci
npm audit --omit=dev
npm run verify:migrations
npm test
```

## 4. Provisionamento PostgreSQL / Supabase e Fluxo Oficial de Homologação (`0001`–`0014`)
1. Crie um banco limpo no projeto Supabase de staging.
2. Valide a ordem local das 14 migrations (`0001` até `0014`):
   ```bash
   npm run verify:migrations
   ```
3. Execute o **fluxo oficial único de homologação PostgreSQL** (aplica e valida as 14 migrations `0001`–`0014`, seed idempotente/concorrente, restart, rollback, ondas de concorrência, revogação cross-instance e rate limit distribuído):
   ```bash
   NODE_ENV=staging \
   ARGON4_ALLOW_STAGING_HOMOLOGATION=true \
   DATABASE_DRIVER=postgres \
   npm run homolog:pg
   ```
4. Valide tabelas, índices, RLS e privilégios de `anon`/`authenticated`/`PUBLIC`:
   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify_staging_pg.sql
   ```
5. Execute a bateria de testes RLS por papel (`anon`, `authenticated`, admin):
   ```bash
   DATABASE_DRIVER=postgres npm run test:pg:rls
   ```

## 5. Domínio, HTTPS, Proxy Reverso e Web Push
- Termine TLS 1.2+/1.3 no proxy reverso (Nginx, Caddy, Cloudflare ou Load Balancer gerenciado) com HSTS habilitado. **HTTPS é obrigatório** para Service Worker (`/sw.js`), Web Push no celular e cookie `Secure`.
- Encaminhe `X-Forwarded-For` e `X-Forwarded-Proto: https` apenas a partir dos CIDRs configurados em `TRUSTED_PROXY_CIDRS`.
- Desabilite buffering no proxy reverso para a rota SSE `/api/admin/orders/stream` (`proxy_buffering off;` no Nginx).
- Nunca exponha a porta Node.js (`3000`) diretamente à internet pública.

## 6. Inicialização, Reinicialização e Saúde
- **Inicialização:** `npm start` (via `systemd`, Docker ou gerenciador de processos com restart automático).
- **Healthcheck:** `GET /api/health` (retorna `200 OK` com status do banco e driver ativo).
- **Observabilidade e alertas de fila (admin):** `GET /api/admin/observability` (exige Bearer token/sessão `platform_owner`; retorna contadores de pedidos, filas WhatsApp/CAPI e alertas sem expor tokens ou PII).
- **Eventos de notificação de pedidos:** `GET /api/admin/notifications/events` (retorna histórico persistido de SSE e Web Push por estabelecimento).

## 7. Backups e Recuperação de Falhas
- **Backups:** Habilitar PITR (Point-in-Time Recovery) e snapshots diários no Supabase/PostgreSQL antes do Go-Live, testando restauração em banco temporário.
- **Recuperação de fila WhatsApp:** consultar `GET /api/admin/observability` e usar `reconcileWhatsAppMessage` com trilha fail-closed.
- **Recuperação de fila Meta CAPI:** usar `recoverPendingCapiEvents()` com claim atômico obrigatório (`claimCapiEventForRecovery`).
- **Recuperação de notificações Web Push:** eventos pendentes ficam gravados em `order_notification_events` e sobrevivem a reinicializações; assinaturas expiradas (`404`/`410`) são desativadas automaticamente.

## 8. Interpretação de Falhas do Verificador SQL Fail-Closed (`scripts/verify_staging_pg.sql`)
- Execute sempre com `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify_staging_pg.sql`.
- O script utiliza blocos `DO $$ ... RAISE EXCEPTION ... $$` e encerra com código de saída diferente de zero diante de qualquer violação:
  - `[TABLE_MISSING]` / `[RLS_DISABLED]`: alguma das 27 tabelas críticas (`0001`–`0014`) está ausente ou sem RLS.
  - `[COLUMN_MISSING]` / `[COLUMN_TYPE_MISMATCH]`: coluna obrigatória ausente ou tipo divergente (incluindo `claim_token`/`fencing_token` da Migration 0014).
  - `[INDEX_MISSING]` / `[INDEX_NOT_UNIQUE]` / `[OUTBOX_DEDUP_INDEX_MISSING]`: índice de idempotência, outbox ou lease/fencing ausente.
  - `[POLICY_MISSING]`: policy RLS multi-tenant da Migration 0006 ausente.
  - `[EXCESSIVE_PRIVILEGE]`: `anon`, `authenticated` ou `PUBLIC` possui grant indevido em tabela sensível.
  - `[RATE_LIMIT_KEY_UNHASHED]`: chave fora do formato HMAC `rl_v1:<cat>:<32hex>`.
- **Verificações que dependem de PostgreSQL/Supabase real:** `npm run homolog:pg`, `scripts/verify_staging_pg.sql` e `npm run test:pg:rls` só têm valor probatório pleno quando executados contra uma instância PostgreSQL/Supabase real (nunca em SQLite local).
