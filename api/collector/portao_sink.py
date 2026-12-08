# api/collector/portao_sink.py
"""
Gravacao dos logs do Portao em optsislog.app_logs (porta de SAIDA + adaptador).

Em UMA transacao: os logs (INSERT idempotente por source_key) e o cursor da rota. O cursor so
avanca se os logs foram gravados; se cair no meio, o proximo ciclo le o mesmo trecho e o
source_key evita duplicar. Os avisos nao usam este modulo: reutilizam o PostgresRustDeskSink.
"""
from __future__ import annotations

from typing import Protocol, Sequence

from .portao_mapper import PROGRAM_NAME, PortaoLog


class PortaoLogSink(Protocol):
    def load_cursor(self, source: str) -> int: ...

    def save_logs(self, logs: Sequence[PortaoLog], source: str, cursor: int) -> int:
        """Grava e devolve quantos logs eram novos."""
        ...

    def close(self) -> None: ...


class PostgresPortaoLogSink:
    """Conexao PROPRIA (nao usa o pool do Flask), aberta sob demanda e descartada em erro."""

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
            self._conn.commit()
            return inserted
        except Exception:
            self.close()
            raise

    def close(self) -> None:
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass
            self._conn = None
