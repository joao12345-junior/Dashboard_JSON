-- Migration 025: retrato das maquinas do Portao Optare (rota /api/integracao/v1/maquinas).
--   Retrato COMPLETO, sem cursor: o coletor substitui a tabela inteira a cada leitura (5 min).
--   Fica separado de rustdesk_machines (o sysinfo do receptor antigo): cada fonte com sua
--   tabela, e a aba Maquinas junta as duas na leitura.
--   O Portao NAO tem sistema, versao, memoria nem online/offline. `reported_at` (relatoEm) e o
--   ultimo sysinfo que o Portao recebeu, NAO heartbeat: nunca usar para "online".
--   `kind` sem CHECK de proposito (valor novo do Portao nao pode falhar a gravacao).
--   `disciplines` e so informacao: "Coringa" NAO quer dizer "maquina de reserva".
CREATE TABLE IF NOT EXISTS optsislog.portao_machines (
  machine_id TEXT PRIMARY KEY,             -- maquinaId (ID RustDesk)
  kind TEXT,                               -- catalogada | dispositivo | vista
  name TEXT,                               -- nome no catalogo
  computer TEXT,                           -- nome do computador relatado
  windows_user TEXT,                       -- usuarioWindows (pode estar desatualizado)
  ip TEXT,
  first_seen_at TIMESTAMPTZ,               -- primeiraVezEm
  reported_at TIMESTAMPTZ,                 -- relatoEm (ultimo sysinfo, nao heartbeat)
  disciplines TEXT[] NOT NULL DEFAULT '{}',
  open_connections INTEGER NOT NULL DEFAULT 0,  -- so vale para catalogadas
  person TEXT,                             -- dono (tipo dispositivo) ou NULL
  snapshot_at TIMESTAMPTZ NOT NULL         -- geradoEm do retrato
);
