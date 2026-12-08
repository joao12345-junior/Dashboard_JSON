# api/collector/portao_sync.py
"""
Jobs periodicos da integracao com o Portao Optare: rodam numa thread DENTRO do servico
LogDashSyslog (como o sync de sites e a auditoria do RustDesk). A cada PORTAO_SYNC_SECONDS
(padrao 60), em ordem e isolados um do outro:

    1. logs do Portao   -> optsislog.app_logs (Logs Gerais, programa "Portão");
    2. avisos de acesso -> o mesmo pipeline do RustDesk (raw -> sessoes).

Regras do consumidor (combinadas com o Portao):
  - cursor persistente por rota, gravado junto com os dados; INSERT idempotente;
  - `maisDisponivel` verdadeiro: chama de novo na hora (ate MAX_PAGES por ciclo);
  - Portao fora do ar ou 401: so loga e espera o ciclo seguinte, sem perder o cursor;
  - falha numa rota nunca derruba a outra nem o servico.

Configuracao (api/.env):
    PORTAO_API_KEY         obrigatoria (sem ela o job fica DESLIGADO). Nunca vai ao frontend/git.
    PORTAO_BASE_URL        padrao https://portao.optare.com.br (precisa ser https)
    PORTAO_SYNC_SECONDS    padrao 60, minimo 30 (o Portao tem rate limit)
"""
from __future__ import annotations

import logging
import os
import threading
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Callable, Optional

from .portao_mapper import AVISOS_SOURCE, LOG_SOURCE, map_aviso, map_log
from .portao_sink import PortaoLogSink
from .portao_source import AVISOS_ROUTE, LOGS_ROUTE, PAGE_LIMIT, PortaoApi, PortaoError
from .rustdesk_audit import build_sessions
from .rustdesk_sink import RustDeskSink
from .rustdesk_source import FileState
from .rustdesk_sync import SESSION_REBUILD_LOCK, SESSION_WINDOW_DAYS

logger = logging.getLogger("portao_sync")

DEFAULT_INTERVAL_SECONDS = 60
MIN_INTERVAL_SECONDS = 30
DEFAULT_BASE_URL = "https://portao.optare.com.br"
#: Teto de paginas por ciclo: evita laco infinito se o Portao responder sempre "tem mais".
MAX_PAGES = 20


@dataclass(frozen=True, slots=True)
class PortaoCycleResult:
    route: str
    ok: bool
    fetched: int = 0
    inserted: int = 0
    skipped: int = 0
    sessions: int = 0
    error: Optional[str] = None


class PortaoLogsJob:
    """Logs do Portao -> app_logs. Nunca levanta excecao: devolve o resultado."""

    def __init__(self, api: PortaoApi, sink: PortaoLogSink) -> None:
        self._api = api
        self._sink = sink

    def run_once(self) -> PortaoCycleResult:
        fetched = inserted = skipped = 0
        try:
            after = self._sink.load_cursor(LOG_SOURCE)
            for _ in range(MAX_PAGES):
                page = self._api.fetch(LOGS_ROUTE, after, PAGE_LIMIT)
                logs = [m for m in (map_log(i) for i in page.items) if m is not None]
                skipped += len(page.items) - len(logs)
                inserted += self._sink.save_logs(logs, LOG_SOURCE, page.next_id)
                fetched += len(page.items)
                progressed = page.next_id > after
                after = page.next_id
                if not page.has_more or not progressed:
                    break
        except PortaoError as e:
            return PortaoCycleResult(LOGS_ROUTE, False, fetched, inserted, skipped, error=str(e))
        except Exception as e:
            return PortaoCycleResult(LOGS_ROUTE, False, fetched, inserted, skipped, error=f"{type(e).__name__}: {e}")
        return PortaoCycleResult(LOGS_ROUTE, True, fetched, inserted, skipped)


class PortaoAvisosJob:
    """
    Avisos de acesso do Portao -> pipeline do RustDesk. O cursor fica em rustdesk_file_state
    (file_name 'portao:avisos', read_offset = ultimo id): reaproveita a transacao que ja grava
    avisos + estado juntos, em vez de criar um segundo caminho de gravacao.
    """

    def __init__(
        self,
        api: PortaoApi,
        sink: RustDeskSink,
        *,
        now: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self._api = api
        self._sink = sink
        self._now = now

    def run_once(self) -> PortaoCycleResult:
        fetched = inserted = skipped = 0
        try:
            state = self._sink.load_state(AVISOS_SOURCE)
            after = 0 if state is None else state.offset
            for _ in range(MAX_PAGES):
                page = self._api.fetch(AVISOS_ROUTE, after, PAGE_LIMIT)
                events = [e for e in (map_aviso(i) for i in page.items) if e is not None]
                skipped += len(page.items) - len(events)
                inserted += self._sink.save_batch(events, [], AVISOS_SOURCE, FileState(page.next_id, None, 0))
                fetched += len(page.items)
                progressed = page.next_id > after
                after = page.next_id
                if not page.has_more or not progressed:
                    break
        except PortaoError as e:
            return PortaoCycleResult(AVISOS_ROUTE, False, fetched, inserted, skipped, error=str(e))
        except Exception as e:
            return PortaoCycleResult(AVISOS_ROUTE, False, fetched, inserted, skipped, error=f"{type(e).__name__}: {e}")

        sessions = 0
        if inserted:
            try:
                now = self._now()
                since = now - timedelta(days=SESSION_WINDOW_DAYS)
                with SESSION_REBUILD_LOCK:
                    rebuilt = build_sessions(self._sink.load_events(since), now)
                    self._sink.replace_sessions(since, rebuilt)
                sessions = len(rebuilt)
            except Exception as e:
                # Os avisos ja estao gravados: so as sessoes ficam para o proximo ciclo.
                return PortaoCycleResult(
                    AVISOS_ROUTE, False, fetched, inserted, skipped, error=f"sessoes: {type(e).__name__}: {e}"
                )
        return PortaoCycleResult(AVISOS_ROUTE, True, fetched, inserted, skipped, sessions)


def read_interval_seconds(raw: Optional[str]) -> float:
    if raw is None or not raw.strip():
        return float(DEFAULT_INTERVAL_SECONDS)
    try:
        return max(float(raw), float(MIN_INTERVAL_SECONDS))
    except ValueError:
        logger.warning("PORTAO_SYNC_SECONDS invalido (%r); usando %d.", raw, DEFAULT_INTERVAL_SECONDS)
        return float(DEFAULT_INTERVAL_SECONDS)


def _log_result(r: PortaoCycleResult) -> None:
    if r.ok:
        # Ciclo sem novidade e o normal (a cada minuto): so aparece no log se algo chegou.
        if r.fetched or r.skipped:
            logger.info(
                "Portao /%s ok: %d item(ns), %d novo(s)%s%s.",
                r.route, r.fetched, r.inserted,
                f", {r.sessions} sessao(oes)" if r.route == AVISOS_ROUTE else "",
                f", {r.skipped} ignorado(s)" if r.skipped else "",
            )
    else:
        logger.error("Portao /%s falhou (tenta de novo no proximo ciclo): %s", r.route, r.error)


def run_periodically(
    logs_job: PortaoLogsJob, avisos_job: PortaoAvisosJob, interval_seconds: float, stop: threading.Event
) -> None:
    """Um ciclo ao iniciar e depois a cada intervalo, ate `stop`. Cada rota isolada da outra."""
    while not stop.is_set():
        for job in (logs_job, avisos_job):
            if stop.is_set():
                break
            _log_result(job.run_once())
        stop.wait(interval_seconds)


def start_from_env(stop: threading.Event) -> Optional[threading.Thread]:
    """Monta os jobs a partir do api/.env e inicia a thread. Sem chave, nao inicia."""
    from .db_config import connection_kwargs

    connection_kwargs()  # carrega o api/.env
    api_key = os.getenv("PORTAO_API_KEY", "").strip()
    if not api_key:
        logger.info("PORTAO_API_KEY ausente no api/.env: integracao com o Portao DESLIGADA.")
        return None
    base_url = os.getenv("PORTAO_BASE_URL", DEFAULT_BASE_URL).strip() or DEFAULT_BASE_URL
    if not base_url.lower().startswith("https://"):
        # A chave viaja no header: nunca em HTTP puro.
        logger.error("PORTAO_BASE_URL precisa comecar com https://: integracao com o Portao DESLIGADA.")
        return None
    interval = read_interval_seconds(os.getenv("PORTAO_SYNC_SECONDS"))

    from .portao_sink import PostgresPortaoLogSink
    from .portao_source import HttpPortaoApi
    from .rustdesk_sink import PostgresRustDeskSink

    api = HttpPortaoApi(base_url, api_key)
    thread = threading.Thread(
        target=run_periodically,
        args=(PortaoLogsJob(api, PostgresPortaoLogSink()), PortaoAvisosJob(api, PostgresRustDeskSink()), interval, stop),
        name="portao-sync",
        daemon=True,
    )
    thread.start()
    logger.info("Integracao com o Portao ligada: %s a cada %.0f s.", base_url, interval)
    return thread
