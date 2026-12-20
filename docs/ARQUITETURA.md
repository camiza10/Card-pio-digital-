# Infraestrutura para uma pizzaria

Leitura de documentação oficial em 16/12/2026 pelo relógio UTC do ambiente. Valores mensais em USD, antes de câmbio, impostos, excedentes, suporte humano e tarifas de mensagens ou cobrança. Reconfirme a tabela, a região e o contrato na data da autorização. Nenhum recurso contratado.

## A • Homologação local a US$ 0 de mensalidade adicional

Máquina disponível com o pacote desta missão, PostgreSQL 17 descartável e Chromium. GitHub Free admite organizações, repositórios privados ilimitados e 2.000 minutos mensais de Actions nos limites do plano. Não hospede a loja em GitHub Pages. Se autorizado, um projeto Supabase Free de teste cabe em 500 MB de banco, 5 GB de saída e 1 GB de arquivos. Até dois projetos gratuitos ativos por conta elegível. Pausa após uma semana de inatividade e sem backup automático incluído. Render gratuito pode dormir após 15 minutos. Um backend adormecido interrompe a fila e os alertas. Custo marginal zero pressupõe máquina e internet existentes. Não há disponibilidade comercial assegurada.

## B • Custo mínimo com operação assistida

Uma VM Linux DigitalOcean Basic com 1 GiB a US$ 6 executa Node, worker no mesmo processo e proxy HTTPS. GitHub Free. Se a pizzaria usar projeto Supabase próprio e aceitar os limites do Free e operação manual de backups, o piso de serviços é US$ 6. Para esta loja recomendo Supabase Pro com um projeto Micro a US$ 25, já considerando US$ 10 de crédito de computação, por um total base de US$ 31. Inclui 8 GB de disco por projeto, 250 GB de tráfego, 100 GB de arquivos e backups diários por sete dias. Não inclua o mesmo crédito duas vezes.

Com backup diário da VM a 30% adicione US$ 1,80. Reserve US$ 1 por mês para domínio e US$ 5 para cópia externa cifrada como hipóteses de orçamento. Resultado planejado de US$ 38,80 por mês na opção recomendada ou US$ 13,80 com banco Free. O registro real depende do TLD, disponibilidade e renovação. Faça cotação do destino da cópia. Se a memória limitar ou o pico degradar a resposta, passe a 2 GiB por US$ 12, total base de US$ 37 e planejado de US$ 46,60. A VM é ponto único de falha. Só avance com manutenção, restauração e monitoramento atribuídos.

## C • Operação gerenciada com folga

Render Pro a US$ 25 por workspace mais serviço contínuo de 2 GB por US$ 25 e Supabase Pro por US$ 25. Total base de US$ 75, com a mesma reserva de domínio e cópia externa chega a US$ 81. Não inclui réplica, SLA dedicado ou recuperação ponto a ponto. O Starter de 512 MB a US$ 7 é alternativa para ensaio com memória monitorada. A apresentação do plano Render Hobby é para protótipos. Use Pro para este orçamento comercial. O processamento existente continua na mesma instância. Se o tempo real precisar de várias réplicas, teste propagação entre processos e drenagem antes de escalar.

## Escolha e restrições comerciais

Escolha B com Pro para a primeira loja se houver responsável pela VM. Use C se não houver capacidade de operar Linux. Organizações podem utilizar GitHub, DigitalOcean, Railway e Render sob seus termos e com representante autorizado. Os termos do Supabase tratam do uso interno do contratante. Adote conta da própria pizzaria e uso direto para sua operação, sem revenda. Não inferir direito de redistribuição, garantia, isenção regulatória ou permissão para qualquer atividade. Registre dados de pagamento e tetos somente com autorização.

Vercel Hobby restringe o uso a pessoal ou não comercial. Pro parte de US$ 20 com um assento de implantação e US$ 20 em créditos de uso. Funções têm tempo máximo, inclusive durante streaming. Hobby tem 300 s. O modelo atual usa conexões SSE, timers, renovação de leases e worker persistente. Uma função não mantém esse ciclo com segurança. Separar somente a vitrine também exige revisar origem, cookies, CSRF, notificações e SSE. Não há benefício suficiente aqui. Railway Pro é alternativa contínua de US$ 20 mínimos com crédito de uso, mais excedentes. Com Supabase Pro o piso é US$ 45. Confira RAM, CPU, tráfego, ausência de suspensão e custo regional antes de escolher.

## Dimensionamento e acompanhamento

- Preserve uma origem HTTPS e um processo Node 24 sempre ativo. O PostgreSQL recebe o pedido, pagamento e evento na mesma transação. Notificações dependem do worker, de inscrições e dos provedores. WhatsApp e marketing são opcionais. O BR Code local não substitui a conciliação bancária. Sem Web Push, mantenha um responsável acompanhando a fila.
- Comece com PG_POOL_MAX=5 e meça filas. Nano e Micro indicam 60 conexões diretas, 200 clientes de pooler e pool padrão de 15. Reserve margem para administração, sistema e backup. Não multiplique a capacidade direta pelo número de clientes do pooler. Use conexão direta ou modo sessão. Confirme TLS e latência de ida e volta.
- Exemplo de capacidade, não medição de produção. Com 100 pedidos por noite, 26 noites e 20–50 KiB por pedido incluindo eventos e índices, reserve 51–127 MiB adicionais por mês, além de dados iniciais, logs, sessões e variação por número de dispositivos. Meça semanalmente pg_database_size e as maiores tabelas. Investigue o crescimento antes de 70% de disco.
- As seis fotos ficam com a versão do servidor em public/images, cerca de 432 KiB em disco. O conjunto public ocupa aproximadamente 5,1 MiB com vídeos e HTML. Sirva com compressão, cache de estáticos revalidado ao mudar a versão e sem cache de API. Uma simulação de 10 mil acessos frios de 5 MiB soma cerca de 49 GiB de saída no host. Não é tráfego de Storage do Supabase. Fontes e Tailwind ainda usam hosts externos.
- Monitore /api/health, catálogo, exceções 5xx, latência, CPU, RAM, pool, idade do evento pendente, leases vencidos, inscrições expiradas e último backup. Metas iniciais de alerta são duas falhas de saúde consecutivas, fila sem progresso por 2 minutos e uso de memória acima de 80% por 5 minutos. Simule um incidente para verificar quem recebe o alerta. Nunca publique logs de cabeçalhos, corpos, URLs com tokens ou dados pessoais. DigitalOcean lista métricas e alertas gratuitos e logs e traces a US$ 0,50 por GB. Sem retenção remota contratada, use rotação local com acesso restrito.
- Recalcule após o primeiro ensaio na região escolhida. Backups, egress, logs, crescimento do banco, mensagens WhatsApp, adquirência, domínio e manutenção podem mudar o total. Não há valor fixo de WhatsApp nesta estimativa. O canal deve permanecer desativado até validar política e preço aplicáveis.

## Referências oficiais consultadas
- https://github.com/pricing
- https://docs.github.com/en/site-policy/github-terms/github-terms-of-service
- https://supabase.com/pricing
- https://supabase.com/terms
- https://supabase.com/docs/guides/database/connecting-to-postgres
- https://supabase.com/docs/guides/platform/compute-and-disk
- https://supabase.com/docs/guides/platform/backups
- https://vercel.com/legal/terms
- https://vercel.com/docs/functions/limitations
- https://vercel.com/docs/plans/pro
- https://render.com/pricing
- https://render.com/terms
- https://render.com/docs/free
- https://www.digitalocean.com/pricing/droplets
- https://www.digitalocean.com/pricing/backups
- https://www.digitalocean.com/legal/terms-of-service-agreement
- https://www.digitalocean.com/products/monitoring
- https://www.cloudflare.com/products/registrar
- https://railway.com/pricing
- https://railway.com/legal/terms
- https://docs.railway.com/reference/pricing/plans
- https://business.whatsapp.com/policy
- https://www.bcb.gov.br/estabilidadefinanceira/pix
