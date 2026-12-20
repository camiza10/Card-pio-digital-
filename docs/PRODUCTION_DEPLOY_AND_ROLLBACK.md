# GUIA DE IMPLANTAÇÃO, BACKUP E ROLLBACK DE PRODUÇÃO — FORNO NOBRE (ARGON 4 / NEON)

- **Projeto:** Cardápio Digital e Painel Administrativo — Forno Nobre Pizzaria Napoletana & Grill (`est-forno-nobre-01`)
- **Arquitetura alvo:** Servidor Node.js 20+ persistente (Docker ou Render) + PostgreSQL/Supabase com RLS + Proxy Reverso HTTPS/TLS + Service Worker Web Push (VAPID).

---

## 1. Pré-Requisitos Obrigatórios Antes do Go-Live (Bloqueadores Externos)
1. **Dependências determinísticas (`package-lock.json`):**
   ```bash
   npm install --package-lock-only
   git add package-lock.json
   npm ci --omit=dev
   npm audit --omit=dev
   ```
2. **Provisionamento PostgreSQL / Supabase (Staging e Produção separados):**
   - Criar projetos independentes para Staging e Produção.
   - Aplicar as **14 migrations** em ordem estrita (`0001` até `0014`) em staging primeiro:
     ```bash
     npm run verify:migrations
     NODE_ENV=staging ARGON4_ALLOW_STAGING_HOMOLOGATION=true DATABASE_DRIVER=postgres npm run homolog:pg
     psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/verify_staging_pg.sql
     DATABASE_DRIVER=postgres npm run test:pg:rls
     ```
3. **Credenciais e Segredos (gerar valores exclusivos por ambiente):**
   - `ADMIN_API_TOKEN` (>= 32 chars, `openssl rand -hex 32`)
   - `SESSION_SECRET` (>= 32 chars, `openssl rand -hex 32`)
   - `ADMIN_OWNER_EMAIL` + `ADMIN_OWNER_PASSWORD_HASH` + `ADMIN_OWNER_PASSWORD_SALT` (gerar hash `scrypt` via `server/src/adminPasswordAuth.mjs`)
   - `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (gerar via `node -e "import('./server/src/webPushVapid.mjs').then(m => console.log(m.generateVapidKeys()))"`)
   - `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`
   - `META_CAPI_ACCESS_TOKEN`, `META_PIXEL_ID`

---

## 2. Configuração de Proxy Reverso e HTTPS
- **TLS 1.2+/1.3 obrigatório** (necessário para Cookie `Secure`, Service Worker `/sw.js` e Web Push no celular).
- Configurar `TRUST_PROXY=true`, `TRUSTED_PROXY_HOPS=1` e `TRUSTED_PROXY_CIDRS` com o(s) CIDR(s) IPv4 e/ou IPv6 reais do proxy/load balancer (ex.: `10.0.0.0/8,2001:db8:abcd::/48`). Cabeçalhos `X-Forwarded-For` e `X-Forwarded-Proto` enviados fora desses CIDRs são ignorados.
- **Fail-Closed em produção (`NODE_ENV=production`):** o servidor recusa iniciar se `ADMIN_API_TOKEN` (< 32 chars), `SESSION_SECRET` (< 32 chars), `TRUSTED_PROXY_CIDRS` (quando `TRUST_PROXY=true`), `DATABASE_URL` (quando `DATABASE_DRIVER=postgres`), `CORS_ALLOWED_ORIGINS=*` ou qualquer segredo de integração (`VAPID_*`, `WHATSAPP_*`, `META_CAPI_ACCESS_TOKEN`) contiver valor ausente/placeholder.
- **SSE (`/api/admin/orders/stream`):** desabilitar buffering no proxy reverso (`proxy_buffering off;` e `proxy_read_timeout 3600s;` no Nginx) para que eventos de novos pedidos cheguem sem atraso.

---

## 3. Procedimento de Implantação (Deploy)
1. Garantir backup recente antes de aplicar qualquer migration em produção (ver Seção 4).
2. Aplicar migrations pendentes em ordem (`0001`–`0014`) com `ON_ERROR_STOP=1`:
   ```bash
   for f in supabase/migrations/00*.sql; do
     psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$f"
   done
   ```
3. Subir nova versão da imagem Docker (`Dockerfile` com `USER node` e `CMD ["node", "server/src/start.mjs"]`) ou serviço Render (`render.yaml`).
4. Verificar saúde pós-deploy:
   - `GET https://<dominio>/api/health` -> `200 OK` (`driver: "postgres"`).
   - Login real no Painel da Pizzaria (`POST /api/admin/auth/login`), SSE conectado (`🟢 Tempo real (SSE)`), teste de inscrição Web Push em Android/iOS HTTPS.

---

## 4. Política de Backup, Retenção e Restauração Verificada
- **Frequência:**
  - **PITR (Point-in-Time Recovery) contínuo** habilitado no Supabase/PostgreSQL (RPO alvo <= 5 minutos).
  - **Backup lógico diário (`pg_dump --format=custom`)** às 03:00 BRT via `scripts/backup-and-restore.mjs --driver postgres --backup-dir <cofre-criptografado>`.
- **Retenção e Localização:**
  - 7 backups diários + 4 snapshots semanais + 3 mensais em bucket criptografado (AES-256 / SSE-S3) separado da conta/projeto do banco principal, com acesso restrito por IAM.
- **Teste periódico de restauração (obrigatório mensalmente e antes de grandes deploys):**
  - Restaurar o backup mais recente em um banco isolado (`RESTORE_TARGET_DATABASE_URL`) com `--verify-restore`, conferindo contagem de pedidos, integridade referencial e `scripts/verify_staging_pg.sql`.

---

## 5. Procedimento de Rollback

### 5.1 Rollback de Aplicação (Zero Perda de Dados)
1. Reverter para a tag/imagem Docker anterior (ou deploy anterior no Render).
2. As migrations `0001`–`0014` são estritamente aditivas (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`, sem `DROP TABLE`), permitindo rollback da aplicação para a release imediatamente anterior sem corromper dados já persistidos.
3. Validar `GET /api/health`, login no painel e consulta de pedidos recentes.

### 5.2 Rollback de Banco de Dados (Incidente Crítico de Dados)
1. Colocar o servidor em modo de manutenção (interromper escrita) para evitar divergência.
2. Restaurar via **PITR do Supabase** para o timestamp imediatamente anterior ao incidente OU via `pg_restore --clean --if-exists --no-owner --no-acl` a partir do último dump validado em banco novo e apontar `DATABASE_URL` após checagem de integridade.
3. Religar a aplicação e validar pedidos, saldos e fila `order_notification_events`.
