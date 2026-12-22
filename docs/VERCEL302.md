# Missão 30.2 • TLS e execução na Vercel

Esta versão serve o conteúdo de `public/` e encaminha `/api/*` para `api/backend.mjs`. A pasta `dist` contém arquivos privados de servidor e distribuição e não deve ser publicada como conteúdo estático. Mantenha o domínio de homologação protegido e a loja fechada.

## Banco e certificado

A CA pública `server/src/db/certs/prod-ca-2021.crt` é a [Supabase Root 2021 CA](https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt). Validade até 26 de abril de 2031. O módulo `supabaseTls.mjs` valida a impressão digital SHA-256 do certificado, assinatura, validade e identidade de CA. Não há chave privada nesse arquivo. Ao trocar a raiz, valide a nova CA na fonte oficial, atualize a impressão digital e o arquivo juntos, rode a suíte e publique antes da expiração.

Em produção, o nome de aplicação no PostgreSQL identifica o serviço e, quando disponível, o domínio público padrão cardapi0 da Vercel. Não inclui senhas, dados de conta nem parâmetros de URL.

O driver pg recebe a CA apenas para endpoints Supabase, com validação de host padrão do Node, TLS 1.2 ou superior e `rejectUnauthorized: true`. A CA é lida relativamente ao módulo. O build confere a cópia em `dist` e `vercel.json` a inclui no pacote da função. Não é necessário colar o PEM em variável ou definir `NODE_EXTRA_CA_CERTS`. Não acrescente parâmetros de SSL à URI porque o parser de pg pode substituir as opções do cliente.

## Configuração no projeto vinculado ao GitHub

Em Settings → Environment Variables, confira os nomes e o escopo de Production. Use um banco separado se for testar uma prévia. Não exponha os valores ao cliente ou à CI pública.

- `DATABASE_DRIVER=postgres` e `CARDAPIO_PROJECT_REF` com o ID do projeto exclusivo. A checagem para este deploy valida também uma impressão do ID conhecido.
- `DATABASE_URL` como segredo. Use a URI de Connect → Session pooler do Supabase no formato `postgresql://<papel>.<id>:<senha-codificada>@<host-exato>.pooler.supabase.com:5432/postgres`. Codifique apenas a senha. Não use a porta 6543.
- `NODE_ENV=production` no runtime. O adaptador usa esse padrão se o campo não for injetado. O build do projeto requer as dependências de desenvolvimento, inclusive TypeScript.
- `ADMIN_API_TOKEN` e `SESSION_SECRET` independentes, estáveis, com 32 bytes aleatórios em hexadecimal cada. O primeiro é de manutenção e não substitui o login do funcionário.
- `PG_SSL_REJECT_UNAUTHORIZED=true` e `WHATSAPP_CLOUD_ENABLED=false`. Esses são os padrões esperados. Não configurar credenciais de WhatsApp nesta homologação.
- `PG_POOL_MAX` é opcional. Na Vercel o adaptador limita cada instância a uma sessão e libera o cliente ocioso em um segundo com attachDatabasePool. No Node persistente o parâmetro continua configurável. Em caso de saturação transitória, apenas a sonda de leitura tenta novamente, até três vezes.
- `PROJECT_HOST` e `PROJECT_DB` são opcionais no serviço. Se presentes, precisam coincidir com o host da URI e com `postgres`.

## Publicação e validação

1. A integração Git dispara a publicação da main. `npm run build:vercel` verifica o pacote e exige, fora de preview, uma transação somente leitura no projeto esperado, certificado válido, sessão 5432, 27 tabelas com RLS e catálogo visível. Procure `ARGON_SESSION_TLS_OK`. Em caso de falha, o build interrompe a promoção. O build não executa migrations, não cria usuários e não faz pedidos.
2. Confirme o SHA no painel e a resposta JSON 200 de `GET /api/health`. Verifique o conteúdo de `GET /api/catalog`. Um 200 da página estática não prova que o backend está conectado.
3. Para o primeiro acesso, prefira criar um funcionário por `npm run staff:create` em ambiente de manutenção, conforme [instruções](SUPABASE.md). O bootstrap existente aceita `ADMIN_OWNER_EMAIL` e `ADMIN_OWNER_PASSWORD_HASH` com `ADMIN_OWNER_PASSWORD_SALT` no formato scrypt do projeto. Na Vercel, uma conta já existente é preservada inclusive em inicializações concorrentes. Remova os valores de bootstrap após o cadastro e publique novamente.
4. Na homologação protegida, valide o login individual e a sessão HttpOnly. Faça um pedido fictício em horário autorizado, confira o painel, repita o envio com a mesma chave e confirme que o banco contém uma venda. Não habilite o checkout público. Qualquer falha de inicialização retorna 503 genérico por um intervalo curto e permite nova tentativa sem repetir a escrita.
5. Para reverter o código use o último deploy saudável compatível na Vercel. Não reverta o banco e não reinstale as migrations para tratar um problema de confiança TLS.

## Limites de operação

A função reaproveita um pool por instância e inicia o worker enquanto o processo está ativo. O SSE encerra após 260 segundos para permitir a reconexão do EventSource antes do teto de 300 segundos. Continuam ativos a reconciliação periódica pelo painel, a outbox, os leases e os tokens de fencing. Instâncias diferentes podem não compartilhar o mesmo evento em memória. Sem tráfego, a Vercel pode suspender o processo e atrasar notificações. Para o expediente comercial, execute o serviço Node em infraestrutura persistente, meça as conexões e conceda privilégios mínimos ao login PostgreSQL. Confira os [limites oficiais](https://vercel.com/docs/functions/limitations) e os [termos do Hobby](https://vercel.com/legal/terms).

## Regressão reproduzível

Em cópia limpa, fora da rede de produção, use Node 24, PostgreSQL 17, Bash e OpenSSL com um usuário sem privilégios. Instale com `npm ci`, rode `npm run typecheck`, `npm run build` e `npm ci --prefix dist --omit=dev --ignore-scripts`. Rode `npm run test:isolated -- m26 m27 m28 m29 m30 m301 m302 pg:rls m26:dist`. O teste de TLS gera um par efêmero em diretório privado do cluster descartável. As instruções de Chromium e da suíte histórica em Node 20 permanecem no README.
