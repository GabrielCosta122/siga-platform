# Sincronização financeira no Supabase

## Aplicação

1. Confirme que as migrations 001, 002, 003 e 004 já foram aplicadas.
2. Abra o SQL Editor do Supabase.
3. Execute o conteúdo de `supabase/sql/005_financial_sync_concurrency.sql` uma única vez. Não altere nem reaplique a 004.
4. Em um projeto descartável, execute `supabase/sql/tests/005_financial_sync_concurrency.sql`. O teste termina com rollback.
5. Reinicie o app, entre na conta e abra cada imóvel que contém dados financeiros locais.

Na primeira abertura após a migration, a ausência do marcador remoto autoriza uma importação local única baseada na revisão zero. Alterações usam uma fila persistente por usuário e imóvel. Cada envio exige a revisão lida, possui UUID idempotente e substitui o snapshot dentro da mesma transação que avança a revisão.

A 005 revoga o RPC antigo para `authenticated`. Portanto, versões do app anteriores a esta etapa deixam de gravar o Financeiro após a migration e devem ser atualizadas junto com o banco. Leituras continuam compatíveis.

## Dados sincronizados

- financiamentos;
- parcelas;
- compromissos financeiros;
- movimentações e pagamentos.

Cada tabela usa `property_id` e RLS baseada no proprietário do imóvel. O RPC substitui o snapshot financeiro inteiro dentro de uma única transação e incrementa a revisão do imóvel.

## Concorrência e recuperação

- snapshots com revisão antiga falham sem modificar tabelas ou marcador;
- retries repetem o mesmo UUID e não duplicam a revisão após resposta perdida;
- edições durante um envio formam a operação seguinte;
- falhas de rede usam backoff limitado a 30 segundos e retomam no evento `online`;
- conflitos mantêm a cópia local. O usuário pode exportá-la ou, com confirmação, baixar o backup e recuperar o servidor;
- não existe sobrescrita forçada nem mesclagem automática.

## Checkpoint manual

1. Faça backup do banco e confirme que 004 já consta no histórico operacional.
2. No SQL Editor, execute 005 inteira uma única vez. O resultado esperado é `Success. No rows returned`.
3. Em um projeto de teste com pelo menos dois usuários Auth, execute o teste 005 inteiro. Ele sempre termina com `ROLLBACK`.
4. Atualize o app imediatamente após a migration e entre com duas sessões do mesmo usuário/imóvel.
5. Edite na sessão A e aguarde `Financeiro sincronizado`. Edite a partir da revisão antiga na sessão B: ela deve mostrar conflito e preservar os dados locais.
6. Exporte o conflito; confirme que o JSON foi baixado. Depois escolha `Usar dados do servidor`, confirme e verifique os dados de A.
7. No DevTools, coloque a sessão offline, edite, confirme `Sincronização pendente`, volte online e aguarde a sincronização.
8. Durante uma pendência, recarregue a página; a operação deve continuar com o mesmo conteúdo, sem duplicar revisão.
9. Troque de imóvel ou saia durante um envio e confirme que a resposta antiga não altera o workspace seguinte.
10. Com o segundo usuário, tente consultar e gravar o UUID do imóvel do primeiro; RLS deve ocultar a leitura e negar a gravação.

## Limitações atuais

- não há realtime; outro dispositivo recebe as mudanças ao reabrir ou recarregar o imóvel;
- não há mesclagem de edições simultâneas; o segundo editor recebe conflito explícito;
- capítulos, documentos, patrimônio e manutenção continuam locais, embora seus identificadores relacionados sejam preservados no Financeiro;
- os tipos do banco são manuais até a geração oficial via Supabase CLI.
