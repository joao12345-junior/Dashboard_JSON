-- Migration 026: campos novos do retrato /maquinas do Portao (no ar desde 08/12/2026 16:43).
--   last_contact_at: ultimoContatoEm = o mais recente entre o ultimo /api/heartbeat e o ultimo
--                    relato. Pode estar ate ~35 s atrasado (o Portao grava no maximo 1x a cada 20 s).
--                    O heartbeat NAO tem autenticacao: "online" e informacao de auditoria, nao
--                    prova de que a maquina e quem diz ser.
--   os/version/memory/cpu: texto do sysinfo como o cliente mandou (cpu pode ter virgula).
ALTER TABLE optsislog.portao_machines ADD COLUMN IF NOT EXISTS last_contact_at TIMESTAMPTZ;
ALTER TABLE optsislog.portao_machines ADD COLUMN IF NOT EXISTS os TEXT;
ALTER TABLE optsislog.portao_machines ADD COLUMN IF NOT EXISTS version TEXT;
ALTER TABLE optsislog.portao_machines ADD COLUMN IF NOT EXISTS memory TEXT;
ALTER TABLE optsislog.portao_machines ADD COLUMN IF NOT EXISTS cpu TEXT;
