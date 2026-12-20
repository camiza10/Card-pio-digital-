# Argon 4 • Missão 26

Esta entrega mantém a operação de uma pizzaria. A base é o arquivo de 79 entradas identificado pelo SHA-256 506e52cad41532482182c9d7c6bd89c6dd43301715157fad90554690b37c8d56. Os relatórios numerados anteriores são históricos. O relatório da Missão 26 e as evidências acompanham o ZIP separadamente.

## Decisão de operação

GO para homologação supervisionada em ambiente isolado. NO-GO para vendas reais até conferir a loja, os dados operacionais, a infraestrutura e o Pix com a instituição financeira. Nenhum serviço externo foi implantado ou modificado. Não há autorização para aplicar DDL no Supabase real.

## Operação

- O nome de um produto no painel abre o formulário existente para editar preço e dados. As opções de gestão de categorias ficam no seletor do formulário. O painel busca o catálogo completo após o login. As alterações de campo são enviadas ao sair do campo.
- A pausa de um produto também impede a compra em um carrinho anterior. Quando a cotação muda, o servidor exige revisão do valor. Só reenviar a mesma operação com a chave de idempotência e a sessão originais. A chave de sessão do servidor precisa ser estável entre instâncias.
- Alterar o horário devolve o controle ao calendário. São aceitos horários como `Ter a Dom • 18h00 às 23h45`, intervalos separados por vírgula e turnos que atravessam a meia-noite. Dias numéricos usam 0 para domingo e 6 para sábado. Abertura inclusiva, encerramento exclusivo, em America/Sao_Paulo. O botão de status aplica uma decisão manual. Fechamento forçado prevalece. Uma exceção explícita prevalece sobre abertura forçada.
- Para configurar uma exceção use o campo `establishment.special_hours` pela rota administrativa autenticada `PUT /api/admin/settings`. Exemplo de conteúdo JSON para um feriado fechado e um expediente especial.
  
```json
{"establishment":{"is_open_override":null,"special_hours":{"2026-12-25":null,"2026-12-31":[{"start":"18:00","end":"22:00"}]}}}
```

- Para configurar Pix, confira titular, cidade, tipo de chave e chave. Selecione o tipo e então informe a chave para salvar o par. Uma chave vazia desativa a opção. A inicialização nova em modo produção começa com Pix desativado. Uma chave sintaticamente válida não comprova sua titularidade. Confirmar recebimento no extrato antes de registrar a confirmação manual. Não usar os dados de demonstração em vendas reais. Não há pagamento automático ou QR gráfico no fluxo original.
- O checkout não pressupõe autorização do cliente para mensagens WhatsApp. A falha de uma integração externa não desfaz uma venda gravada. A loja deve conferir os pedidos no painel. Os controles de simulação local não comprovam envio externo.

## Repetir os testes locais

Use Node com npm, Python 3 para os testes legados, Chromium e PostgreSQL real. Os testes originais de Node foram executados com Node 20.20.2 e os novos com Node 24.22.3. Para a carga e o ensaio de recuperação use apenas bases descartáveis. Não aponte os testes para bancos de produção.

1. Na raiz, execute `npm ci`, `npm run typecheck` e `npm run build`. A pasta dist contém o servidor e os arquivos públicos. Execute `npm ci --prefix dist --omit=dev --ignore-scripts` para o teste da distribuição.
2. Em um cluster local de testes no endereço 127.0.0.1, crie uma base vazia com nome missao26_ seguido de números. Defina DATABASE_DRIVER=postgres, NODE_ENV=staging, ARGON4_ALLOW_STAGING_HOMOLOGATION=true e DATABASE_URL local sem parâmetros. Defina ADMIN_API_TOKEN e SESSION_SECRET aleatórios e distintos, de pelo menos 32 caracteres. Deixe as credenciais de terceiros vazias.
3. Execute `npm run migrate:pg` duas vezes. No cluster vazio e exclusivamente local, a preparação cria papéis e funções de contexto de autenticação equivalentes aos requisitos das migrations. Essa etapa exige permissões de criação no cluster isolado. No Supabase essas funções já existem. Os 15 arquivos originais não foram reescritos. A 0016 permite somente a leitura anônima das oito colunas projetadas pela view da 0006 sob a regra security_invoker da 0007.
4. Para cada roteiro, comece de uma base local nova preparada pelo passo 3. Execute `npm run test:m26`, `npm run test:m26:browser` e `npm run test:m26:dist` em bases separadas. O último inicia dois processos locais sucessivos em modo produção sem publicar. O Chromium aceita CHROMIUM_BIN e M26_OUTPUT. M26_ASSETS opcional aponta para cópias locais do Tailwind 3.4.17 e das fontes do HTML. Para o antes, M26_ORIGINAL aponta para uma cópia extraída com dependências instaladas. O roteiro fornece somente os quatro IDs ausentes no seed em memória.
5. A suíte original usa `NODE_ENV=test npm test`, `npm run test:e2e:browser`, `npm run test:e2e:admin` e `npm run test:load:m23` em ambiente separado sem as variáveis do PostgreSQL. O roteiro original de carga usa SQLite. A prova de PostgreSQL é independente.
6. Em outra base descartável local, rode `npm run homolog:pg` e `npm run test:pg:rls`. O roteiro `npm run homolog:m24` exige ainda psql, pg_dump, pg_restore e três bancos diferentes, conforme o script. Ele recria o schema public de DISPOSABLE_TEST_DATABASE_URL e restaura o dump em RESTORE_TARGET_DATABASE_URL. Nunca use bancos com dados de clientes. Em PostgreSQL puro, a base de testes negativos também precisa dos pré-requisitos locais de autenticação de `scripts/prepare-isolated-pg.mjs`.

O typecheck cobre server/src em JavaScript com checkJs e usa modo estrito adicional nas regras de horário e Pix e no build. O JavaScript inline é compilado para verificação sintática e exercitado no Chromium.
