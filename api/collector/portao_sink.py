# api/collector/portao_sink.py
"""
Gravacao dos dados do Portao no PostgreSQL (portas de SAIDA + adaptadores):
  * logs     -> optsislog.app_logs;
  * decisoes -> optsislog.rustdesk_decisions;
  * maquinas -> optsislog.portao_machines (retrato completo: substitui a tabela, sem cursor).

Em UMA transacao: os dados (INSERT idempotente por chave) e o cursor da rota. O cursor so
avanca se os dados foram gravados; se cair no meio, o proximo ciclo le o mesmo trecho e a chave
unica evita duplicar. Os avisos nao usam este modulo: reutilizam o PostgresRustDeskSink.
"""
from __future__ import annotations

from datetime import datetime
from typing import Protocol, Sequence

from .portao_mapper import PROGRAM_NAME, PortaoDecision, PortaoLog, PortaoMachine


class PortaoLogSink(Protocol):
    def load_cursor(self, source: str) -> int: ...

    def save_logs(self, logs: Sequence[PortaoLog], source: str, cursor: int) -> int:
        """Grava e devolve quantos logs eram novos."""
        ...

    def close(self) -> None: ...


class PortaoDecisionSink(Protocol):
    def load_cursor(self, source: str) -> int: ...

    def save_decisions(self, decisions: Sequence[PortaoDecision], source: str, cursor: int) -> int:
        """Grava e devolve quantas decisoes eram novas."""
        ...

    def close(self) -> None: ...


class PortaoMachineSink(Protocol):
    def replace_machines(self, machines: Sequence[PortaoMachine], snapshot_at: datetime) -> int:
        """Troca o retrato inteiro numa transacao e devolve quantas maquinas gravou."""
        ...

    def close(self) -> None: ...


class _PostgresCursorStore:
    """
    Parte comum dos adaptadores: conexao PROPRIA (nao usa o pool do Flask), aberta sob demanda
    e descartada em erro, mais a leitura/gravacao do cursor em integration_cursors.
    """

    def __init__(self) -> None:
        from .db_config import connection_kwargs

        self._kwargs = connection_kwargs()
        self._conn = None

    def _cursor(self):
        import psycopg2

        if self._conn is None or self._conn.closed:
            self._conn = psycopg2.connect(**self._kwargs)
        return self._conn.cursor()

    def load_cursor(self, source: str) -> int:
        try:
            with self._cursor() as cur:
                cur.execute("SELECT last_id FROM optsislog.integration_cursors WHERE source = %s", (source,))
                row = cur.fetchone()
            self._conn.commit()
        except Exception:
            self.close()
            raise
        return 0 if row is None else int(row[0])

    @staticmethod
    def _save_cursor(cur, source: str, cursor: int) -> None:
        cur.execute(
            """
            INSERT INTO optsislog.integration_cursors (source, last_id, updated_at)
            VALUES (%s, %s, now())
            ON CONFLICT (source) DO UPDATE SET
                last_id = GREATEST(optsislog.integration_cursors.last_id, EXCLUDED.last_id),
                updated_at = now()
            """,
            (source, cursor),
        )

    def close(self) -> None:
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass
            self._conn = None


class PostgresPortaoLogSink(_PostgresCursorStore):
    def save_logs(self, logs: Sequence[PortaoLog], source: str, cursor: int) -> int:
        from psycopg2.extras import execute_values

        rows = [
            (l.class_name, PROGRAM_NAME, l.type, l.message, l.details, l.occurred_at, l.source_key)
            for l in logs
        ]
        try:
            with self._cursor() as cur:
                inserted = 0
                if rows:
                    returned = execute_values(
                        cur,
                        """
                        INSERT INTO optsislog.app_logs
                            (classe, programa, tipo, mensagem, detalhes, ocorrido_em, source_key)
                        VALUES %s
                        ON CONFLICT (source_key) DO NOTHING
                        RETURNING 1
                        """,
                        rows,
                        fetch=True,
                    )
                    inserted = len(returned)
                self._save_cursor(cur, source, cursor)
            self._conn.commit()
            return inserted
        except Exception:
            self.close()
            raise


class PostgresPortaoDecisionSink(_PostgresCursorStore):
    def save_decisions(self, decisions: Sequence[PortaoDecision], source: str, cursor: int) -> int:
        from psycopg2.extras import execute_values

        rows = [
            (
                d.portao_id, d.decided_at, d.verdict, d.blocked, d.kind, d.machine_id, d.machine_name,
                d.origin, d.origin_ip, d.person, d.reason,
            )
            for d in decisions
        ]
        try:
            with self._cursor() as cur:
                inserted = 0
                if rows:
                    returned = execute_values(
                        cur,
                        """
                        INSERT INTO optsislog.rustdesk_decisions
                            (portao_id, decided_at, verdict, blocked, kind, machine_id, machine_name,
                             origin, origin_ip, person, reason)
                        VALUES %s
                        ON CONFLICT (portao_id) DO NOTHING
                        RETURNING 1
                        """,
                        rows,
                        fetch=True,
                    )
                    inserted = len(returned)
                self._save_cursor(cur, source, cursor)
            self._conn.commit()
            return inserted
        except Exception:
            self.close()
            raise


class PostgresPortaoMachineSink(_PostgresCursorStore):
    def replace_machines(self, machines: Sequence[PortaoMachine], snapshot_at: datetime) -> int:
        from psycopg2.extras import execute_values

        rows = [
            (
                m.machine_id, m.kind, m.name, m.computer, m.windows_user, m.ip, m.first_seen_at,
                m.reported_at, list(m.disciplines), m.open_connections, m.person, snapshot_at,
                m.last_contact_at, m.os, m.version, m.memory, m.cpu,
            )
            for m in {m.machine_id: m for m in machines}.values()
        ]
        try:
            with self._cursor() as cur:
                # DELETE + INSERT na MESMA transacao: quem le nunca ve a tabela pela metade.
                cur.execute("DELETE FROM optsislog.portao_machines")
                if rows:
                    execute_values(
                        cur,
                        """
                        INSERT INTO optsislog.portao_machines
                            (machine_id, kind, name, computer, windows_user, ip, first_seen_at,
                             reported_at, disciplines, open_connections, person, snapshot_at,
                             last_contact_at, os, version, memory, cpu)
                        VALUES %s
                        """,
                        rows,
                        template="(%s,%s,%s,%s,%s,%s,%s,%s,%s::text[],%s,%s,%s,%s,%s,%s,%s,%s)",
                    )
            self._conn.commit()
            return len(rows)
        except Exception:
            self.close()
            raise
