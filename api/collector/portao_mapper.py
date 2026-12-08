# api/collector/portao_mapper.py
"""
Mapeadores PUROS (sem rede, sem banco) do Portao Optare para o modelo do LogDash.

  * `map_log`:   item de /logs   -> `PortaoLog` (vira uma linha de optsislog.app_logs);
  * `map_aviso`: item de /avisos -> `AuditEvent` (o MESMO tipo que o avisos.jsonl gera).

Para os avisos, em vez de duplicar as regras do RustDesk, monto uma linha no formato do
avisos.jsonl e passo pelo `parse_line` existente: um unico lugar sabe interpretar o `corpo`
(Single Responsibility). Se o formato do RustDesk mudar, so rustdesk_audit.py muda.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from typing import Any, Mapping, Optional

from .rustdesk_audit import AuditEvent, parse_line

#: Nome do programa nos Logs Gerais (app_logs.programa).
#: session_id e unsigned de 64 bits (ate ~1.8e19) e a coluna e numeric(20): acima disso o INSERT
#: falharia e, como o cursor so avanca junto com a gravacao, TRAVARIA o ciclo para sempre.
SESSION_ID_LIMIT = 10**20
PROGRAM_NAME = "Portão"
LOG_SOURCE = "portao-logs"
AVISOS_SOURCE = "portao:avisos"
DECISIONS_SOURCE = "portao-decisoes"
#: rustdesk_decisions.reason: texto livre do Portao, com teto.
REASON_MAX = 500
#: app_logs.classe e VARCHAR(100).
CLASS_MAX = 100

#: nivel do Portao -> app_logs.tipo ('debug' | 'info' | 'aviso' | 'erro').
LEVEL_TO_TYPE = {
    "trace": "debug",
    "debug": "debug",
    "information": "info",
    "warning": "aviso",
    "error": "erro",
    "critical": "erro",
}

#: tipo do aviso do Portao -> caminho que o receptor antigo gravava no avisos.jsonl.
TYPE_TO_PATH = {
    "conn_open": "/api/audit/conn",
    "conn_auth": "/api/audit/conn",
    "conn_close": "/api/audit/conn",
    "file": "/api/audit/file",
    "alarm": "/api/audit/alarm",
}
#: Nas conexoes, o `tipo` do Portao decide o `action` do corpo (new/close; auth = sem action).
TYPE_TO_ACTION = {"conn_open": "new", "conn_close": "close"}


@dataclass(frozen=True, slots=True)
class PortaoLog:
    """Um log do Portao pronto para app_logs."""

    portao_id: int
    occurred_at: datetime
    type: str
    class_name: str
    message: str
    details: Optional[str]

    @property
    def source_key(self) -> str:
        return f"portao:{self.portao_id}"


_FRACTION = re.compile(r"\.(\d+)")


def parse_utc(value: Any) -> Optional[datetime]:
    """ISO 8601 com `Z` (ou offset) -> datetime com fuso. None se invalido ou sem fuso."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    # .NET manda 7 digitos de fracao (".2270000Z"); o fromisoformat do Python < 3.11 so
    # aceita 3 ou 6. Normaliza para 6.
    text = _FRACTION.sub(lambda m: "." + m.group(1)[:6].ljust(6, "0"), text, count=1)
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed.astimezone(timezone.utc)


def _int(value: Any) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and value.strip().isdigit():
        return int(value)
    return None


def map_log(item: Mapping[str, Any]) -> Optional[PortaoLog]:
    """Item de /logs -> PortaoLog. None se faltar id ou data (nao da para deduplicar/ordenar)."""
    portao_id = _int(item.get("id"))
    occurred_at = parse_utc(item.get("quando"))
    if portao_id is None or occurred_at is None:
        return None
    level = str(item.get("nivel") or "").strip().lower()
    category = str(item.get("categoria") or "").strip()
    # Nome de classe longo: o final (a classe) importa mais que o namespace.
    class_name = category[-CLASS_MAX:] if category else "Portao"
    exception = item.get("excecao")
    return PortaoLog(
        portao_id=portao_id,
        occurred_at=occurred_at,
        type=LEVEL_TO_TYPE.get(level, "info"),
        class_name=class_name,
        message=str(item.get("mensagem") or ""),
        details=str(exception) if exception else None,
    )


def _body_of(item: Mapping[str, Any]) -> Optional[dict[str, Any]]:
    """`corpo` e o JSON bruto do RustDesk; aceita objeto ou texto JSON."""
    body = item.get("corpo")
    if isinstance(body, str):
        try:
            body = json.loads(body)
        except ValueError:
            return None
    return dict(body) if isinstance(body, Mapping) else None


def map_aviso(item: Mapping[str, Any]) -> Optional[AuditEvent]:
    """
    Item de /avisos -> AuditEvent, ou None (tipo desconhecido, corpo ilegivel, sem id/data).

    Os campos de primeiro nivel do Portao (maquinaId, conexao, quemId/quemNome) so completam
    o `corpo` quando ele nao os traz. O que o Portao sabe a mais (nome catalogado da maquina,
    funcionario vinculado) fica em `body["portao"]`, sem mudar o schema.
    """
    portao_id = _int(item.get("id"))
    received = parse_utc(item.get("recebidoEm"))
    tipo = str(item.get("tipo") or "")
    path = TYPE_TO_PATH.get(tipo)
    body = _body_of(item)
    if portao_id is None or received is None or path is None or body is None:
        return None

    if tipo in TYPE_TO_ACTION:
        body["action"] = TYPE_TO_ACTION[tipo]
    if item.get("maquinaId") and not body.get("id"):
        body["id"] = str(item["maquinaId"])
    if _int(item.get("conexao")) is not None and body.get("conn_id") is None:
        body["conn_id"] = _int(item["conexao"])
    if tipo == "conn_auth" and not body.get("peer") and item.get("quemId"):
        body["peer"] = [str(item["quemId"]), str(item.get("quemNome") or "")]

    # Linha no formato do avisos.jsonl. `portao_id` entra no hash: dois avisos identicos
    # do Portao (mesmo corpo e mesma hora) continuam sendo dois avisos.
    raw = json.dumps(
        {
            "portao_id": portao_id,
            "recebido_utc": received.isoformat(),
            "ip_origem": item.get("ip"),
            "caminho": path,
            "corpo": body,
        },
        ensure_ascii=False,
        sort_keys=True,
    )
    parsed = parse_line(raw)
    if not isinstance(parsed, AuditEvent):
        return None
    if parsed.session_id is not None and not 0 <= parsed.session_id < SESSION_ID_LIMIT:
        parsed = replace(parsed, session_id=None)
    extra = {
        "id": portao_id,
        "maquina": item.get("maquina"),
        "pessoa": item.get("pessoa"),
    }
    return replace(parsed, body={**parsed.body, "portao": extra})


@dataclass(frozen=True, slots=True)
class PortaoDecision:
    """Decisao do hbbs sobre uma tentativa de conexao (vai para rustdesk_decisions)."""

    portao_id: int
    decided_at: datetime
    #: PERMITIDO | BARRARIA | BARRADO (outro valor passa como veio, em maiusculas).
    verdict: str
    blocked: bool
    #: punch (direta) | relay (pelo rele) | None
    kind: Optional[str]
    machine_id: Optional[str]
    machine_name: Optional[str]
    #: ip:porta como veio, e so o IP (para agrupar).
    origin: Optional[str]
    origin_ip: Optional[str]
    person: Optional[str]
    reason: Optional[str]


def split_origin_ip(origin: Optional[str]) -> Optional[str]:
    """"187.39.119.215:51234" -> "187.39.119.215". Sem porta ou IPv6 puro: devolve como veio."""
    if not origin:
        return None
    text = origin.strip()
    if text.startswith("["):  # [::1]:123
        end = text.find("]")
        return text[1:end] if end > 0 else text
    head, sep, tail = text.rpartition(":")
    if sep and tail.isdigit() and ":" not in head:
        return head
    return text


def _text(value: Any, limit: Optional[int] = None) -> Optional[str]:
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    return text[:limit] if limit else text


def map_decision(item: Mapping[str, Any]) -> Optional[PortaoDecision]:
    """Item de /decisoes -> PortaoDecision. None se faltar id, data ou veredito."""
    portao_id = _int(item.get("id"))
    decided_at = parse_utc(item.get("quando"))
    verdict = _text(item.get("veredito"))
    if portao_id is None or decided_at is None or verdict is None:
        return None
    origin = _text(item.get("origem"))
    machine_id = _text(item.get("maquinaId"))
    return PortaoDecision(
        portao_id=portao_id,
        decided_at=decided_at,
        verdict=verdict.upper(),
        blocked=item.get("bloqueado") is True,
        kind=(_text(item.get("tipo")) or "").lower() or None,
        machine_id=machine_id,
        # Sem nome no catalogo o Portao manda o proprio ID; sem nada, cai no ID.
        machine_name=_text(item.get("maquina")) or machine_id,
        origin=origin,
        origin_ip=split_origin_ip(origin),
        person=_text(item.get("pessoa")),
        reason=_text(item.get("motivo"), REASON_MAX),
    )


@dataclass(frozen=True, slots=True)
class PortaoMachine:
    """Uma maquina do retrato /maquinas (vai para portao_machines)."""

    machine_id: str
    #: catalogada | dispositivo | vista (valor novo passa como veio, em minusculas).
    kind: Optional[str]
    name: Optional[str]
    computer: Optional[str]
    windows_user: Optional[str]
    ip: Optional[str]
    first_seen_at: Optional[datetime]
    #: relatoEm: ultimo sysinfo recebido pelo Portao. NAO e heartbeat.
    reported_at: Optional[datetime]
    disciplines: tuple[str, ...]
    open_connections: int
    person: Optional[str]
    #: ultimoContatoEm: heartbeat ou relato, o mais recente (ate ~35 s atrasado). Sem autenticacao.
    last_contact_at: Optional[datetime] = None
    os: Optional[str] = None
    version: Optional[str] = None
    memory: Optional[str] = None
    cpu: Optional[str] = None


def map_machine(item: Mapping[str, Any]) -> Optional[PortaoMachine]:
    """Item de /maquinas -> PortaoMachine. None sem `maquinaId`."""
    machine_id = _text(item.get("maquinaId"))
    if machine_id is None:
        return None
    raw_disciplines = item.get("disciplinas")
    disciplines = (
        tuple(t for t in (_text(d) for d in raw_disciplines) if t) if isinstance(raw_disciplines, list) else ()
    )
    return PortaoMachine(
        machine_id=machine_id,
        kind=(_text(item.get("tipo")) or "").lower() or None,
        name=_text(item.get("nome")),
        computer=_text(item.get("computador")),
        windows_user=_text(item.get("usuarioWindows")),
        ip=_text(item.get("ip")),
        first_seen_at=parse_utc(item.get("primeiraVezEm")),
        reported_at=parse_utc(item.get("relatoEm")),
        disciplines=disciplines,
        open_connections=max(_int(item.get("conexoesAbertas")) or 0, 0),
        person=_text(item.get("pessoa")),
        last_contact_at=parse_utc(item.get("ultimoContatoEm")),
        os=_text(item.get("sistemaOperacional")),
        version=_text(item.get("versaoRustDesk")),
        memory=_text(item.get("memoria")),
        cpu=_text(item.get("cpu")),
    )
