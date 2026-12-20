# Missão 30 • Operação assistida

## Estado

O repositório de destino é o já existente camiza10/Card-pio-digital-. O GitHub publicou originalmente um ZIP. A branch missao-30 mantém esse histórico, inclui os arquivos na raiz e amplia o workflow para os novos testes. Não enviar segredos nem dados de homologação para esse repositório público. Não há deploy automático.

As 17 migrations da instalação real estão registradas. **Não executar db:install, migrate:pg, db push ou a sonda de reversão novamente no projeto já instalado.** Para conferir uma instalação use db:inspect e db:verify com identidade de manutenção. A sonda scripts/verify-rollback30.sql é exclusiva de instalação autorizada sem dados. Ela importa dados fictícios em subtransação, comprova isolamento e força reversão. O histórico e as verificações estão nas evidências, fora do Git.

## CI e continuidade

- No GitHub, em Settings > Applications > Installed GitHub Apps > ChatGPT Codex Connector > Configure, incluir o repositório exato na seleção existente. Preservar os demais acessos. Habilitar gravação de Contents e Workflows, leitura de Actions e execução do GitHub Actions em runners padrão Linux sem serviços pagos. O erro 403 indica falta de acesso da integração.
- O bundle da entrega inclui o commit original e a branch missao-30. Para conferir sem publicar use `git clone -b missao-30 Argon4-Missao30.bundle cardapio-m30` e `git -C cardapio-m30 fsck --full`. Não crie outro repositório remoto. Depois da liberação, confira o HEAD atual de main, publique a branch sem force e aguarde os dois jobs. Integre por revisão ou fast-forward somente após aprovação da CI.
- Em cópia limpa, rode os passos do README. O lote PostgreSQL atualizado é `npm run test:isolated -- m26 m27 m28 m29 m30 pg:rls m26:dist`. Os testes de queda, concorrência e reinício exigem cluster descartável local. Não os direcione ao Supabase.

## Ligação ao servidor

A prévia pessoal usa PostgreSQL isolado, credenciais exclusivas e loja fechada. O servidor Node e o worker dependem do ambiente ativo. Não use a prévia como serviço 24 horas. O acesso autenticado da prévia é distinto do login da pizzaria.

Para ligar ao banco gerenciado, configure em cofre do host uma DATABASE_URL própria. Em Connect prefira Direct IPv6 porta 5432 com rota habilitada, ou Session Pooler IPv4 porta 5432 com o host e usuário exatos do painel. Evite o modo Transaction. Confirme a CA em NODE_EXTRA_CA_CERTS, PG_SSL_REJECT_UNAUTHORIZED=true, PG_POOL_MAX inicial 5 e DATABASE_DRIVER=postgres. Não envie URI nem senha no chat. A identidade SQL de manutenção do conector não se transfere ao processo Node. Use usuário de execução dedicado e autorizações mínimas sobre objetos do aplicativo. Não disponibilize credenciais administrativas pela API.

Garanta que a aplicação fique parada na troca. Confira o projeto, teste a rede, as funções, os grants e RLS. Para a primeira carga autorizada, use o procedimento de seed fechado em SUPABASE.md sem reaplicar migrations e crie acesso individual com staff:create. Não iniciar o servidor com banco vazio antes dessa carga, pois ele pode inicializar o catálogo de demonstração. Restrinja rede a operadores. Teste o ciclo completo pela URL com dados sintéticos. Para reverter, pare o servidor, preserve os dados e retorne às configurações da cópia privada. Consulte INSTALACAO30.md.

## Roteiro físico

- Pix desligado até validação. Com chave autorizada, compare no app bancário QR e texto, identificador, valor, recebedor e documento mascarado. Cancelar antes de pagar. Manter pendente sem prova de crédito. Nunca confirmar por captura de tela.
- WhatsApp e modelos desligados. Só em sandbox autorizado, valide consentimento rastreável, evento assinado, janela de 24 horas, modelo de utilidade aprovado quando exigido, revogação, falha e reenvio único. Não usar telefone de cliente. Consulte MISSAO29.md para a política do canal.
- Em Android e desktop, após configurar VAPID e HTTPS e autorizar notificações, teste painel aberto, segundo plano, tela bloqueada, painel fechado, simultaneidade, reconexão, inscrição expirada e reinício. Anote ID e horário e compare com a fila. Receber um evento no servidor não garante alerta no aparelho.
- Confirme que o responsável aceita os papéis existentes. Atendente e gerente compartilham acesso administrativo. Expedição e cozinha compartilham o operacional. Antes de operação comercial valide dados, bases legais, prazos de retenção, privacidade, resposta a incidentes e transferência internacional.
