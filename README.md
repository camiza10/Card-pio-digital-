# Argon 4 • Cardápio Digital • Missão 30.2

[Conexão TLS e homologação na Vercel](docs/VERCEL302.md) atualiza as instruções da Missão 30.1. Use somente o projeto vinculado a este repositório. O deploy não aplica migrations nem cadastra a loja.

Para ligar o processo Node ao projeto já instalado, siga [Conexão segura e variáveis](docs/CONEXAO301.md). Execute `npm run db:check` antes da partida. A integração contínua usa PostgreSQL descartável e não realiza deploy.

Consulte [Missão 30](docs/MISSAO30.md) e [instalação e recuperação](docs/INSTALACAO30.md) antes de operar. O Supabase de homologação já foi instalado. Não reaplique as migrations.
Uma pizzaria por instalação. O Node serve a vitrine, API e painel na mesma origem. Ele mantém as conexões SSE e o processamento da fila. PostgreSQL é a autoridade dos pedidos. Pagamentos por cartão e dinheiro são presenciais. A quitação por Pix exige conferência humana do crédito.

## Transição controlada

O [roteiro M29](docs/MISSAO29.md) substitui as orientações anteriores sobre WhatsApp e abertura da loja. Consulte [variáveis](docs/Variaveis-Missao29.tsv) antes de configurar. A branch de trabalho é missao-30. Nenhuma publicação é automática. Não habilite envio externo, cobrança ou acesso comercial na homologação. Os seis testes novos interceptam HTTP para a Meta sem credenciais reais.

## Primeira execução segura

Use uma cópia limpa sem `.env` e sem credenciais reais no ambiente. Em Linux, instale Node 24, npm, Bash, OpenSSL, Chromium e PostgreSQL 17 com binários de servidor, cliente e extensões. Execute como usuário comum. O lock faz parte da entrega.

```bash
npm ci
npm run typecheck
npm run build
npm ci --prefix dist --omit=dev --ignore-scripts
export PG_BIN="$(pg_config --bindir)" CHROMIUM_BIN="$(command -v chromium)"
npm run test:isolated -- m26 m27 m28 m29 m30 m301 m302 pg:rls m26:dist
npm run test:isolated -- m26:browser m27:browser m28:browser
```

Os testes usam portas efêmeras em loopback, um banco novo por conjunto e duas passagens pelo instalador. O ensaio de queda usa pg_ctl exclusivamente no cluster descartável. A captura de telas vai para data/visual26, data/visual27 e data/visual28. Chromium precisa das fontes e do Tailwind remotos ou de cópias fiéis em M26_ASSETS. Apenas ativos públicos devem ser colocados ali. Para os 50 testes históricos use uma cópia separada com Node 20.20.2, `npm ci` e `NODE_ENV=test npm test`. Node 20 fica restrito à reprodução histórica. Os 11 testes da M26 e os 7 da M27 completam os 68 anteriores.

## Operar

- [Banco e restauração](docs/SUPABASE.md) orienta a instalação autorizada em projeto exclusivo.
- [GitHub e hospedagem](docs/PUBLICACAO.md) cobre ambiente, CI, inicialização, atualização e reversão.
- [Expediente e primeiro cliente](docs/OPERACAO.md) detalha Pix, WhatsApp, notificações e contingências.
- [Arquitetura e custos](docs/ARQUITETURA.md) compara os cenários e referencia os provedores.

Depois de instalar, semear e verificar o banco e configurar segredos, use `npm start` na raiz com Node 24. Teste `/api/health` e `/api/catalog` antes de abrir a loja. Instalação remota, cobrança e implantação exigem autorização separada. A homologação desta versão foi local.

## Continuidade pelo Codex

As instruções desta versão prevalecem sobre runbooks históricos para a instalação nova. Use os relatórios antigos como registro da evolução. Não reutilize dados ou infraestrutura de outro produto. Evite testes em bancos persistentes. Antes de alterar, confira o manifesto, faça backup e rode a regressão. Nunca edite 0001–0017. Adicione uma próxima migration apenas se o modelo exigir e atualize o verificador e o instalador. Mantenha os valores em centavos, os cálculos no servidor, o vínculo da chave de repetição com o cliente, o histórico por pedido e as regras de São Paulo.

- `public/index.html` e `public/sw.js` controlam vitrine, painel e navegação das notificações. Compare as capturas de referência em desktop, 390 px e 320 px antes de aceitar mudanças.
- `server/src/index.mjs` protege rotas, cookies, CSRF, limites, SSE e integrações. `server/src/domain/argon4Engine.mjs` implementa o domínio. `server/src/db/postgresOrderStore.mjs` controla a persistência. Teste sempre papéis distintos.
- Preserve a transação de pedido, pagamento e evento, os leases, a renovação, os tokens de fencing e a deduplicação. Um alerta perdido não autoriza criar outra venda. Nunca marque Pix recebido a partir do QR.
- Teste mudanças de banco com restauração em destino separado. Antes do primeiro uso comercial, exija CI no repositório exclusivo e a validação de campo do manual. Não há novo perfil de entregador ou desenvolvimento multicliente.
