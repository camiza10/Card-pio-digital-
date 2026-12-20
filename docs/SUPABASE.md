# Instalação assistida no Supabase

Procedimento para homologação futura, com autorização e um projeto novo exclusivo do Cardápio Digital. O teste realizado usou PostgreSQL local 17.11 com pré-requisitos de auth reproduzidos localmente. Continuam por validar os privilégios gerenciados, TLS, a rede do host e as políticas do projeto remoto.

## 1. Conferir o destino antes de qualquer escrita

- Use conta da pizzaria com MFA, em organização exclusiva, região próxima do servidor, acesso mínimo e restrição de rede ao host e operador. Confira organização, referência, servidor e banco com o responsável. Nunca reaproveite um projeto de outro produto. Registre a versão de PostgreSQL e a janela de manutenção.
- Prefira o host direto IPv6 na porta 5432 para instalação, backup e restauração. Em IPv4 teste o Supavisor em modo sessão, também em 5432, usuário com sufixo .REF. Não use porta 6543 para este roteiro. O modo transação não foi homologado para toda a aplicação.
- Em Connect, copie o host exato. A referência deve ter 20 caracteres alfanuméricos minúsculos. Use a URI PostgreSQL sem parâmetros, codificando os caracteres reservados da senha. Para o acesso direto use o usuário de manutenção do projeto. Não confunda senha do banco com chaves da API. Baixe a CA do painel e confirme a cadeia. Não desligue a validação TLS.
- Instale as dependências com `npm ci`. Execute na raiz em Bash sem histórico de segredos, sem `set -x` e com variáveis exportadas. O script operacional não carrega .env automaticamente.

```bash
set -euo pipefail
export NODE_ENV=staging DATABASE_DRIVER=postgres PG_SSL_REJECT_UNAUTHORIZED=true
read -rp 'Referência do projeto exclusivo: ' CARDAPIO_PROJECT_REF
export CARDAPIO_PROJECT_REF PROJECT_DB=postgres
export PROJECT_HOST="db.${CARDAPIO_PROJECT_REF}.supabase.co"
# Para sessão IPv4, ajuste PROJECT_HOST para o host exato fornecido no painel.
read -rp 'Caminho absoluto da CA: ' NODE_EXTRA_CA_CERTS
export NODE_EXTRA_CA_CERTS
read -rsp 'URI PostgreSQL do projeto: ' DATABASE_URL
echo
export DATABASE_URL
npm run verify:migrations
npm run db:inspect
```

Pare se houver divergência. Espere 17 arquivos, db postgres, auth e tls verdadeiros, objects zero e installed falso. O inspetor verifica relações em public fora de extensões. Verifique também no editor SQL as funções, tipos, papéis, extensões e grants. Sistemas internos do Supabase não caracterizam um projeto ocupado. Se houver objetos próprios ou dados anteriores, interrompa. Não apague nada para liberar a instalação.

```sql
select current_database(), current_user, version();
select rolname from pg_roles where rolname in ('anon','authenticated','service_role');
select to_regprocedure('auth.uid()'), to_regclass('auth.users');
select extname, extnamespace::regnamespace from pg_extension;
select routine_name from information_schema.routines where routine_schema='public';
select table_name from information_schema.tables where table_schema='public';
```

## 2. Aplicar uma vez na base vazia

Sem servidor ligado e com um único operador. A credencial de manutenção precisa criar as tabelas, funções, índices, políticas, permissões e extensões exigidas. Se a plataforma recusar algum privilégio, documente o erro e interrompa. Nunca crie papéis artificiais de Supabase remotamente.

```bash
export CARDAPIO_CONFIRM=CARDAPIO_DIGITAL
npm run db:install
npm run db:verify
```

A instalação aplica cada arquivo em ordem e não envolve toda a série em uma transação única. Se falhar no meio, preserve o log, isole o destino e prepare outro projeto vazio autorizado. Não repita SQL às cegas. O comando recusa reinstalação sobre dados. Em instalação existente use db:verify e controle alterações pelo histórico. O comando migrate:pg do laboratório não é o instalador remoto.

## Ordem imutável das migrations

```text
0001_argon4_pizzeria_schema.sql
0002_argon4_transactional_rpc_and_seed.sql
0003_argon4_category_reorganization.sql
0004_argon4_transactional_orders_hardening.sql
0005_argon4_concurrency_observability_hardening.sql
0006_argon4_security_rls_multitenant_hardening.sql
0007_argon4_postgres_adapter_and_rls_compat.sql
0008_argon4_single_pizzeria_catalog_persistence.sql
0009_argon4_postgres_external_ids_and_homologation.sql
0010_argon4_revoked_sessions_persistence.sql
0011_argon4_distributed_rate_limits.sql
0012_argon4_admin_auth_and_push_notifications.sql
0013_argon4_push_worker_atomic_claim.sql
0014_argon4_push_fencing_token_and_lease.sql
0015_argon4_reconcile_admin_users_and_rls_grants.sql
0016_argon4_storefront_public_columns.sql
0017_order_customer_snapshot.sql
```

## 3. Inicializar com a loja fechada

Injete os segredos fortes do servidor conforme PUBLICACAO.md. Não defina credenciais de bootstrap nem integrações. O modo production é exigido apenas no processo de seed para carregar padrões seguros. O destino continua sendo o novo banco de homologação. O comando recusa loja existente.

```bash
NODE_ENV=production npm run db:seed
export STAFF_ROLE=establishment_admin
read -rp 'Nome do administrador: ' STAFF_NAME
read -rp 'E-mail individual: ' STAFF_EMAIL
export STAFF_NAME STAFF_EMAIL
read -rsp 'Senha única de 16 a 128 caracteres: ' senha
echo
printf '%s' "$senha" | npm run staff:create
unset senha STAFF_NAME STAFF_EMAIL STAFF_ROLE CARDAPIO_CONFIRM
npm run db:verify
```

A senha entra pela entrada padrão, com salt e hash scrypt. A conta existente não é sobrescrita. Para a cozinha, repita somente o cadastro com autorização de escrita, outro e-mail e STAFF_ROLE=kitchen_operator. No final remova a autorização novamente. Não mantenha ADMIN_OWNER_* no processo permanente. Atualize os dados de demonstração e revise promoções, dados pessoais, áreas, taxas, horários e disponibilidade antes de abrir. Pix e WhatsApp começam desativados.

## 4. Permissões e conferência

O Node se conecta por pg. Desative a Data API se dispensável ou restrinja os schemas expostos. Preserve as políticas RLS e os grants das migrations. Não exponha conexão, service role ou dados administrativos no cliente. Separe o administrador humano do usuário PostgreSQL. Use uma identidade de execução restrita e revise acesso a tabelas, sequências, funções, transações e políticas no staging. Não prolongue o uso da conta de manutenção. Não conceda BYPASSRLS global como solução para falhas. Bloqueie o corte se a conta restrita não completar o expediente.

Espere storefront, snapshot e protected verdadeiros, stores 1 e broken 0 em db:verify. Esse controle não substitui o teste de permissões. Tente ler pedidos como anon e autenticado sem vínculo. Verifique que não obtêm dados. Confirme que cozinha não altera preços e que o histórico concilia com os pagamentos.

```sql
select status, count(*), sum(total_cents) from public.orders group by status;
select count(*), sum(amount_cents) from public.payments;
select count(*) from public.order_notification_events;
select pg_size_pretty(pg_database_size(current_database()));
select count(*) from pg_stat_activity where datname=current_database();
```

## 5. Backup adicional

Use pg_dump, pg_restore e psql da versão do servidor ou compatíveis, de preferência a mesma versão principal. Use host direto. Configure PGPASSFILE protegido em 0600 para cada destino, em formato libpq. Não digite senha na linha de comando. O usuário precisa ler integralmente os dados de public. Use volume cifrado fora do repositório.

```bash
export PGHOST="$PROJECT_HOST" PGDATABASE="$PROJECT_DB" PGPORT=5432
export PGUSER=postgres PGSSLMODE=verify-full PGSSLROOTCERT="$NODE_EXTRA_CA_CERTS"
export PGPASSFILE="$HOME/.pgpass" BACKUP_DIR=/srv/backup-cifrado/cardapio
bash scripts/backup28.sh
```

O script grava arquivo custom, índice e SHA-256. Agende com timer do sistema e ambiente protegido a cada hora em operação. Copie a saída cifrada para outro provedor, retenha 24 horárias e 7 diárias se a política de privacidade permitir. Alerte em falha e atraso acima de 75 minutos. Faça uma restauração mensal e antes de trocar o servidor. Objetivos propostos de perda máxima de uma hora e retorno em duas horas ainda precisam de medição em campo.

Esse dump cobre public, inclusive dados pessoais, fila e hashes administrativos. Proteja-o como o banco. Não inclui objetos de Storage, Auth, papéis globais, configuração de rede, chaves ou código. Mantenha os backups gerenciados do projeto, inventário separado dos arquivos e cofre das chaves. Não use o script antigo de ensaio destrutivo sobre dados reais.

## 6. Recuperação e reversão

Crie somente após autorização outro projeto isolado com auth, papéis, extensões necessárias e public sem relações. Não rode migrations ou seed nesse destino. Mantenha o Node, o worker e a saída para provedores bloqueados. Prefira hosts diretos distintos. PROJECT_HOST e PROJECT_DB ainda devem identificar a origem. Configure pgpass e CA também para o destino. Verifique a assinatura ou hash guardado fora do volume.

```bash
read -rp 'Host direto da cópia: ' RESTORE_HOST
read -rp 'Arquivo .dump absoluto: ' arquivo
read -rp 'CA da cópia: ' PGSSLROOTCERT
export RESTORE_HOST RESTORE_DB=postgres RESTORE_CONFIRM=CARDAPIO_COPIA PGSSLROOTCERT
export PGHOST="$RESTORE_HOST" PGDATABASE="$RESTORE_DB"
bash scripts/restore28.sh "$arquivo"
unset RESTORE_CONFIRM
```

A restauração verifica SHA-256, host e banco diferentes da origem em conjunto, destino vazio e transação única. Exclui do índice apenas a criação do schema public preexistente. Não remove tabelas. Repita a etapa 1 em sessão nova com os dados do destino, espere installed verdadeiro e rode apenas `npm run db:verify`. Compare políticas, permissões, quantidade por estado, totais, última venda, eventos, pagamentos e pedidos em trânsito com o fechamento da origem. Se houver divergência, mantenha a loja fechada.

Para reverter o aplicativo, pare a entrada, aguarde transações e leases, faça backup e volte à versão anterior compatível. M27 e M28 usam o mesmo esquema. Para reverter dados, restaure em outra instância, reconcilie as vendas posteriores ao backup e os eventos já enviados com os comprovantes. Evite reenvio automático e invalide acessos que não devam voltar. Só então troque o destino em uma única instância e reconfira a saúde, o login, o pedido e a fila. Preserve a origem isolada até a aprovação.
