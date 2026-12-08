# Integração Portão Optare → LogDash (08/12/2026)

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

## Arquivos
- `api/migrations/023_portao_integration.sql`: tabela `integration_cursors`; coluna `app_logs.source_key` + índice único.
- `api/collector/portao_source.py`: porta `PortaoApi`, adaptador `HttpPortaoApi`, `parse_page`, `PortaoError`.
- `api/collector/portao_mapper.py` (puro): `map_log`, `map_aviso`, `parse_utc`.
- `api/collector/portao_sink.py`: porta `PortaoLogSink`, adaptador `PostgresPortaoLogSink` (logs + cursor numa transação).
- `api/collector/portao_sync.py`: `PortaoLogsJob`, `PortaoAvisosJob`, thread e `start_from_env`.
- `api/collector/rustdesk_sync.py`: ganhou `SESSION_REBUILD_LOCK`.
- `api/collector/unifi_syslog.py`: inicia a thread do Portão (extra e isolada, como o RustDesk).
- `api/collector/test_portao.py`: 31 testes (mapeadores, API HTTP sem rede, os dois jobs: cursor, paginação, teto, falhas, sessões).
- **Nenhuma mudança no frontend**: os logs aparecem na lista de Logs Gerais e os avisos na página RustDesk com os componentes que já existem.

## Configuração (`api/.env` do 201)
```
PORTAO_API_KEY=<copiar de /etc/portao/logdash-api-key.txt, no VPS>
PORTAO_BASE_URL=https://portao.optare.com.br     # opcional (é o padrão)
PORTAO_SYNC_SECONDS=60                            # opcional (padrão 60, mínimo 30)
```
Sem `PORTAO_API_KEY` a integração fica **desligada** e o log diz isso (`integração com o Portão DESLIGADA`). O `.env` não vai para o git; **não cole a chave no chat**.

## Deploy no 201
1. Commit + push (você commita) e `update.ps1` (puxa o código; reinicia os serviços).
2. Aplicar a **migração 023** no banco (mesmo método da 022).
3. Adicionar `PORTAO_API_KEY` ao `api\.env` e reiniciar `LogDashSyslog`.
4. Conferir o log (a thread roda no `LogDashSyslog`, que escreve em `C:\Optare\LogDash\syslog-collector.log`):
   ```powershell
   Select-String -Path C:\Optare\LogDash\syslog-collector.log -Pattern "Portao|portao" | Select-Object -Last 15
   ```
   - `Integracao com o Portao ligada: https://portao.optare.com.br a cada 60 s.`
   - `Portao /logs ok: N item(ns), N novo(s).` e `Portao /avisos ok: ...`. Ciclo sem novidade **não escreve nada** (é a cada minuto).
   - `Portao /logs falhou ...: chave recusada (401)`: chave errada ou não copiada.
5. Na tela: Logs Gerais com o programa **Portão**; Acesso remoto > RustDesk com as sessões novas.

## Limites e riscos conhecidos (leia antes de confiar)
- **Nunca rodou contra o Portão real.** Os testes usam dados sintéticos montados a partir do contrato e de linhas reais do `avisos.jsonl`. O primeiro ciclo real é o teste de verdade.
- **Nome da lista em `/avisos` não confirmado.** O contrato diz "mesma resposta", então o parser espera `avisos`; aceita também `itens`/`items`. Se for outro nome, o log mostra as chaves recebidas.
- **`corpo` do Portão não conferido.** Supus o mesmo formato do `avisos.jsonl`. Pedi ao `tipo` que decida `new`/`close` e aos campos de primeiro nível que completem o que faltar, mas só uma amostra real confirma. **Se `conn_auth` vier com `corpo` diferente, as sessões do Portão aparecem sem "quem".**
- **Sem sysinfo no Portão.** `rustdesk_machines` (nome, usuário logado, SO) só é atualizada pelo SFTP. Uma máquina que migrou totalmente para o Portão **fica com o estado parado** e não aparece na aba Máquinas se nunca tiver passado pelo receptor antigo. O nome catalogado (`maquina`) está em `body.portao`, mas não alimenta `rustdesk_machines`. Decisão pendente.
- **Sem deduplicação entre fontes.** Se a mesma conexão chegar pelo receptor antigo **e** pelo Portão, ela entra duas vezes (os hashes das linhas são diferentes). Esperado só se uma máquina reportar aos dois servidores; confirmar com o lado do Portão.
- **`pessoa` não aparece na tela**: só no `body` do aviso. Mostrar "fulano (funcionário)" exige coluna nova e mudança na API/tela.
- **Logs só do Portão, e só o que o Portão grava**: erro de banco do Portão não aparece na rota (fica no `journalctl -u portao-api`).
- **`Pulse indisponível` repete a cada varredura** até o Charles liberar a chave separada do Portão no Pulse. Não deduplicamos na ingestão (perderia contagem real); considerar agrupar na tela (a lista de Logs Gerais já tem "agrupar repetidos").
- **Retenção dos logs: 14 dias** (regra geral de `app_logs`). O cursor não expira. Os avisos seguem os **365 dias** do RustDesk.
- **Gap se o cursor for perdido**: relê desde o `id` 0; o índice único evita duplicar, mas a leitura inteira pode ser grande (20 páginas por ciclo, o resto nos ciclos seguintes).

## O que precisa mudar do lado do Portão
1. **Uma amostra real de `/avisos`** (um `conn_open`, um `conn_auth` e um `alarm`) para eu confirmar o `corpo` e o nome da lista.
2. Confirmar **se uma máquina pode reportar ao receptor antigo e ao Portão ao mesmo tempo** (risco de duplicata).
3. Valor do **rate limit** da política "Agent" (hoje 1 chamada por rota por minuto, uma segunda só se houver `maisDisponivel`).
4. Se quiserem o estado das máquinas (sysinfo) no LogDash depois da migração: uma rota nova de máquinas, ou o LogDash segue lendo o sysinfo do receptor antigo.

## Verificação
- Python: `python -m unittest discover -s collector -t . -p "test_*.py"` dentro de `api/`: 132 testes OK em `collector/` (inclui os 31 novos). Os testes das rotas Flask não rodaram nesta máquina (sem Flask instalado); não foram tocados.
- Frontend não alterado.
- Não testado contra o banco real nem contra o Portão real.
