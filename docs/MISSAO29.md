# Missão 29 • Homologação restrita

Loja fechada, um estabelecimento e dados fictícios. Preserve todos os controles de produção no host de homologação. Não utilizar dados ou contas de outro produto. Configure o serviço com os nomes de [Variaveis-Missao29.tsv](Variaveis-Missao29.tsv). Proíba dados de clientes nos logs e artefatos do CI.

## GitHub

A cópia de entrega inclui uma opção de transporte do histórico por git bundle, separada do ZIP do código. Para conferir, execute `git clone -b missao-29 Argon4-Missao29.bundle argon29` e `git -C argon29 fsck --full`. A referência origin/main dessa cópia é a M28. O primeiro remoto aponta para o próprio bundle. Depois de confirmar a autorização, identidade e escopo de escrita, crie um repositório privado vazio sem README, importadores, integrações de deploy ou segredos. Confirme limite de gastos de Actions em zero e minutos disponíveis. Em caso de repositório existente baixe o histórico e faça revisão antes de integrar, sem força nem exclusão.

```bash
cd argon29
git remote rename origin origem_local
git remote add origin https://github.com/camiza10/argon4-cardapio-digital.git
gh repo view camiza10/argon4-cardapio-digital --json nameWithOwner,visibility,viewerPermission
git ls-remote origin
# Somente se o destino confirmado for privado, vazio e com escrita autorizada.
git push origin refs/remotes/origem_local/main:refs/heads/main
git push -u origin missao-29
gh run list --repo camiza10/argon4-cardapio-digital --branch missao-29
```

Verifique os dois jobs para o SHA da branch. Sem runner autorizado não há resultado remoto. O workflow não contém deploy. Não exponha segredos do host ao runner.

## Banco e acesso protegido

Confirme a identidade do projeto pelo painel com o responsável. Obtenha a autorização da instalação antes de escrever. Repita a leitura do schema, funções, grants, usuários, buckets, migrations e versão. Pare se houver divergência ou dados de terceiros. O registro de catálogo vazio não é um backup físico. Para a base inicial sem tabelas da aplicação, salve o esquema de public com pg_dump antes da alteração em volume privado. Usar os parâmetros libpq de SUPABASE.md com TLS verify-full, CA e pgpass protegido.

```bash
set -euo pipefail
umask 077
test "$PGHOST" = "$PROJECT_HOST"
test "$PGDATABASE" = "$PROJECT_DB"
test "$PGSSLMODE" = verify-full
test "$PGHOST" = "db.${CARDAPIO_PROJECT_REF}.supabase.co"
cd "$BACKUP_DIR"
arquivo="antes-$(date -u +%Y%m%dT%H%M%SZ).dump"
pg_dump -w -Fc --schema=public --no-owner --file="$arquivo"
pg_restore -l "$arquivo" > "$arquivo.list"
sha256sum "$arquivo" > "$arquivo.sha256"
sha256sum -c "$arquivo.sha256"
```

Não há privilégios de restore implícitos na conexão do assistente. O dump cobre apenas public. Exija cópia separada de Auth, Storage, cofre e configuração da plataforma se passarem a ser usados. Volte à raiz. Em janela autorizada siga [SUPABASE.md](SUPABASE.md) para sequenciamento e recuperação. Use um único método de instalação. O script db:install aplica SQL diretamente e não registra versões no histórico da CLI. Conserve hashes e saída por arquivo e não repita por db push. As 17 migrations são imutáveis. Se usar o histórico nativo, preferir o aplicador de migrations do Supabase com uma entrada por arquivo, conferir cada retorno e manter o mapeamento de versão. Não use os dois métodos no mesmo destino.

1. 0001–0005 instalam estrutura, funções, catálogo e controles transacionais. 0006–0007 instalam segurança, RLS e compatibilidade.
2. 0008–0011 cobrem loja, identificadores, sessões e limites. 0012–0015 cobrem equipe, Push, leases e permissões. 0016–0017 completam vitrine e histórico do cliente.
3. Confira pgcrypto, política por tabela, funções SECURITY DEFINER, grants e exposição da Data API. Desative a Data API se desnecessária, somente após autorização. Verifique que anon e authenticated sem vínculo não leem pedidos, pagamentos, credenciais ou eventos. Confira db:verify antes e depois do seed. Use db:seed uma única vez e staff:create com senha por entrada protegida. Sem dados comerciais.
4. Teste catálogo, preço adulterado, repetição da mesma chave, histórico, fechamento e reconexão na URL protegida. Não rode test:isolated contra o Supabase. Faça backup28.sh, restaure em outra base preparada usando restore28.sh. Confira totais, pagamentos, IDs e fila. Na falha, pare, preserve os registros, isole o destino e reconcilie uma cópia separada. Nunca apague uma instalação parcial automaticamente.

No host use o serviço de [PUBLICACAO.md](PUBLICACAO.md), com NODE_ENV=production e Node 24 somente em loopback. Restrinja porta 443 à rede privada ou IPs da equipe no firewall e no servidor HTTPS. Negue o restante. Não exponha a porta do Node. Exija TLS válido, SSE sem buffering e logs sem parâmetros. Não use autenticação Basic que substitua o Authorization da API. Mantenha as integrações desligadas. Antes de abrir o turno, teste de rede externa que a página e POST /api/orders são inacessíveis, e pela rede permitida que o login, cookies seguros e SSE funcionam. Sem essas provas, mantenha a loja fechada.

## WhatsApp • habilitação futura

As mensagens de texto do cliente, a assinatura do webhook e o canal são verificados antes de reconhecer autorização. As escolhas abaixo são conservadoras e específicas desta loja.

- O canal exige autorização no servidor e nas configurações da loja. Cadastre no painel o mesmo identificador numérico emissor da variável WHATSAPP_PHONE_NUMBER_ID. Configure conta WABA, app secret, token de verificação, segredo de política estável com pelo menos 32 bytes aleatórios e token do sistema no cofre. Defina o telefone da loja também no painel. Inscreva o webhook HTTPS /api/webhooks/whatsapp para messages. Se necessário, libere somente a rota do webhook externo após revisão do proxy. Exija assinatura e limite de requisições. Não deixar URLs de challenge em logs.
- Informe ao titular a identidade da loja, finalidade de avisos transacionais e opção de sair. Para liberar o destinatário, ele mesmo envia **AUTORIZO PEDIDOS** ao número comercial pelo WhatsApp. O cliente também precisa marcar a opção na compra e manter a autorização atual. A loja deve fazer sua própria autorização pelo número do destinatário comercial. Não enviamos pedido de consentimento automático. Não existe permissão de campanhas.
- **SAIR** revoga o recebimento. Respeite também solicitações de revogação em outros canais com intervenção da loja. O servidor grava identificadores pseudonimizados e horários em webhook_events_dedup, sem o corpo recebido. Trocar o segredo invalida as associações. Preserve as evidências e exija nova autorização. Defina retenção formal antes da operação.
- Somente mensagem recebida compatível, assinada e do número correto abre a janela. O relógio do banco aplica margem conservadora de 30 s no fim das 24 horas. Status, pagamento e checkout não abrem a janela. A entrega a números brasileiros requer DDD correto. Fora da janela, habilitar WHATSAPP_TEMPLATES_ENABLED apenas se o responsável autorizar a tarifação aplicável. Configure um modelo por etapa, com texto transacional correto, corpo único e marcador {{1}} para o número do pedido. O servidor consulta a Graph API antes do envio e exige status APPROVED, categoria UTILITY e idioma pt_BR. Não envia catálogo de produtos, endereços ou valores como parâmetros desse modelo. Sem correspondência, bloqueia.
- Consulte os registros argon_inbound e argon_policy e o resultado da outbox. A consulta de modelo depende de permissão de gerenciamento de templates. Na indisponibilidade ou recusa, preserve a venda. Após timeout ou resposta incerta reconcilie com o provedor antes de autorizar reenvio. A verificação se repete em cada tentativa. Não reenvie avisos desatualizados. Os eventos devem ser retidos somente pelo prazo justificado.
- Teste em sandbox com destinatários expressamente cadastrados e autorizados. O cenário local usa PostgreSQL real e HTTP interceptado. Não prova aceite ou cobrança da Meta.

## Participação do responsável

1. **Pix**. Em pedido fictício e com chave autorizada, escaneie o QR no aplicativo do banco. Confira beneficiário, documento mascarado, chave, valor e referência, quando disponível. Cancele antes de confirmar. Repita por copia e cola. Compare com o pedido guardado e registre apenas o resultado. Mantenha pendente. Só após autorização financeira separada valide crédito pelo extrato do recebedor e baixa única por administrador, nunca por imagem de comprovante.
2. **Notificações**. Em Android e desktop autorizados, permita Push e faça login. Peça um pedido de teste por estado, aberto, segundo plano, bloqueado e painel fechado. Anote horário e identificador. Faça dois simultâneos, toque no alerta e confira a fila. Desconecte a rede, reconecte, revogue e reinscreva, reinicie o servidor em janela autorizada e confira pedidos e eventos. A recuperação no painel não comprova exibição no sistema operacional.
3. **Acessos e LGPD**. O atendente de confiança compartilha poderes administrativos com o gerente. Cozinha e expedição compartilham o perfil operacional. Não há isolamento por entregador. Use contas individuais e não conceda a terceiros a fila completa. Defina controlador, operadores, finalidade e hipótese legal por tratamento, transparência, prazos, canal de direitos, correção e exclusão. Registre as decisões e revise a transferência internacional para a região dos EUA conforme a LGPD e regulamentação da ANPD. Proteja backups, minimize endereços, logs e acessos. Em incidente relevante, siga o procedimento da ANPD, inclusive avaliação do prazo geral de três dias úteis e eventuais regras especiais. A conformidade depende de validação jurídica e da operação real.
