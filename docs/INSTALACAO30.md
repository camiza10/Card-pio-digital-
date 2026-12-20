# Instalação controlada • Missão 30

Uma única pizzaria. Não alterar os arquivos em supabase/migrations. Use só um instalador em série. Não iniciar o servidor conectado ao projeto remoto enquanto a loja, os usuários e os segredos não forem isolados dos valores de demonstração.

## Antes de escrever

- Confirmar o identificador, a organização, o plano e a região. Verificar ausência de relações, funções e tipos em public, dados de Auth, objetos de Storage e migrations do aplicativo. Guardar inventário, privilégios, extensões e hashes da base. Se houver dados, parar e exigir backup integral validado. Um inventário vazio não substitui uma cópia de dados.
- Simular em cluster descartável com auth, pgcrypto em extensions e grants automáticos para os papéis web. Rodar testes de RLS e de permissões. Simular cópia e restauração com dados sintéticos em outra base. Não fazer testes destrutivos no destino.
- Fechar a aplicação, desligar WhatsApp, marketing, integrações financeiras e quaisquer disparos. Não publicar o endpoint de PostgreSQL ou chaves administrativas em código de cliente.

## Execução

O comando `node scripts/controlledMigration.mjs NOME_COMPLETO.sql` emite no stdout o corpo SQL de uma única etapa para executor que fornece transação, como o aplicador de migrations do Supabase. O código local db:install usa o mesmo corpo entre BEGIN e COMMIT. O arquivo de origem permanece intacto. Os controles adicionais limitam permissões herdadas em objetos novos e fecham ambas as assinaturas da função de criar venda. Não alteram permissões padrão da organização ou do banco. Não enviar o SQL gerado para um console que execute instruções separadas sem transação.

Aplicar de 0001 a 0017 em ordem e registrar versão, nome, retorno, hash e hora de cada etapa. Antes de retomar uma sessão, conferir o histórico remoto e o último objeto confirmado. Não reexecutar a série em base ocupada. Ao final, conferir scripts/verify_staging_pg.sql, colunas da view de vitrine, snapshot, RLS de todas as tabelas, ausência de execução da RPC de pedidos por anon e authenticated e zero pedidos comerciais.

## Recuperação

1. Em qualquer erro, manter o aplicativo desconectado e preservar os logs privados. Esperar o resultado da transação atual. Identificar por list_migrations e catálogo quais etapas confirmaram. Não repetir um POST cujo resultado ainda é incerto.
2. Se a transação falhou e não foi registrada, corrigir a causa e simular a mesma etapa no laboratório antes de prosseguir. Se os catálogos e o histórico divergirem, interromper a escrita. Não apagar ou recriar public e não excluir dados.
3. Se for necessário voltar à situação inicial, conservar o destino isolado e encaminhar a recuperação em instância vazia separada, com autorização própria e sem gasto. Não existem vendas anteriores na instalação nova. Se forem detectados dados, seguir SUPABASE.md para cópia lógica cifrada de public e restauração em destino distinto. Conferir também Auth, Storage, políticas, fila e totais. Não ativar um worker sobre eventos restaurados sem conciliação.
4. Para reverter a aplicação, parar o ingresso, drenar processos, selecionar a revisão anterior compatível e validar login, catálogo, saúde e fila antes da troca. Não reescrever o Git. Toda liberação comercial exige decisão separada.
