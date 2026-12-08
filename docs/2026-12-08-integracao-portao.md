# Integração Portão Optare → LogDash (08/12/2026)

> **Atualizações (08/12, tarde):** (1) terceira rota integrada, `/decisoes` (o que o hbbs permitiria, barraria ou barrou), com a aba **Decisões** em Acesso remoto > RustDesk; migração **024**. (2) Com dados reais do Portão (~15:50): aviso corrigido (a explicação "falsos positivos por causa do Pulse" estava errada), e a decisão agora aparece **embaixo da sessão que ela gerou**. Veja "Decisões do hbbs". (3) **Aba Arquivos** (avisos de transferência, já no banco desde 03/12) e **consumo de `/maquinas`** (migração **025**, aba Máquinas junta receptor antigo e Portão); pedido ao Portão para gravar último contato, sistema, versão e memória.

## O que é
O Portão Optare (ASP.NET, VPS Hostinger, `https://portao.optare.com.br`) passou a expor duas rotas de leitura para o LogDash. O LogDash agora as consome:

1. **Logs da aplicação do Portão** entram nos **Logs Gerais** (`app_logs`), com programa **"Portão"**.
2. **Avisos de acesso do RustDesk** (quem conectou em qual máquina) entram no **mesmo pipeline da auditoria do RustDesk** (`rustdesk_audit_raw` → `rustdesk_sessions`) e aparecem na página **Acesso remoto > RustDesk**.

Motivo da rota 2: o receptor antigo (`rustdesk-audit-receiver.py`, porta 21114, firewall só para o IP do escritório) não recebe os acessos de PCs fora do escritório. O Portão recebe por HTTPS 443, mas só de máquinas catalogadas, e as máquinas estão sendo migradas aos poucos. **Durante a transição as duas fontes rodam juntas**: a leitura do `avisos.jsonl` por SFTP (doc de 27/11) continua igual e não deve ser desligada até confirmarem que todas as máquinas migraram.

## Contrato do Portão (resumo; o completo está no repo do Portão: `documentacao/25-api-avisos-logdash.md`)
- `GET /api/integracao/v1/logs?apos=<id>&limite=<n>` e `GET /api/integracao/v1/avisos?apos=<id>&limite=<n>`.
- Header `X-Api-Key`. Sem chave ou chave errada: **401**. Rate limit no Portão (valor desconhecido): polling a cada 30–60 s, sem rajada.
- Resposta: lista + `proximo` (cursor) + `maisDisponivel`. Ordem crescente de `id`; `limite` de 1 a 1000.
- `/logs`: `id`, `quando` (UTC), `nivel`, `categoria`, `evento`, `mensagem` (≤ 2000), `excecao` (≤ 4000).
- `/avisos`: `id`, `recebidoEm` (UTC), `tipo` (`conn_open`, `conn_auth`, `conn_close`, `file`, `alarm`), `maquinaId`, `maquina`, `conexao`, `ip`, `quemId`, `quemNome`, `pessoa`, `corpo` (JSON bruto do RustDesk).

## Desenho (padrões usados — você está estudando, então fica o nome de cada um)
- **Ports and Adapters / Arquitetura Hexagonal** (Alistair Cockburn): o núcleo não sabe que existe HTTP nem PostgreSQL.
  - Porta de entrada `PortaoApi` (`portao_source.py`) → adaptador `HttpPortaoApi` (HTTPS com `requests`).
  - Porta de saída `PortaoLogSink` (`portao_sink.py`) → adaptador `PostgresPortaoLogSink`. Os avisos reaproveitam a porta `RustDeskSink` que já existia.
  - Nos testes entram um Portão de mentira e bancos em memória: nenhum teste usa rede ou banco.
- **Mapeadores puros** (`portao_mapper.py`): funções sem efeito colateral, fáceis de testar. É a camada "anticorrupção" (Domain-Driven Design): o formato do Portão (`nivel`, `quando`, `corpo`) é traduzido para o vocabulário do LogDash na borda, e o resto do sistema não conhece o formato do Portão.
- **Reuso em vez de cópia (DRY / responsabilidade única)**: `map_aviso` não interpreta o `corpo` do RustDesk. Ele monta uma linha no formato do `avisos.jsonl` e entrega ao `parse_line` existente. Só `rustdesk_audit.py` sabe ler esse formato.
- **Idempotência + cursor transacional** (o que o Portão pediu): dados e cursor são gravados **na mesma transação**. Se o lote não foi gravado, o cursor não avança e o próximo ciclo relê o trecho. Se o cursor for perdido, o INSERT idempotente (chave única) evita duplicar.
- **Clean Architecture** (Robert C. Martin): a regra de dependência aponta para dentro. `portao_sync.py` (casos de uso) depende das portas; adaptadores dependem das portas, nunca o contrário.

## Como cada coisa é mapeada

### Logs → `optsislog.app_logs`
| Portão | `app_logs` |
|---|---|
| `id` | `source_key` = `portao:<id>` (índice único → INSERT idempotente) |
| `quando` | `ocorrido_em` (UTC; aceita fração de 7 dígitos do .NET) |
| `nivel` | `tipo`: `Error`/`Critical` → `erro`; `Warning` → `aviso`; `Information` → `info`; `Debug`/`Trace` → `debug`; desconhecido → `info` |
| `categoria` | `classe` (coluna é `VARCHAR(100)`: se passar, **guarda o final**, onde está o nome da classe) |
| `mensagem` | `mensagem` |
| `excecao` | `detalhes` |
| (fixo) | `programa` = `Portão` |

O mapeamento de criticidade sugerido pelo Portão (Error/Critical = alta, Warning = média, Information = baixa) corresponde aos tipos acima. O programa "Portão" aparece sozinho na lista de programas (o registro de programas lê `app_logs.programa`) e segue as regras de retenção dos Logs Gerais (14 dias).

### Avisos → pipeline do RustDesk
- `conn_open` / `conn_close`: o **`tipo` do Portão decide o `action`** (`new` / `close`), mesmo que o `corpo` não traga. `conn_auth`: sem `action` (é assim que o `parse_line` reconhece o auth).
- Os campos de primeiro nível (`maquinaId`, `conexao`, `quemId`/`quemNome`) só **completam** o `corpo` quando ele não os traz.
- O que o Portão sabe a mais (id do aviso, nome catalogado da máquina, funcionário vinculado = `pessoa`) fica em `body.portao` do JSONB, **sem mudar o schema**. Ainda não aparece na tela.
- A chave de deduplicação (`line_hash`) é o SHA-256 da linha montada, que inclui o `id` do Portão: dois avisos idênticos do Portão continuam sendo dois avisos.
- Aviso com tipo desconhecido, `corpo` ilegível, sem data ou sem id é **ignorado e contado** ("N ignorado(s)" no log).
- Depois de gravar avisos novos, as sessões dos últimos 7 dias são refeitas (como no job do SFTP). Um `Lock` (`SESSION_REBUILD_LOCK`) impede que as duas threads (SFTP e Portão) refaçam as sessões ao mesmo tempo.
- Cursor: `rustdesk_file_state`, `file_name = 'portao:avisos'`, `read_offset` = último `id`. Reaproveita a transação que já grava avisos + estado juntos.

## Regras do consumidor (como foram cumpridas)
| Regra do Portão | Onde |
|---|---|
| Cursor persistente por rota | logs: `integration_cursors` (`portao-logs`); avisos: `rustdesk_file_state` (`portao:avisos`) |
| INSERT idempotente | `app_logs.source_key` único; `rustdesk_audit_raw.line_hash` primário |
| `maisDisponivel` → chamar de novo na hora | laço em `portao_sync.py`, no máximo **20 páginas por ciclo** (teto contra laço infinito) |
| Portão fora do ar: tenta no ciclo seguinte, sem perder o cursor | erro vira log; cursor só muda junto com a gravação |
| Não derrubar o ingestor | thread própria, erro isolado por rota, `try/except` em `unifi_syslog.py` |
| Polling de 30 a 60 s | `PORTAO_SYNC_SECONDS`, padrão **60**, mínimo **30** |
| Chave nunca no frontend nem no git | só o backend chama; mensagens de erro **não incluem** a chave nem a URL |
| Não apagar a leitura do `avisos.jsonl` | intacta |

Proteções extras: o cursor **nunca anda para trás** (resposta estranha não causa releitura em massa); se o Portão disser "tem mais" sem o cursor avançar, o laço para; `PORTAO_BASE_URL` precisa ser `https://` (a chave viaja no header, nunca em HTTP puro).

## Decisões do hbbs (`/decisoes`, aba Decisões)

### O que é
Para cada tentativa de conexão, o hbbs (servidor de ID/rendezvous do RustDesk) registra uma decisão. **Fase 1 = modo de observação**: o RustDesk anota o que barraria, mas **deixa a conexão passar**. Só a fase 2 (desligada) barra de verdade.

`GET https://portao.optare.com.br/api/integracao/v1/decisoes?apos=<id>&limite=<n>`: mesma chave, mesmo cursor (`proximo`, `maisDisponivel`), limite 1–1000, política "Integration" (120/min por IP). Campos: `id`, `quando` (UTC), `veredito`, `bloqueado`, `tipo`, `maquinaId`, `maquina`, `origem`, `pessoa`, `motivo`. A primeira leitura (`apos=0`) traz o histórico (64 itens, desde 07/12).

### Regras de exibição (do Portão; respeitadas na tela)
1. `veredito` = `PERMITIDO` | `BARRARIA` | `BARRADO`. **`BARRARIA` aparece como "Seria barrado"** (cor de aviso, não de erro) e **"Barrado" só quando o veredito é `BARRADO`**. A tela **não olha o campo `bloqueado` sozinho** (`isRealBlock` usa o veredito), porque `bloqueado` só é true para `BARRADO`.
2. **O aviso da aba não explica causas.** Texto combinado com o Portão: "Modo de observação (fase 1): nada foi bloqueado. “Seria barrado” mostra o que o hbbs barraria com o bloqueio ligado." Ele mora em **um lugar só** (`DECISIONS_NOTICE` em `src/features/remote-access/rustdesk.ts`), para trocar quando a fase 2 for ligada. Proteção: se o período tiver algum `BARRADO`, a tela troca o aviso por "Há conexões barradas neste período" em vez de afirmar que nada foi bloqueado (`decisionsNotice`).
   - **Correção (08/12)**: antes o aviso dizia que muitos "seria barrado" eram falsos positivos por falta da chave do Pulse. Os dados reais **não sustentam isso**: só 5 de 64 apontam para o Pulse ou para o arquivo. O próprio Portão corrigiu a afirmação.
3. `tipo` = `punch` (conexão direta) ou `relay` (pelo relé). A tela **agrupa por (máquina de destino, IP de origem sem a porta, mesmo minuto)** e só escreve "Pelo relé" se vier um item `relay` (até 08/12 não veio nenhum). **Nenhuma linha é descartada** (o grupo guarda todas e mostra "×N").
4. `pessoa` pode ser `null` (token não reconhecido; é a maioria): a tela mostra o IP de origem e "pessoa não identificada". `maquina` vem do catálogo; sem catálogo vem o próprio ID. `pessoa` só vem preenchida se o aparelho de quem pediu estiver aprovado no Portão e vinculado a um funcionário.
5. `origem` é `ip:porta` IPv4 do **solicitante** (IP público de quem pediu, não da máquina de destino). Guardamos como veio (`origin`) e só o IP (`origin_ip`) para agrupar.
6. Cursor persistente, INSERT idempotente pelo `id` do Portão, 429 espera o ciclo, 401 é chave errada: igual às outras rotas.
7. **O motivo fica ao lado do horário** (coluna logo depois de "Quando"): parte dos motivos depende da época. Exemplo: parte dos "máquina fora do catálogo" é de 07/12, antes de as máquinas serem catalogadas. Por isso a tela **não** mostra contagem por motivo, que misturaria passado e presente.
8. Chips de veredito só aparecem quando há registro no período (ou estão selecionados): nada de "Barrado (0)" prometendo um caso que ainda não existe.

### Dados reais (Portão, 08/12 ~15:50)
- 64 decisões desde 07/12, **todas `BARRARIA` e `punch`**. Nenhum `PERMITIDO` (o hbbs registra o permitido do mesmo jeito; então nenhuma conexão teria sido permitida) e nenhum `relay`.
- Motivos: "sem login no rustdesk" 35, "maquina fora do catalogo" 23, "pulse sem resposta ha tempo demais" 4, "arquivo invalido" 1, "sem permissao para a maquina" 1. A tela mostra esses textos com acento (`reasonLabel`); motivo novo passa como veio.
- Exemplo com pessoa: id 61, 2026-12-08T17:40:45.567Z, máquina 28426763 (opt020), origem 189.4.123.204:8657, pessoa preenchida, motivo "sem permissao para a maquina".

### Decisão × sessão (o pedido "junto das sessões")
- **Medido pelo Portão** (6 pares limpos, mesma máquina e mesmo IP de origem sem a porta): o `conn_open` chega de **0,23 a 0,36 s depois** da decisão. **Regra**: a decisão casa com o **primeiro** `conn_open` da mesma máquina e do mesmo IP entre **0 e +5 s** depois dela. Janelas maiores casam sessões antigas do mesmo IP (o Portão viu de -277 s a +155 s, que eram outras sessões).
- **Ajustes do LogDash**: o receptor antigo grava a hora em **segundos inteiros**, então a sessão pode aparecer até 1 s *antes* da decisão: a janela começa em **-1 s**. Para essa folga não deixar uma decisão roubar a sessão da anterior, **cada sessão casa com uma decisão só**, e as decisões são processadas em ordem de tempo. IP `::ffff:x.x.x.x` é normalizado.
- **Onde fica**: `api/rustdesk_matching.py` (regra pura, testada com os tempos reais) e `rustdesk_queries._matches_in_range` (Repository: busca **todas** as sessões e decisões das máquinas da página, com 6 s de folga e sem os filtros da tela, para o par ser o mesmo nas duas abas). Sem a migração 024, a aba Sessões continua funcionando, só sem decisões.
- **Na tela**: na aba **Sessões**, embaixo da sessão casada: "Decisão do hbbs: Seria barrado · motivo · pedido por fulano". Na aba **Decisões**, coluna Conexão: "Sessão: Concluída" (ou o status). **"Sem sessão" só aparece para `BARRADO`** (na fase 2, Barrado sem `conn_open` depois é o bloqueio de verdade). Para "seria barrado" a falta de sessão não prova nada, então a tela não mostra.

### Como foi feito
- **Migração 024** (`rustdesk_decisions`): `portao_id` (chave), `decided_at`, `verdict`, `blocked`, `kind`, `machine_id`, `machine_name`, `origin`, `origin_ip`, `person`, `reason`. **`verdict` não tem CHECK de propósito**: um veredito novo do Portão não pode fazer o INSERT falhar e travar o cursor (o mesmo cuidado do `session_id`). Cursor em `integration_cursors` (`portao-decisoes`), na mesma transação.
- **Mapeador** `map_decision` (puro): veredito em maiúsculas (valor desconhecido passa como veio), `tipo` em minúsculas, motivo cortado em 500 caracteres, IP separado da porta (aceita IPv6), nome da máquina cai no ID.
- **Refatoração**: as três rotas usam o mesmo laço de paginação (`_drain`) e o mesmo desfecho de ciclo (`_run`). Antes eram dois laços copiados; o terceiro tornaria a duplicação um problema (DRY). O adaptador Postgres ganhou uma base comum (`_PostgresCursorStore`) para a conexão e o cursor.
- **API**: `GET /api/rustdesk/decisions?days=7&verdict=PERMITIDO|BARRARIA|BARRADO&machine=<id>&include_test=1` (com login). Devolve `decisions`, `counts` por veredito e `truncated` (limite 1000). SQL em `rustdesk_queries.list_decisions` (Repository), filtros por parâmetro (nunca por texto).
- **Contagem dos chips sem o próprio filtro** (defeito que já existia na aba Sessões): escolher um status/veredito zerava os outros chips e o "Todas". Agora a contagem usa o período, a máquina e o filtro de teste, mas não o status/veredito.
- **Retenção**: 365 dias, no `POST /api/logs/cleanup`. Cada grupo de tabelas só é limpo se a sua migração existe (022 = avisos/sessões; 024 = decisões): aplicar uma sem a outra não quebra a limpeza geral. A resposta do cleanup ganhou `rustdesk.decisions`.
- **Tela** (`RemoteAccessPage.tsx`, aba "Decisões" ao lado de Sessões, Alarmes e Máquinas): aviso de modo de observação, período (24 h a 90 dias), chips por veredito com contagem, lista agrupada (Quando · Decisão e motivo · Máquina de destino · Quem pediu · Conexão). Regras puras em `rustdesk.ts` (`groupDecisions`, `verdictLabel`, `verdictHint`, `kindLabel`, `reasonLabel`, `isRealBlock`, `decisionsNotice`, `visibleVerdicts`), testadas com vitest.

### Limites
- **Tela não conferida no navegador** (precisa de login e do banco com a migração 024). O mapeamento foi conferido com o exemplo real (id 61) e os tempos reais do Portão, em testes.
- **Casamento decisão × sessão: casos sem dados ainda.**
  - **Relé**: não veio nenhum `relay`. Não se sabe se o `conn_open` de uma conexão pelo relé chega em até 5 s nem se o IP que a máquina de destino vê é o de quem pediu. Se não for, conexões pelo relé ficam sem decisão na aba Sessões.
  - **Rede local**: se quem pede está na mesma rede da máquina, a máquina pode ver um IP interno (ex.: 192.168.x.x) enquanto o hbbs vê o IP público (186.216.246.90). Aí o IP não bate e a sessão fica sem decisão. Hipótese, conferir com dados.
  - **Atraso do receptor antigo**: o SFTP roda a cada 5 min (o Portão, a cada 1 min). Uma decisão recente pode ainda não ter a sessão no LogDash.
  - **Direta + relé da mesma tentativa**: com "uma sessão, uma decisão", a primeira decisão fica com a sessão; a segunda fica sem.
  - Decisões começaram em 07/12: sessões anteriores não têm decisão.
- O nome da lista na resposta de `/decisoes` supõe `decisoes` (o parser aceita `itens`/`items`). Se for outro, o log mostra as chaves recebidas.
- Quando a fase 2 for ligada: trocar `DECISIONS_NOTICE` em `rustdesk.ts`.

## Aviso de arquivo (`/api/audit/file`) e aba Arquivos
Visto no receptor antigo (máquina opt015, desde 03/12). Continua gravado em `rustdesk_audit_raw` com `kind = file`; o corpo é lido **na leitura** (sem migração), por `api/rustdesk_files.py` (regra pura). Formato:
- `corpo.id` = máquina acessada; `corpo.peer_id` = ID de quem acessou; `corpo.conn_id` liga ao resto da conexão.
- `corpo.type`: **0** = arquivos saindo da máquina acessada para quem acessou (caminhos são da máquina acessada); **1** = arquivos entrando nela (caminhos de quem acessou). Dedução pelos caminhos, conferir com mais casos.
- `corpo.info` é **JSON dentro de texto** (como no alarme): `files` = lista de `[caminho, bytes]`, `num` = quantidade, `ip` e `name` de quem acessou.
- `corpo.is_file` + `corpo.path`: num caso, `is_file = true`, `path` = destino do arquivo e `files = [["", bytes]]`.
- Os caminhos trazem nomes de clientes e projetos: tratar como dado sensível na tela.

Tela: aba **Arquivos** em Acesso remoto > RustDesk. Por aviso: Quando · Máquina acessada · Sentido ("Saiu da máquina" com destaque / "Entrou na máquina", quantidade e tamanho) · Quem transferiu (nome e IP vindos de `info`) · botão **Ver arquivos** (nomes e caminhos só aparecem ao abrir). API: `GET /api/rustdesk/files?days&machine&include_test` (com login, até 500), SQL em `rustdesk_queries.list_files`. Retenção: a da tabela bruta (365 dias). Limites: o sentido 0/1 foi deduzido pelos caminhos de 10 avisos de uma máquina só; o aviso não é casado com a sessão (só tem `conn_id`), e a tela não filtra por sentido.

## Consumo de `/maquinas` (migração 025)
- **Coletor**: `PortaoMachinesJob` lê o retrato (desde a 026, a cada ciclo de 1 min) e troca a tabela `portao_machines` inteira numa transação (DELETE + INSERT). **Retrato vazio não apaga** o que existe (resposta vazia por defeito apagaria a aba). Falha tenta de novo no ciclo seguinte. Porta própria `PortaoSnapshotApi` (Interface Segregation: quem pagina com cursor não precisa de `fetch_snapshot`).
- **Tabela separada** de `rustdesk_machines`: cada fonte guarda o seu; a junção é na leitura (`list_machines`). Sem a migração 025 a aba funciona como antes.
- **Tela (aba Máquinas)**: nome = receptor antigo → catálogo do Portão → computador → ID; embaixo, "Catalogada · Coringa" ou "Dispositivo de funcionário · dono: fulano". Sem sysinfo do receptor antigo, o usuário vem do Portão marcado "(relatado ao Portão)" com a hora do relato no título (pode estar desatualizado). **`relatoEm` nunca vira "online"**: sem sysinfo do receptor antigo, último sinal fica "desconhecido". Disciplina é só texto ("Coringa" não é reserva).
- **Campos novos (Portão, no ar desde 08/12 16:43; migração 026)**: `ultimoContatoEm` (o mais recente entre o último heartbeat e o último relato; até ~35 s atrasado), `sistemaOperacional`, `versaoRustDesk`, `memoria`, `cpu` (texto pode ter vírgula: lido pelo JSON). Hoje só as 8 máquinas que apontam para o Portão têm; opt015 e PC GAMER continuam no receptor antigo.
- **Leitura a cada ciclo de 1 min** (`MACHINES_EVERY` = 50 s, para um ciclo adiantado não pular). Pior caso de atraso ≈ 95 s.
- **Online** (`machineSignal` em `rustdesk.ts`): fica com o sinal **mais recente** entre o sysinfo do receptor antigo (online se ≤ 10 min) e o `ultimoContatoEm` do Portão (online se ≤ **3 min**, sugestão do Portão para não piscar). O título do "online" diz a fonte. **O heartbeat não tem autenticação**: online é informação de auditoria, não prova de identidade (está escrito no título).
- Sistema e versão: receptor antigo primeiro, senão Portão; memória e CPU no título da coluna Sistema.
- A aba funciona com 025 sem 026 (as colunas novas vêm `NULL`; a consulta confere a coluna em `information_schema`). O **coletor** precisa da 026 para gravar o retrato: sem ela, `/maquinas` falha no log.
- Nomes das máquinas nas abas Sessões, Alarmes e Decisões ainda vêm só do receptor antigo (Decisões tem o nome do próprio Portão); máquina só do Portão aparece pelo ID nas Sessões. Próximo passo se incomodar.

## ID 334075397 (pergunta do Portão, 08/12)
É a **opt015** (usuário `leonardo.beck`, Windows 11 Pro, RustDesk 1.5.3), reportando ao **receptor antigo** pelo IP do escritório; sysinfo recebido às 16:09:48 de 08/12. É acessada pelo ID 334944436 ("PC GAMER", IP externo 186.219.142.21), que não reporta a nenhum receptor do LogDash. Observação: no receptor antigo o sysinfo continua chegando ao longo do dia, ao contrário do que o Portão vê (uma vez, depois da senha).
- **Resposta do Portão (08/12 ~16:20)**: a opt015 é a máquina de uso exclusivo do Leonardo; o "PC GAMER" é o PC pessoal dele. Vai ser catalogada na disciplina **"Coringa"** e liberada só para ele, mas **não é reserva**: se a aba Máquinas um dia mostrar disciplinas, não deduzir "reserva" a partir de "Coringa". Até aplicarem o api-server do Portão nela, continua só no receptor antigo e fora de `/maquinas`. Quando o bloqueio (fase 2) existir, as decisões do PC GAMER vão aparecer como "sem login" (ele acessa sem login no RustDesk): esperado.
- **Heartbeat (correção do Portão)**: o Portão RECEBE `/api/heartbeat` (~15 s) das máquinas que apontam para ele; o que não existe é gravar a hora do último. O Portão responde `SYSINFO_UPDATED` ao sysinfo e só pede de novo se faltar (hipótese para a diferença com o receptor antigo, não confirmada). Decisão pendente do João: gravar `ultimoContatoEm` e os campos do sysinfo em `/maquinas`. Até lá: não usar `relatoEm` como online e não pedir esses campos.
- **Aviso de arquivo no Portão**: o parser deles lê `ip` no nível de cima, então a coluna `ip` desses avisos fica vazia no feed até corrigirem. O `corpo` vem inteiro: o LogDash deve ler `ip`/`name` de dentro de `info`.
- **Relé e rede local**: sem casos reais; nos 6 pares medidos o IP visto pela máquina de destino bateu com o IP público de origem.

## Organização da seção RustDesk (08/12, fim da tarde)
A antiga página "Acesso remoto > RustDesk" com abas internas virou uma **seção na barra lateral, como a Rede**: **RustDesk > Painel, Sessões, Decisões, Arquivos, Alarmes, Máquinas**, uma página para cada (`remote-dashboard`, `remote-sessions`, `remote-decisions`, `remote-files`, `remote-alarms`, `remote-machines` em `App.tsx`). Quem estava na página antiga ("remote-access" guardado na aba) cai no Painel.
- **Painel** (`RemoteDashboard.tsx`): cinco números clicáveis (sessões hoje, "seria barrado" em 7 dias com o aviso de observação, arquivos que saíram em 7 dias, alarmes em 30 dias, máquinas online) e duas listas (abertas agora, últimas sessões). As contas ficam em `remoteSummary` (`rustdesk.ts`, testado): sem dados de uma fonte o número mostra "—", não zero; máquina de teste fica fora; aberta há mais de 12 h não conta como "aberta agora". O Painel faz 5 consultas a cada 30 s (uma por subpágina).
- `RemoteAccessPage` virou a "casca" comum (título por subpágina, Recarregar, "Mostrar máquinas de teste" onde faz sentido); as listas continuam as mesmas.

## Arquivos
- `api/migrations/023_portao_integration.sql`: tabela `integration_cursors`; coluna `app_logs.source_key` + índice único.
- `api/migrations/024_rustdesk_decisions.sql`: tabela `rustdesk_decisions` (decisões do hbbs).
- `api/collector/portao_source.py`: porta `PortaoApi`, adaptador `HttpPortaoApi`, `parse_page`, `PortaoError`.
- `api/collector/portao_mapper.py` (puro): `map_log`, `map_aviso`, `parse_utc`.
- `api/collector/portao_sink.py`: portas `PortaoLogSink` e `PortaoDecisionSink`, adaptadores `PostgresPortaoLogSink` e `PostgresPortaoDecisionSink` (dados + cursor numa transação) sobre a base `_PostgresCursorStore`.
- `api/collector/portao_sync.py`: `PortaoLogsJob`, `PortaoAvisosJob`, `PortaoDecisionsJob`, laço comum `_drain`, thread e `start_from_env`.
- `api/collector/rustdesk_sync.py`: ganhou `SESSION_REBUILD_LOCK`.
- `api/collector/unifi_syslog.py`: inicia a thread do Portão (extra e isolada, como o RustDesk).
- `api/collector/test_portao.py`: 46 testes (mapeadores, API HTTP sem rede, os dois jobs: cursor, paginação, teto, falhas, sessões).
- `api/migrations/025_portao_machines.sql`: tabela `portao_machines` (retrato do Portão).
- `api/migrations/026_portao_machines_contact.sql`: último contato, sistema, versão, memória e CPU.
- `api/rustdesk_files.py` (regra pura do aviso de arquivo) e `api/test_rustdesk_files.py`.
- `api/rustdesk_matching.py` (regra pura decisão × sessão) e `api/test_rustdesk_matching.py` (tempos reais do Portão).
- `api/rustdesk_queries.py` (`list_decisions`, `parse_verdict`, `cleanup` com decisões, par decisão × sessão nas duas listas, contagem dos chips sem o próprio filtro), `api/routes/rustdesk.py` (`/api/rustdesk/decisions`), `api/test_rustdesk_queries.py`.
- `src/features/remote-access/` (`rustdesk.ts`, `rustdesk.test.ts`, `RemoteAccessPage.tsx`, `RemoteDashboard.tsx`), `src/App.tsx` e `src/components/Sidebar.tsx`: seção RustDesk com subpáginas.
- Logs e avisos do Portão **não** mudaram o frontend: aparecem na lista de Logs Gerais e nas abas já existentes.

## Configuração (`api/.env` do 201)
```
PORTAO_API_KEY=<copiar de /etc/portao/logdash-api-key.txt, no VPS>
PORTAO_BASE_URL=https://portao.optare.com.br     # opcional (é o padrão)
PORTAO_SYNC_SECONDS=60                            # opcional (padrão 60, mínimo 30)
```
Sem `PORTAO_API_KEY` a integração fica **desligada** e o log diz isso (`integração com o Portão DESLIGADA`). O `.env` não vai para o git; **não cole a chave no chat**.

## Deploy no 201
1. Commit + push (você commita) e `update.ps1` (puxa o código; reinicia os serviços).
2. Aplicar as migrações **023** (já aplicada), **024** (decisões), **025** e **026** (máquinas do Portão) no banco, no mesmo método da 022. Sem a 024 a aba Decisões mostra o aviso de configuração e a ingestão de decisões falha no log (as outras rotas seguem).
3. Adicionar `PORTAO_API_KEY` ao `api\.env` e reiniciar `LogDashSyslog`.
4. Conferir o log (a thread roda no `LogDashSyslog`, que escreve em `C:\Optare\LogDash\syslog-collector.log`):
   ```powershell
   Select-String -Path C:\Optare\LogDash\syslog-collector.log -Pattern "Portao|portao" | Select-Object -Last 15
   ```
   - `Integracao com o Portao ligada: https://portao.optare.com.br a cada 60 s.`
   - `Portao /logs ok: N item(ns), N novo(s).`, `Portao /avisos ok: ...`, `Portao /decisoes ok: ...` e, a cada minuto, `Portao /maquinas ok: N maquina(s) no retrato.` Ciclo sem novidade **não escreve nada** (é a cada minuto).
   - `Portao /logs falhou ...: chave recusada (401)`: chave errada ou não copiada.
5. Na tela: Logs Gerais com o programa **Portão**; Acesso remoto > RustDesk com as sessões novas e a aba **Decisões**.

## Limites e riscos conhecidos (leia antes de confiar)
- **Primeiros ciclos reais ainda não conferidos nesta doc.** Os testes usam o contrato, linhas reais do `avisos.jsonl` e os corpos reais enviados pelo Portão; o teste de verdade é o log do 201 (`Portao /avisos ok`) e a tela.
- **Formato do `/avisos` confirmado pelo Portão (08/12)**: a lista se chama `avisos` e o `corpo` é o JSON bruto do cliente RustDesk, **com as mesmas chaves do `avisos.jsonl`** (conferido contra `testdata/rustdesk_avisos_exemplo.jsonl`). Os corpos reais de `conn_open`, `conn_auth` e `conn_close` viraram o teste `AmostrasReaisTest`. **`alarm` e `file` ainda não têm amostra real** (não ocorreram em produção); o formato é o que o parser do Portão extrai.
- **Sem sysinfo no Portão.** `rustdesk_machines` (nome, usuário logado, SO) só é atualizada pelo SFTP. Uma máquina que migrou totalmente para o Portão **fica com o estado parado** e não aparece na aba Máquinas se nunca tiver passado pelo receptor antigo. O nome catalogado (`maquina`) está em `body.portao`, mas não alimenta `rustdesk_machines`. Decisão pendente.
- **Sem deduplicação entre fontes.** Segundo o Portão, cada máquina reporta só ao `api-server` configurado nela, então a mesma conexão não vai aos dois receptores. Exceção: durante a migração de uma máquina, **sessões diferentes** podem cair em receptores diferentes (aparecem como sessões separadas, o que é correto). O Portão só grava avisos de máquinas **catalogadas**. Por isso a leitura do `avisos.jsonl` **não** pode ser desligada.
- **`pessoa` não aparece na tela**: só no `body` do aviso. Mostrar "fulano (funcionário)" exige coluna nova e mudança na API/tela.
- **Logs só do Portão, e só o que o Portão grava**: erro de banco do Portão não aparece na rota (fica no `journalctl -u portao-api`).
- **`Pulse indisponível` repete a cada varredura** até o Charles liberar a chave separada do Portão no Pulse. Não deduplicamos na ingestão (perderia contagem real); considerar agrupar na tela (a lista de Logs Gerais já tem "agrupar repetidos").
- **Retenção dos logs: 14 dias** (regra geral de `app_logs`). O cursor não expira. Os avisos seguem os **365 dias** do RustDesk.
- **Gap se o cursor for perdido**: relê desde o `id` 0; o índice único evita duplicar, mas a leitura inteira pode ser grande (20 páginas por ciclo, o resto nos ciclos seguintes).

## Resposta do Portão (08/12/2026) e o que ficou decidido
- **`session_id` grande**: o cliente manda unsigned 64 bits (real: `13746200081681036215`). O parser em Python não perde dígitos, o banco é `numeric(20)` e a API devolve texto. **Proteção contra cursor travado**: se um `session_id` passar do que cabe em `numeric(20)` (≥ 10^20), vira `NULL` em vez de falhar o INSERT; sem isso, o mesmo lote falharia a cada minuto e o cursor nunca avançaria. Itens que o mapeador não entende são ignorados e contados, não travam o ciclo.
- **`nonce`** muda a cada aviso: não liga open/auth/close. A ligação já é por (máquina, `conn_id`, início); o `id` do Portão dá a idempotência.
- **`pessoa`** só vem preenchida se o aparelho de quem conectou estiver aprovado no Portão e vinculado a um funcionário.
- **Rate limit**: política "Agent" = **60 req/min por IP de origem** (janela fixa; acima disso, 429). Hoje o LogDash faz 2 chamadas por minuto (3 quando entrar a rota de máquinas), então sobra. Se o 201 sai pelo **mesmo IP público** que PCs com o agente do Portão, eles dividem os 60. 429 já é tratado: espera o ciclo seguinte.
- **Rota nova `GET /api/integracao/v1/maquinas`** (mesma chave): retrato completo, sem cursor (`geradoEm` + `maquinas[]` com `maquinaId`, `tipo` = `catalogada`/`dispositivo`/`vista`, `nome`, `computador`, `usuarioWindows`, `ip`, `primeiraVezEm`, `relatoEm`, `disciplinas`, `conexoesAbertas`, `pessoa`). **Ainda não consumida.** Veja a tabela abaixo.

### Aba Máquinas: o que a rota nova cobre
| Campo da aba (`rustdesk_machines`) | `/maquinas` do Portão | Observação |
|---|---|---|
| nome (`hostname`) | `nome` → `computador` → `maquinaId` | cobre |
| usuário logado (`username`) | `usuarioWindows` | pode estar desatualizado (o cliente só reenvia o sysinfo quando o servidor pede) |
| último usuário (`last_username`) | não tem | o LogDash precisaria guardar o anterior |
| IP (`source_ip`) | `ip` | cobre |
| sistema operacional (`os`) | **não tem** | o Portão não guarda |
| versão do RustDesk (`version`) | **não tem** | o Portão não guarda |
| memória / CPU / uuid | **não tem** | o Portão não guarda |
| último sysinfo (`last_sysinfo_at`) | `relatoEm` | é o último relato, **não** heartbeat: o cliente manda o sysinfo uma vez, depois da senha, e não repete. **Não usar para "online".** |
| online/offline | **não tem** | o heartbeat não é gravado com hora (o Portão vai verificar se recebe heartbeat) |
| tipo, dono, disciplinas | `tipo`, `pessoa`, `disciplinas` | **novo**: a aba hoje não tem onde mostrar |

Enquanto o Portão não tiver SO, versão e online/offline, o receptor antigo segue como fonte desses campos. **Limite**: máquinas fora do escritório reportam **só ao Portão**, então para elas SO e versão não vêm de nenhuma das duas fontes. Elas aparecem na aba Máquinas pelas sessões; a tela agora mostra usuário "—" e último sinal "desconhecido" (antes dizia "ninguém logado" e "sem sinal", o que era falso: o LogDash simplesmente não sabe). Decisão do João: quais desses a aba precisa (SO, versão e online/offline exigem migração e gravação no lado do Portão).

## O que precisa mudar do lado do Portão
(itens 1 a 3 do pedido original **respondidos em 08/12**; ver a seção acima)
- **Atendido em 08/12 16:43** (ver "Consumo de `/maquinas`"). Pedido original (decisão do João: sim): gravar e expor em `/maquinas` o `ultimoContatoEm` (hora do último heartbeat, que chega a cada ~15 s) e os campos do sysinfo (sistema, versão do RustDesk, memória). Regra proposta para "online": contato nos últimos **2 min**. Quando vier, a aba passa a usar isso para as máquinas que reportam só ao Portão.
1. Se a aba Máquinas precisar de **SO, versão do RustDesk ou online/offline**: o Portão precisa gravar esses campos (migração) e expô-los em `/maquinas`.
2. Amostras reais de **`alarm` e `file`** quando ocorrerem em produção.

## Verificação
- Python (`api/`): `python -m unittest discover -s collector -t . -p "test_*.py"` = 157 testes OK; `python -m unittest test_rustdesk_queries test_rustdesk_matching test_rustdesk_files` = 37 OK. Os testes de rota do Flask não rodam nesta máquina (sem Flask instalado).
- Frontend: `vitest` 131 testes OK, `tsc -b` e `eslint` (remote-access, Sidebar, App) sem erros.
- **Não testado** contra o banco real, contra o Portão real nem no navegador.
