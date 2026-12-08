-- Migration 024: decisoes do hbbs (Portao Optare, rota /api/integracao/v1/decisoes).
-- Para cada tentativa de conexao o hbbs registra se PERMITIRIA, BARRARIA ou BARROU.
--   Fase 1 (hoje): modo de OBSERVACAO. BARRARIA = o hbbs registrou que barraria, mas DEIXOU PASSAR.
--   BARRADO so existe na fase 2 (desligada). `blocked` so e true para BARRADO.
-- Chave = `id` do Portao (INSERT idempotente). Cursor em integration_cursors ('portao-decisoes').
-- `verdict` NAO tem CHECK de proposito: um veredito novo do Portao nao pode travar o cursor.
-- Retencao: /api/logs/cleanup (RUSTDESK_RETENTION_DAYS, 365 dias).
CREATE TABLE IF NOT EXISTS optsislog.rustdesk_decisions (
  portao_id BIGINT PRIMARY KEY,
  decided_at TIMESTAMPTZ NOT NULL,         -- quando (UTC)
  verdict TEXT NOT NULL,                   -- PERMITIDO | BARRARIA | BARRADO
  blocked BOOLEAN NOT NULL DEFAULT false,
  kind TEXT,                               -- punch (direta) | relay (pelo rele)
  machine_id TEXT,                         -- maquina de destino (ID RustDesk)
  machine_name TEXT,                       -- nome catalogado (ou o proprio ID)
  origin TEXT,                             -- ip:porta de quem pediu, como veio
  origin_ip TEXT,                          -- so o IP (para agrupar)
  person TEXT,                             -- funcionario; NULL = token nao reconhecido
  reason TEXT,                             -- motivo (ex.: "sem permissao para a maquina")
  collected_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_rustdesk_decisions_at ON optsislog.rustdesk_decisions (decided_at DESC);
CREATE INDEX IF NOT EXISTS idx_rustdesk_decisions_machine ON optsislog.rustdesk_decisions (machine_id, decided_at DESC);
