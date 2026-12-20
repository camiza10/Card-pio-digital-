# Cardápio Digital • conexão do Node ao Supabase

A instalação já tem 17 migrations e 27 tabelas. Não rode `db:install`, `migrate:pg`, `db push`, scripts de carga ou testes de queda contra esse projeto. O login do conector da plataforma só vale para operações assistidas. O servidor abre as suas próprias conexões PostgreSQL.

## Configuração persistente

Use um servidor com Node 24 em execução contínua, endereço HTTPS privado e segredos disponíveis a cada reinício. Uma instância do aplicativo serve a interface, API e SSE na mesma origem e processa a outbox. O GitHub Actions usa um banco descartável independente. Deixe as credenciais reais fora do repositório, das builds, dos logs, da CI e do navegador.

| Nome | Quando | Onde obter e como configurar no processo Node |
| --- | --- | --- |
| `NODE_ENV` | Obrigatória | `production` ativa as proteções do backend, inclusive na homologação privada. |
| `DATABASE_DRIVER` | Obrigatória | `postgres`. |
| `CARDAPIO_PROJECT_REF` | Obrigatória no Supabase | ID do projeto exclusivo, copiado de Project Settings → General. Confira a identidade separadamente da URI. |
| `DATABASE_URL` | Segredo obrigatório | Supabase → projeto → Connect → Session pooler → URI, porta 5432. Use um login de banco exclusivo para o backend, com permissões revisadas. |
| `ADMIN_API_TOKEN` e `SESSION_SECRET` | Dois segredos obrigatórios | Gerar separadamente no cofre com 32 bytes aleatórios cada, codificados em hexadecimal. Mantenha estáveis entre reinícios. |
| `WHATSAPP_CLOUD_ENABLED` | Política desta homologação | `false`. Manter tokens de WhatsApp e marketing ausentes. |
| `PG_SSL_REJECT_UNAUTHORIZED` | Validação obrigatória | `true` por padrão. Se a CA for necessária, baixe a cadeia no painel de SSL do Supabase e defina `NODE_EXTRA_CA_CERTS` com o caminho antes de iniciar o Node. |
| `PG_POOL_MAX` | Opcional | 5 por processo com referência configurada. Reserve conexões para administração. |
| `PORT` e `ARGON4_BIND_HOST` | Conforme rede | Porta do provedor ou 3000. Com proxy local, escute em `127.0.0.1`. |
| `TRUST_PROXY` e `TRUSTED_PROXY_CIDRS` | Conforme proxy | Confie apenas no proxy imediato documentado. Com `true`, fornecer CIDRs exatos. Configure `CORS_ALLOWED_ORIGINS` apenas para origens explícitas necessárias. |
| `PROJECT_HOST` e `PROJECT_DB` | Obrigatórias em db:inspect, db:verify e manutenção | Host idêntico ao Connect e banco `postgres`. O servidor confere estes campos se presentes. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` e `VAPID_SUBJECT` | Só com Web Push | Criar par próprio e indicar contato institucional. Somente a chave pública pode chegar ao navegador. |

Veja também [.env.example](../.env.example) e o [inventário das opções auxiliares](Variaveis-Missao29.tsv). `SUPABASE_URL`, chaves `anon`, `service_role` e variáveis `VITE_*` não autenticam o cliente PostgreSQL.

### URI e rede

- Em redes IPv4, use o **Session pooler**. Copie o host exato de Connect. O usuário deve terminar em ponto seguido do ID do projeto. Em redes IPv6, também é possível usar o endereço direto `db.<id>.supabase.co`.
- Use `/postgres` e porta 5432. Não use o Transaction pooler na porta 6543. Sem parâmetros, espaços ou fragmentos. Codifique apenas a senha na URI com percent-encoding. Nunca cole credenciais em chats, capturas de tela ou comandos que entrem no histórico do shell.
- A senha é do perfil PostgreSQL escolhido. Consulte o cofre de quem o criou. Não redefina a senha global como tentativa de reparo. Não use o proprietário do banco na rotina do serviço. Revise acesso às tabelas, sequências, RLS e políticas desse perfil antes de habilitar escrita. Não conceda privilégios a `anon` ou `authenticated`.
- Configure os segredos no serviço Node. Em host próprio use um arquivo privado fora do checkout, legível apenas pelo responsável e carregado pelo gerenciador de serviços. Nunca copie esse arquivo para `public` ou `dist`. Não use `set -x`.

## Sequência de validação

1. Em cópia limpa execute `npm ci`, `npm run typecheck` e `npm run build`. Instale a distribuição com `npm ci --prefix dist --omit=dev --ignore-scripts`. Disponibilize o ambiente privado no processo de execução.
2. Na pasta de execução rode `npm run db:check`. A sonda só lê, em transação `READ ONLY` encerrada com `ROLLBACK`. Verifica TLS no socket do cliente, destino, versão, 27 tabelas esperadas, RLS, coluna da migration 17 e privacidade de pedidos. Não grava nem consulta dados pessoais. A contagem de migrations oficiais deve ser verificada separadamente no painel.
3. `catalog=empty_or_invisible` indica catálogo ausente ou inacessível. Verifique o estado e as políticas com o responsável pelo banco antes de inicializar. A sonda pode ter sucesso sem loja. O servidor recusa esse estado. Se autorizado e realmente vazio, siga [o procedimento separado](SUPABASE.md) de `db:verify`, `db:seed` em modo de produção e `staff:create` por entrada oculta. Deixe a loja fechada e remova variáveis de manutenção. Não use o comando de instalação.
4. Com `catalog=visible` execute `npm start` no host privado. Configure reinício supervisionado com espera e limite de falhas. Após reiniciar, repita a sonda e confira o painel autenticado e a persistência usando exclusivamente dados de teste. O pool usa TCP keepalive e descarta conexões ociosas. A aplicação não repete automaticamente escritas de resultado incerto.
5. Em falha, interrompa o processo, restaure o conjunto anterior de segredos e o código compatível. Não restaure, migre ou limpe o banco por causa de falhas de autenticação ou rede.

| Resultado | Ação |
| --- | --- |
| `ENETUNREACH`, `ETIMEDOUT`, `ENOTFOUND` | Verifique DNS e saída TCP 5432. Se faltar IPv6, copie a URI de sessão IPv4. |
| `ARGON_DB_WRONG_TARGET` ou `ARGON_DB_PROJECT_REF_OR_DRIVER` | Compare ID, sufixo do usuário, host, banco e driver com o projeto exclusivo. |
| `ARGON_DB_INVALID_URL` ou `ARGON_DB_SESSION_PORT_5432` | Revise porta e codificação da senha. Remova parâmetros da URI. |
| `28P01` ou `42501` | Revise credenciais ou permissões do papel específico. |
| `ARGON_DB_TLS_REQUIRED` ou erro de certificado | Verifique cadeia da CA e host. Nunca desative a verificação. |
| `ARGON_DB_SCHEMA_OR_RLS` ou `ARGON_DB_STORE_INTEGRITY` | Pare e investigue a divergência em leitura. Não execute instalação automática. |

## Vercel

O build gera `dist` com o servidor Node, scripts e arquivos públicos. **Nunca publique `dist` inteira como site estático**. A duração finita das Functions não sustenta de forma contínua o worker e o servidor SSE atual. Publicar só `public` sem backend deixa pedidos e painel inoperantes. Mantenha a mesma origem em um processo persistente protegido. O plano Hobby é destinado ao uso pessoal e não comercial.

[Supabase e modos de conexão](https://supabase.com/docs/guides/database/connecting-to-postgres) · [SSL](https://supabase.com/docs/guides/platform/ssl-enforcement) · [Limites de Functions](https://vercel.com/docs/functions/limitations) · [Vercel Hobby](https://vercel.com/docs/plans/hobby)
