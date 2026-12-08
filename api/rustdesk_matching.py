# api/rustdesk_matching.py
"""
Regra PURA (sem banco, sem HTTP) que casa uma decisao do hbbs (Portao, rota /decisoes) com a
sessao que ela gerou (aviso `conn_open` da maquina de destino).

Medido pelo Portao em 08/12/2026, em 6 pares limpos (mesma maquina e mesmo IP de origem sem a
porta): o `conn_open` chega de 0,23 a 0,36 s DEPOIS da decisao. Regra combinada: a decisao casa
com o PRIMEIRO `conn_open` da mesma maquina e do mesmo IP entre 0 e +5 s depois dela. Janelas
maiores casam sessoes antigas do mesmo IP (o Portao viu de -277 s a +155 s, que eram outras).

Dois ajustes do LogDash:
  * o receptor antigo grava a hora em SEGUNDOS inteiros (avisos.jsonl sem fracao), entao a
    sessao pode aparecer ate 1 s ANTES da decisao: a janela comeca em -1 s;
  * para essa folga nao deixar uma decisao "roubar" a sessao da decisao anterior, cada sessao
    casa com no maximo UMA decisao, e as decisoes sao processadas em ordem de tempo.

Quem le o banco e monta estas entradas e o Repository (rustdesk_queries.py).
"""
from __future__ import annotations

from bisect import bisect_left
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Hashable, Iterable, Optional

#: Ate quanto tempo DEPOIS da decisao o `conn_open` ainda conta (regra do Portao).
WINDOW_AFTER = timedelta(seconds=5)
#: Folga para tras: a hora do receptor antigo e truncada no segundo.
TRUNCATION_TOLERANCE = timedelta(seconds=1)
#: Folga ao buscar no banco, para os vizinhos que disputam a mesma sessao entrarem na conta.
MATCH_MARGIN = WINDOW_AFTER + TRUNCATION_TOLERANCE


@dataclass(frozen=True, slots=True)
class DecisionPoint:
    """O que a regra precisa de uma decisao do hbbs."""

    id: int
    machine_id: Optional[str]
    origin_ip: Optional[str]
    decided_at: datetime


@dataclass(frozen=True, slots=True)
class SessionPoint:
    """O que a regra precisa de uma sessao. `key` identifica a sessao para quem chamou."""

    key: Hashable
    machine_id: Optional[str]
    peer_ip: Optional[str]
    started_at: datetime


def normalize_ip(ip: Optional[str]) -> Optional[str]:
    """IPv4 mapeado em IPv6 ("::ffff:1.2.3.4") vira "1.2.3.4"; vazio vira None."""
    if not ip:
        return None
    text = ip.strip().lower()
    if text.startswith("::ffff:"):
        text = text[len("::ffff:"):]
    return text or None


def match_decisions(
    decisions: Iterable[DecisionPoint], sessions: Iterable[SessionPoint]
) -> dict[int, Hashable]:
    """
    Devolve {id da decisao: key da sessao casada}. Decisao sem maquina ou sem IP nao casa
    (sem os dois, qualquer sessao proxima seria chute).
    """
    by_target: dict[tuple[str, str], list[SessionPoint]] = {}
    for s in sessions:
        ip = normalize_ip(s.peer_ip)
        if s.machine_id and ip:
            by_target.setdefault((s.machine_id, ip), []).append(s)
    starts: dict[tuple[str, str], list[datetime]] = {}
    for target, bucket in by_target.items():
        bucket.sort(key=lambda s: s.started_at)
        starts[target] = [s.started_at for s in bucket]

    taken: set[Hashable] = set()
    matches: dict[int, Hashable] = {}
    for d in sorted(decisions, key=lambda d: (d.decided_at, d.id)):
        ip = normalize_ip(d.origin_ip)
        if not d.machine_id or not ip:
            continue
        target = (d.machine_id, ip)
        bucket = by_target.get(target)
        if not bucket:
            continue
        upper = d.decided_at + WINDOW_AFTER
        # Primeira sessao a partir de (decisao - 1 s), pulando as que ja casaram.
        for s in bucket[bisect_left(starts[target], d.decided_at - TRUNCATION_TOLERANCE):]:
            if s.started_at > upper:
                break
            if s.key in taken:
                continue
            matches[d.id] = s.key
            taken.add(s.key)
            break
    return matches
