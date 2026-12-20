# Publicação e hospedagem do Cardápio Digital

Roteiro para execução após autorização. Não há vínculo com projeto remoto, domínio registrado, conta contratada ou deploy realizado nesta entrega.

## GitHub exclusivo

1. Confirme o SHA-256 do ZIP e a lista de arquivos da missão. Descompacte em diretório limpo fora de qualquer repositório. Confira `git rev-parse --show-toplevel` antes de iniciar. Se houver repositório pai ou .git inesperado, pare. Use conta da pizzaria com MFA e crie somente após aprovação um repositório privado vazio dedicado ao Cardápio Digital.
2. Trabalhe na raiz do projeto. Garanta que o .env local, chaves, dados, cópias do banco e capturas não entrem no histórico. Revise os arquivos preparados antes do commit. Ative verificação de segredos quando disponível e Dependabot. Se um segredo foi exposto, rotacione antes de publicar.
3. Rode em cópia limpa as etapas de teste do README. No GitHub Free, confira quais proteções de branch são oferecidas para repositório privado. Exija revisão e CI verde antes de publicar mesmo se a imposição for manual.

```bash
git init -b main
git add .
git status --short
git diff --cached --stat
git diff --cached --check
# Inspecione também o conteúdo do diff. Pare se contiver credenciais ou dados de clientes.
git commit -m "Cardápio Digital • base de homologação M28"
read -rp 'URL SSH verificada do novo repositório privado: ' repo
git remote add origin "$repo"
git remote -v
# Só com repositório e envio autorizados
git push -u origin main
```

O workflow .github/workflows/ci.yml usa leitura do código e PostgreSQL descartável sem credenciais da pizzaria. Inspecione a aba Actions nos dois jobs, confira a versão do PostgreSQL e o Chrome do runner e compare os totais com o relatório. Uma execução local não prova a execução no runner. Mantenha o job histórico Node 20 isolado. Não forneça segredos a PRs. Desabilite publicação automática. Use uma tag imutável do commit homologado.

## Configuração do processo

- Use Node 24 e `npm ci --omit=dev --ignore-scripts` na raiz de uma cópia já verificada. Inicie com `npm start` ou `node server/src/start.mjs`. Não execute migrations ao iniciar. A CI executa typecheck e build com dependências de desenvolvimento antes da distribuição.
- Use o arquivo .env.example como inventário. Em execução real configure NODE_ENV=production, DATABASE_DRIVER=postgres, DATABASE_URL privada sem query string, PG_SSL_REJECT_UNAUTHORIZED=true e NODE_EXTRA_CA_CERTS com CA montada antes do Node. Comece com PG_POOL_MAX=5, confirme a soma dos pools e meça as esperas. Não use SQLite nem variáveis de staging.
- Gere ADMIN_API_TOKEN, SESSION_SECRET e RATE_LIMIT_HMAC_SECRET independentes no cofre, com 32 bytes aleatórios ou mais cada. Configure DISTRIBUTED_RATE_LIMIT=true. Não imprima segredos. Restrinja leitura ao usuário do serviço. Não inclua ADMIN_OWNER_* após staff:create. Não entregue credenciais service role ao navegador. Não reutilize segredos entre ambientes.
- Defina CORS_ALLOWED_ORIGINS com a origem HTTPS exata. Em VM use ARGON4_BIND_HOST=127.0.0.1, PORT=3000 e proxy local. No container ou PaaS use ARGON4_BIND_HOST=0.0.0.0 com porta interna e bloqueie acesso direto externo. Quando houver proxy confiável configure TRUST_PROXY=true, TRUSTED_PROXY_HOPS e TRUSTED_PROXY_CIDRS apenas para os saltos verificados. Nunca confie na internet inteira. Sobrescreva cabeçalhos de encaminhamento recebidos do público.
- Mantenha WhatsApp, VAPID e marketing desligados até a habilitação controlada. Valide os hosts externos de fontes e Tailwind nas políticas de conteúdo. A interface ainda usa esses recursos públicos. Não há necessidade de SDK Supabase no browser nem bucket para o acervo atual.

## VM econômica

Use Linux com atualizações, firewall para HTTPS e acesso de operador restrito, usuário sem privilégios e diretório de versão somente leitura. Mantenha um único processo ativo inicialmente. Exemplo para systemd com Node 24 em /usr/bin/node e ambiente fora do código em arquivo de modo 0600, sem a palavra export.

```ini
[Unit]
Description=Cardapio Digital
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=cardapio
WorkingDirectory=/srv/cardapio/current
EnvironmentFile=/etc/cardapio/server.env
ExecStart=/usr/bin/node server/src/start.mjs
Restart=on-failure
RestartSec=5
TimeoutStopSec=45
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict

[Install]
WantedBy=multi-user.target
```

Exemplo de encaminhamento dentro do servidor HTTPS de Nginx com certificado válido e renovação automática. O proxy local é o único salto. DNS deve apontar apenas para a infraestrutura autorizada. Não grave parâmetros de URL, corpos ou cookies em logs.

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
}
```

Após autorização, confira `nginx -t` e o unit com `systemd-analyze verify`. Carregue o serviço e o proxy na janela aprovada. Exponha 443 e redirecione 80 para HTTPS. Verifique o certificado, cookies seguros, 401 sem login, estabilidade de SSE por todo o turno, login com IP real e ausência de cache em /api. Teste `curl -fsS https://DOMINIO/api/health` e o catálogo. Saúde deve indicar postgres. Saúde HTTP não comprova operação da fila.

## Alternativa gerenciada e reversão

render.yaml é um modelo manual com Starter e publicação automática desativada. No cenário C ajuste a instância para 2 GB, avalie limites, proxy e segredos antes de qualquer contratação. Não importe a configuração em um ambiente já existente. Dockerfile é alternativa de execução. Use .dockerignore, nunca copie secret files. A imagem e a plataforma precisam de validação própria.

Antes da troca, feche temporariamente o recebimento, confira fila e pagamentos, registre a versão, salve backup e aguarde a drenagem do processo. Pare-o com SIGTERM. Suba a versão escolhida e teste catálogo, login, SSE, histórico, cancelamento e persistência em ambiente de homologação. Em caso de erro volte à tag anterior compatível e reconcilie as vendas. Use SUPABASE.md para recuperação de dados. Nunca reenvie eventos indiscriminadamente. Uma segunda réplica exige validar a distribuição dos eventos SSE entre processos além dos testes de concorrência no banco.
