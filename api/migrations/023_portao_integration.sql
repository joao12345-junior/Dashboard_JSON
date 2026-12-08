-- Migration 023: integracao Portao Optare -> LogDash.
--   integration_cursors: ultimo `id` lido de cada rota do Portao (cursor persistente).
--                        Gravado NA MESMA TRANSACAO dos dados: se o lote nao foi gravado,
--                        o cursor nao avanca e o proximo ciclo le de novo.
--   app_logs.source_key: chave de origem ("portao:<id>") para o INSERT ser idempotente.
--                        Logs de outras origens ficam com NULL (NULLs nao colidem no indice unico).
-- Os avisos de acesso do Portao reutilizam rustdesk_audit_raw (dedup por line_hash) e o cursor
-- fica em rustdesk_file_state com file_name = 'portao:avisos' (read_offset = ultimo id).
CREATE TABLE IF NOT EXISTS optsislog.integration_cursors (
  source TEXT PRIMARY KEY,
  last_id BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE optsislog.app_logs ADD COLUMN IF NOT EXISTS source_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ux_app_logs_source_key ON optsislog.app_logs (source_key);
