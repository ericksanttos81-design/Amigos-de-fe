# Limpeza do histórico administrativo de compras

A limpeza oculta apenas as linhas aprovadas ou rejeitadas da tabela "Já processadas".
As compras originais continuam armazenadas, pois são usadas pelas filas e pelos registros financeiros.
Compras pendentes não são ocultadas.

- `PURCHASE_HISTORY_CLEANUP_INTERVAL_MINUTES`: `60` (padrão) ou `30`.
- `PURCHASE_HISTORY_RETENTION_DAYS`: idade mínima, em dias; padrão `30`, entre `1` e `3650`.
- `PURCHASE_HISTORY_CLEANUP_KEY`: chave opcional de pelo menos 32 caracteres para chamadas externas.
  Guarde-a como segredo no ambiente, nunca no código.

A idade considera a data da compra e, quando existir, a data de aprovação mais recente.
Para recusas antigas sem data da decisão, usa-se a data da compra. Datas inválidas são ignoradas.
Cada janela fixa de 30 ou 60 minutos processa no máximo 50 registros; repetir a chamada na
mesma janela recupera o mesmo lote, sem iniciar outro. O temporizador roda no servidor, não no navegador.

No Supabase, faça backup e aplique [a migração](supabase-limpeza-historico-compras.sql)
antes de implantar o servidor atualizado. A migração adiciona funções e uma tabela privada para
coordenar os lotes; ela não apaga compras nem lançamentos financeiros.

Para um agendador externo, envie `POST /api/admin/purchases/history/cleanup` com
`Authorization: Bearer <PURCHASE_HISTORY_CLEANUP_KEY>`, por HTTPS. Uma sessão ADM autenticada
também pode chamar a rota. O agendador deve registrar falhas e repetir chamadas quando o servidor
estiver indisponível; não há execução enquanto o serviço estiver totalmente parado.

Para testar, use dados de teste com compras antigas aprovadas, recusadas e pendentes. Configure o
intervalo em `30` ou `60`, reinicie o servidor e chame a rota autenticada ou aguarde o temporizador.
Confira que somente as processadas antigas sumiram da tabela, que as pendentes continuam e que saldo,
caixa e filas não mudaram. Uma chamada repetida na mesma janela não deve iniciar outro lote.
