# Operação, contingência e primeiro cliente

Use dados sintéticos e conta de teste nas simulações. Para ensaios de campo obtenha autorização específica para acesso, destinatários, tratamento de dados, horários e eventuais custos. Não efetue transações nem envie mensagens a terceiros por conta própria. Registre horário local e UTC, identificador de teste, versão e resultado com comprovantes ocultando nomes, telefones, endereços, tokens e chaves.

## Abertura e fechamento

1. Abra o painel por HTTPS com conta individual. Verifique saúde do banco e conexão de contingência. Confira o relógio em America/Sao_Paulo, a data especial e se uma abertura ou pausa manual ficou ativa. Confira promoções, estoque, taxa por área e o telefone da loja.
2. Use establishment_admin para administrador e somente para atendente de confiança autorizado a alterar catálogo e recebimentos. kitchen_operator permite a operação de pedidos, inclusive expedição. Não existe um entregador isolado por corrida. Se o funcionário não puder ver a fila inteira, o responsável interno faz a atualização e transmite apenas os dados indispensáveis da entrega.
3. Ative o recebimento. No celular, abra uma pizza e toque no atalho ao lado do preço ou no Resumo do Pedido. Confira massa, borda, adicionais, metades permitidas, observações, preço da combinação, frete, desconto e total antes de finalizar. Aguarde o número e acompanhe o pedido.
4. Atendente confirma a venda. Cozinha confere comanda e prepara. Para retirada, sinalize pronto e confirme a entrega no balcão. Para entrega, registre a saída e confirme a entrega no endereço. Separe o estado do pedido do recebimento do dinheiro. Registre falta de produto, cancelamento e devolução financeira em controles próprios. Um cancelamento no sistema não devolve valores no banco.
5. Pause a loja ao fim do turno e teste uma nova compra rejeitada. Finalize pedidos pendentes e concilie por forma de pagamento com extrato, comprovantes e caixa físico. Some concluídos separadamente de cancelados e pendentes. Revise a fila de eventos e o último backup.

## Pix, cartão e dinheiro

- Cadastre a chave fornecida pelo responsável e valide sua titularidade no banco. Em homologação compare a sequência BR Code do pedido, QR lido por um decodificador e Pix copia e cola. Confira valor em centavos, chave, identificador, município, moeda BRL e CRC16. Registre o pedido como pendente.
- Em outro aparelho, escaneie com o app bancário autorizado. Compare o recebedor exibido pelo banco, CPF ou CNPJ mascarado, chave, valor e referência quando exibida. Cancele antes de pagar. Repita com o texto copiado. Qualquer divergência impede habilitar Pix.
- Somente com autorização específica para transferência, valide o crédito no extrato do recebedor. Confira valor, horário e identificador da transação do banco, registre a conciliação uma única vez e então confirme no painel por conta autorizada. Nunca use foto de comprovante, leitura de QR ou evento do cliente como prova de crédito. Se houver dúvida, mantenha pendente, contate o banco e não despache como pago. Não há confirmação bancária automática homologada.
- No cartão presencial confira aprovação e valor na máquina, depois registre o recebimento. Recusa, cancelamento e estorno devem ser conferidos com a adquirente. No dinheiro, confirme o valor entregue e o troco com o responsável no retorno. Os testes locais não validam adquirente ou extrato.

## WhatsApp Cloud API

A Missão 29 acrescentou autorização por número, verificação da janela e suporte restrito a modelos de utilidade. Siga [o procedimento vigente](MISSAO29.md). Tanto o canal como o uso de modelos permanecem desligados por padrão. Atendimento conversacional não faz parte da aplicação.

## Web Push e interrupções

- Em HTTPS configure VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY e VAPID_SUBJECT válidos. Guarde o par estável em cofre. Login em Android e desktop reais com perfis distintos. Permita notificações por ação da pessoa, verifique o service worker e a inscrição no servidor. Registre a versão do navegador, permissão do sistema e restrições de bateria.
- Para cada aparelho gere um pedido por vez com o painel aberto, em segundo plano, fechado e com tela bloqueada. Cronometre recebimento e clique. Exija abertura do painel da própria origem com login quando necessário. Compare com o evento persistido. Sucesso de rede do serviço de Push não comprova exibição.
- Revogue a permissão, expire a inscrição e verifique 404 ou 410 do provedor. Reautorize, abra o painel e confirme inscrição ativa uma só vez. Verifique atualização do worker e retorno do foco. Sem sessão autenticada aberta pode ser necessário reentrar e reativar os alertas. Valide que a inscrição antiga não volta a receber.
- Desconecte o painel por alguns minutos. Use internet móvel de contingência. Se apenas a loja ficar offline, clientes podem continuar comprando no servidor. Se não houver quem acompanhe, pause por dispositivo alternativo. Após reconectar, atualize e concilie desde o último número conhecido. Nenhuma notificação substitui a consulta à fila.
- Sem banco, não prometa recebimento. Se o cliente perder a resposta, preserve a mesma sessão, o carrinho e a chave de repetição. Confira o histórico e tente novamente sem mudar o conteúdo. Em conflito ou dúvida, consulte o atendente antes de alterar a compra. Não existe uma fila offline garantida no celular. Após reinício confira a saúde, a retomada dos leases e eventos pendentes. Uma venda já confirmada no PostgreSQL deve continuar única.

## Checklist para o primeiro cliente real

- [ ] Responsável, razão social, imagens e direitos de uso, endereço, contatos, política de privacidade, base legal, retenção e exclusão aprovados. Sem dados de demonstração.
- [ ] Cardápio, combinações, preços, taxas, cupons, horários especiais e troco validados pelo gerente em dois dispositivos.
- [ ] Repositório exclusivo, CI remota, revisão de segredos, autorização de infraestrutura, teto de gastos, DNS, TLS e alertas funcionais.
- [ ] Banco dedicado, roles e isolamento confirmados com identidades reais de staging. Backup externo cifrado, restauração e tempo de recuperação medidos.
- [ ] Equipe treinada com acessos individuais e contingência. Simular expediente de pico no host e reconciliar caixa e histórico com o responsável.
- [ ] Pix conferido no banco e recebimento autorizado testado ou método mantido desligado. Confirmar fluxo presencial de cartão e dinheiro.
- [ ] WhatsApp conforme política e Push em dispositivos reais homologados ou desativados formalmente com contingência aceita. Marketing desativado até aprovação e consentimento.
- [ ] Decisão assinada de abertura, responsável por incidentes, versão anterior pronta e procedimento de pausa e reversão testado.
