# ARGON 4 • Missão 27

Uma pizzaria por instalação. A entrega conserva os 98 arquivos da M26. O banco da pizzaria, a hospedagem e as credenciais reais ficam fora deste pacote. Use este documento junto com o relatório e os logs da M27. Os relatórios anteriores descrevem a versão de cada missão.

## Operação

- Toque ou pressione Enter sobre **Resumo do Pedido** no modal da pizza para escolher tamanho, massa e adicionais. As opções variam por produto. O preço do combo é próprio. Na regra de maior valor prevalece o sabor mais caro. O painel também permite a média.
- Em um pedido Pix, use **QR Code** ou **Copiar Pix** somente depois do registro. O código vem do pedido persistido. O operador autorizado deve conferir o crédito no extrato antes de confirmar o recebimento. Este aplicativo não consulta o banco nem concilia automaticamente. Cartão e dinheiro são cobrados fora do site.
- O WhatsApp do cliente é opcional, separado das campanhas e desmarcado por padrão. O controle aparece com o canal configurado. Trocar o telefone limpa a opção. O painel permite solicitar reenvio de falhas elegíveis. Não repetir manualmente um envio de resultado incerto sem conciliá-lo no provedor.
- Alterar o horário volta ao modo automático. Use por exemplo `Ter a Dom • 18h00 às 23h45`. Confira os dias e exceções em America/Sao_Paulo. O botão de abertura manual altera a regra automática. A API recusa novas compras durante o fechamento. A aplicação não cria pedidos futuros.
- Os últimos 500 pedidos compõem a janela do painel. O banco mantém o histórico. O acompanhamento do cliente usa o identificador e um token privado. Se a resposta se perder, recarregue na mesma aba e repita o mesmo pedido sem alterar os dados.
- Antes da operação comercial, valide nome, destinatário, telefone, preços, fotos, bairros, frete, horários, cupons, titularidade Pix e políticas de retenção com a loja. Os dados de exemplo não atestam a identidade de um comércio. Não promova uma base de teste para produção.

## Banco e atualização

A 0017 acrescenta somente `public.orders.customer_snapshot`, JSONB opcional com nome e consentimentos. O vínculo por telefone pode mudar entre compras. A nova coluna mantém o registro da venda sem duplicar o telefone. O cadastro corrente também precisa autorizar o envio. Pedidos legados seguem sem prova de consentimento e podem exibir o último nome conhecido. Não é possível reconstruir os nomes antigos a partir do cadastro compartilhado. A 0017 não preenche o passado, não altera RLS nem troca as 16 migrations anteriores.

Em uma cópia isolada, faça backup verificável, aplique `npm run migrate:pg` antes do servidor novo e repita para conferir a idempotência. O instalador local recusa NODE_ENV=production. A autorização para operar uma instalação real fica fora desta missão. Em caso de rollback, restaure em outra base e confira a integridade das vendas antes de qualquer troca. Preserve os mesmos segredos entre reinícios.

## Reproduzir os ensaios

1. Instale Node, npm, Python 3 para a regressão legada, PostgreSQL 17, seus clientes e Chromium. Execute `npm ci`, `npm run typecheck`, `npm run build` e `npm ci --prefix dist --omit=dev --ignore-scripts`. Para reproduzir a suíte histórica, use Node 20.20.2 em ambiente descartável. Use Node 24.22.3 para o servidor e os demais ensaios.
2. Sem segredos reais, execute `NODE_ENV=test npm test` e `NODE_ENV=test npm run test:load:m23`. Os roteiros históricos incluem SQLite. Execute `npm run test:e2e:browser` e `npm run test:e2e:admin` em ambiente de teste. O teste 3 usa dois clientes que autorizaram WhatsApp explicitamente. A M27 também testa recusa, campo ausente, valor textual inválido e revogação.
3. Para cada suíte PostgreSQL, use uma base local vazia própria, no host 127.0.0.1, com nome missao26_ seguido apenas de números. Defina DATABASE_URL local sem parâmetros, DATABASE_DRIVER=postgres, NODE_ENV=staging e ARGON4_ALLOW_STAGING_HOMOLOGATION=true. ADMIN_API_TOKEN e SESSION_SECRET devem ser valores aleatórios independentes, de ao menos 32 caracteres. Não use tokens externos. A preparação do cluster descartável cria pré-requisitos de autenticação e precisa de permissão para criar papéis. O Supabase hospedado já traz esses pré-requisitos.
4. Execute `npm run migrate:pg` duas vezes em cada base. Use uma base por comando entre `npm run test:m26`, `npm run test:m27`, `npm run test:m26:browser`, `npm run test:m27:browser` e `npm run test:m26:dist`. Ajuste CHROMIUM_BIN e M26_OUTPUT se necessário. M26_ASSETS aceita diretório de cache com os recursos originais do Tailwind e das fontes. Sem cache, permita os três domínios de estilos e fontes usados pelo HTML.
5. Em bancos descartáveis, rode `npm run homolog:pg`, `npm run test:pg:rls` e `npm run homolog:m24`. Para o último, configure também DISPOSABLE_TEST_DATABASE_URL para as falhas SQL deliberadas e RESTORE_TARGET_DATABASE_URL para outra base vazia. Prepare o banco negativo com o script local `scripts/prepare-isolated-pg.mjs` usando temporariamente a URL dele. Use psql, pg_dump e pg_restore compatíveis com a versão do servidor. O teste de restauração usa dados de ensaio.

## Infraestrutura para uma loja

GitHub Free pode guardar o código sem segredos. A automação local no repositório executa validações estáticas e a suíte histórica. As provas PostgreSQL e Chromium são executadas separadamente. Evite registrar cabeçalhos, telefones, endereços, tokens ou URLs do banco. No ambiente de homologação use variáveis protegidas, TLS, origem única, cookies seguros, proxy confiável configurado e health check com o banco. Monitore fila, atraso de notificações, falhas de conexão e espaço livre.

A aplicação serve a interface, mantém SSE e executa um worker de notificações no mesmo processo. Reserve serviço Node persistente. O worker verifica trabalho a cada 5 s por padrão. Use uma instância inicialmente, com PG_POOL_MAX=5 como hipótese a validar em carga. O padrão do código é 10. Reserve conexões para administração, tarefas e serviços do provedor. Não foi configurado um processo de deploy. A hospedagem exclusivamente em funções de duração limitada não preserva essas garantias.

O relatório discrimina os custos, a medição de disco e a projeção de uso. A Vercel Hobby não deve ser usada para a operação comercial da pizzaria. Os preços, as condições e a disponibilidade dependem do fornecedor.

- https://github.com/pricing
- https://supabase.com/pricing
- https://supabase.com/docs/guides/platform/compute-and-disk
- https://vercel.com/legal/terms
- https://vercel.com/docs/functions/limitations
- https://vercel.com/docs/plans/pro
- https://render.com/pricing
