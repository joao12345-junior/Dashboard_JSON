# api/rustdesk_queries.py
"""
Consultas da auditoria do RustDesk (Repository Pattern): todo o SQL de leitura das
tabelas rustdesk_* (migracao 022) mora aqui; routes/rustdesk.py so' traduz HTTP.
Recebe cursor (RealDictCursor) e nao abre conexao: testavel sem banco.

Quem grava e' o coletor (collector/rustdesk_sync.py), a cada 5 min.
"""
from __future__ import annotations

from datetime import datetime
from typing import Any, Hashable, Optional

from rustdesk_files import parse_file_body
from rustdesk_matching import MATCH_MARGIN, DecisionPoint, SessionPoint, match_decisions

#: Retencao no banco do LogDash (o VPS guarda 52 semanas por conta propria).
RUSTDESK_RETENTION_DAYS = 365

DEFAULT_DAYS = 7
MAX_DAYS = 365
MAX_SESSIONS = 1000
MAX_DECISIONS = 1000
MAX_FILES = 500
#: Vereditos do hbbs (Portao). BARRARIA = registrou que barraria, mas DEIXOU PASSAR (fase 1).
DECISION_VERDICTS = ("PERMITIDO", "BARRARIA", "BARRADO")
SESSION_STATUSES = ("concluida", "aberta", "bloqueada", "tentativa")


class InvalidParameter(ValueError):
    """Parametro invalido (a rota responde 400)."""


def parse_days(raw: Optional[str], default: int = DEFAULT_DAYS) -> int:
    if raw is None or raw == "":
        return default
    try:
        days = int(raw)
    except ValueError:
        raise InvalidParameter("days deve ser um numero inteiro.")
    if days < 1 or days > MAX_DAYS:
        raise InvalidParameter(f"days deve estar entre 1 e {MAX_DAYS}.")
    return days


def parse_status(raw: Optional[str]) -> Optional[str]:
    if raw is None or raw == "":
        return None
    if raw not in SESSION_STATUSES:
        raise InvalidParameter(f"status deve ser um de: {', '.join(SESSION_STATUSES)}.")
    return raw


def parse_verdict(raw: Optional[str]) -> Optional[str]:
    if raw is None or raw == "":
        return None
    verdict = raw.strip().upper()
    if verdict not in DECISION_VERDICTS:
        raise InvalidParameter(f"verdict deve ser um de: {', '.join(DECISION_VERDICTS)}.")
    return verdict


def parse_flag(raw: Optional[str]) -> bool:
    return (raw or "").strip().lower() in ("1", "true", "sim", "yes")


def _iso(row: dict, *keys: str) -> None:
    for key in keys:
        if row.get(key) is not None:
            row[key] = row[key].isoformat()


def _session_id_as_text(row: dict) -> None:
    # numeric(20) nao cabe num Number do JavaScript sem perder digitos: vai como texto.
    if row.get("session_id") is not None:
        row["session_id"] = str(int(row["session_id"]))


def list_sessions(
    cur, *, days: int, status: Optional[str], machine_id: Optional[str], include_test: bool
) -> dict[str, Any]:
    """
    Sessoes dos ultimos `days` dias, da mais nova para a mais antiga, com o nome da
    maquina acessada e, quando quem acessou tambem e' uma maquina conhecida (o PC do
    tecnico com RustDesk), o nome dela. Devolve tambem a contagem por status.
    """
    # A contagem dos chips ignora o filtro de status: escolher "Bloqueada" nao pode zerar os outros.
    base = ["s.started_at >= now() - make_interval(days => %(days)s)"]
    params: dict[str, Any] = {"days": days, "limit": MAX_SESSIONS}
    if machine_id:
        base.append("s.machine_id = %(machine)s")
        params["machine"] = machine_id
    if not include_test:
        base.append("COALESCE(m.is_test, false) = false")
    where = list(base)
    if status:
        where.append("s.status = %(status)s")
        params["status"] = status
    where_sql = " AND ".join(where)
    count_sql = " AND ".join(base)
    cur.execute(
        f"""
        SELECT s.machine_id, m.hostname AS machine_name, COALESCE(m.is_test, false) AS machine_is_test,
               s.conn_id, s.started_at, s.authenticated_at, s.ended_at,
               s.peer_id, s.peer_name, s.peer_ip, p.hostname AS peer_hostname,
               s.primary_auth, s.conn_type, s.session_id, s.alarm_type, s.status
        FROM optsislog.rustdesk_sessions s
        LEFT JOIN optsislog.rustdesk_machines m ON m.machine_id = s.machine_id
        LEFT JOIN optsislog.rustdesk_machines p ON p.machine_id = s.peer_id
        WHERE {where_sql}
        ORDER BY s.started_at DESC, s.machine_id, s.conn_id
        LIMIT %(limit)s
        """,
        params,
    )
    sessions = cur.fetchall()

    cur.execute(
        f"""
        SELECT s.status, count(*) AS n
        FROM optsislog.rustdesk_sessions s
        LEFT JOIN optsislog.rustdesk_machines m ON m.machine_id = s.machine_id
        WHERE {count_sql}
        GROUP BY s.status
        """,
        params,
    )
    counts = {status: 0 for status in SESSION_STATUSES}
    for row in cur.fetchall():
        counts[row["status"]] = int(row["n"])

    _attach_decisions(cur, sessions)
    for row in sessions:
        _iso(row, "started_at", "authenticated_at", "ended_at")
        _session_id_as_text(row)
    return {"sessions": sessions, "counts": counts, "truncated": len(sessions) >= MAX_SESSIONS}


def list_alarms(cur, *, days: int, include_test: bool) -> list[dict[str, Any]]:
    """Alarmes de senha (forca bruta) dos ultimos `days` dias."""
    test_sql = "" if include_test else "AND COALESCE(m.is_test, false) = false"
    cur.execute(
        f"""
        SELECT r.received_at, r.machine_id, m.hostname AS machine_name, r.conn_id, r.alarm_type,
               r.peer_id, r.peer_name, r.peer_ip
        FROM optsislog.rustdesk_audit_raw r
        LEFT JOIN optsislog.rustdesk_machines m ON m.machine_id = r.machine_id
        WHERE r.kind = 'alarm' AND r.received_at >= now() - make_interval(days => %(days)s) {test_sql}
        ORDER BY r.received_at DESC
        LIMIT 500
        """,
        {"days": days},
    )
    rows = cur.fetchall()
    for row in rows:
        _iso(row, "received_at")
    return rows


def list_decisions(
    cur, *, days: int, verdict: Optional[str], machine_id: Optional[str], include_test: bool
) -> dict[str, Any]:
    """
    Decisoes do hbbs (Portao) dos ultimos `days` dias, da mais nova para a mais antiga, com a
    contagem por veredito. Fase 1 = observacao: BARRARIA nao bloqueou ninguem.
    O agrupamento por tentativa (maquina + origem + minuto) e' feito na tela.
    """
    # A contagem dos chips ignora o filtro de veredito (mesmo motivo das sessoes).
    base = ["d.decided_at >= now() - make_interval(days => %(days)s)"]
    params: dict[str, Any] = {"days": days, "limit": MAX_DECISIONS}
    if machine_id:
        base.append("d.machine_id = %(machine)s")
        params["machine"] = machine_id
    if not include_test:
        base.append("COALESCE(m.is_test, false) = false")
    where = list(base)
    if verdict:
        where.append("d.verdict = %(verdict)s")
        params["verdict"] = verdict
    where_sql = " AND ".join(where)
    count_sql = " AND ".join(base)
    cur.execute(
        f"""
        SELECT d.portao_id AS id, d.decided_at, d.verdict, d.blocked, d.kind, d.machine_id,
               COALESCE(d.machine_name, m.hostname) AS machine_name,
               COALESCE(m.is_test, false) AS machine_is_test,
               d.origin, d.origin_ip, d.person, d.reason
        FROM optsislog.rustdesk_decisions d
        LEFT JOIN optsislog.rustdesk_machines m ON m.machine_id = d.machine_id
        WHERE {where_sql}
        ORDER BY d.decided_at DESC, d.portao_id DESC
        LIMIT %(limit)s
        """,
        params,
    )
    decisions = cur.fetchall()

    cur.execute(
        f"""
        SELECT d.verdict, count(*) AS n
        FROM optsislog.rustdesk_decisions d
        LEFT JOIN optsislog.rustdesk_machines m ON m.machine_id = d.machine_id
        WHERE {count_sql}
        GROUP BY d.verdict
        """,
        params,
    )
    counts = {v: 0 for v in DECISION_VERDICTS}
    for row in cur.fetchall():
        counts[row["verdict"]] = int(row["n"])

    _attach_sessions(cur, decisions)
    for row in decisions:
        _iso(row, "decided_at")
    return {"decisions": decisions, "counts": counts, "truncated": len(decisions) >= MAX_DECISIONS}


SessionKey = tuple[str, int, datetime]


def _matches_in_range(
    cur, machines: list[str], start: datetime, end: datetime
) -> tuple[dict[int, Hashable], dict[SessionKey, dict], dict[int, dict]]:
    """
    Casa decisoes do hbbs e sessoes das `machines` no intervalo (com MATCH_MARGIN de folga),
    pela regra de rustdesk_matching. Busca TODAS as sessoes e decisoes do intervalo, sem os
    filtros da tela: assim o par e o mesmo na aba Sessoes e na aba Decisoes, com ou sem filtro.
    Devolve (casamentos, sessoes por chave, decisoes por id).
    """
    params = {"machines": machines, "start": start - MATCH_MARGIN, "end": end + MATCH_MARGIN}
    cur.execute(
        """
        SELECT machine_id, conn_id, started_at, peer_ip, status
        FROM optsislog.rustdesk_sessions
        WHERE machine_id = ANY(%(machines)s) AND started_at BETWEEN %(start)s AND %(end)s
        """,
        params,
    )
    sessions = {(r["machine_id"], r["conn_id"], r["started_at"]): r for r in cur.fetchall()}
    cur.execute(
        """
        SELECT portao_id AS id, decided_at, verdict, reason, person, kind, machine_id, origin_ip
        FROM optsislog.rustdesk_decisions
        WHERE machine_id = ANY(%(machines)s) AND decided_at BETWEEN %(start)s AND %(end)s
        """,
        params,
    )
    decisions = {int(r["id"]): r for r in cur.fetchall()}
    matches = match_decisions(
        [DecisionPoint(i, r["machine_id"], r["origin_ip"], r["decided_at"]) for i, r in decisions.items()],
        [SessionPoint(k, r["machine_id"], r["peer_ip"], r["started_at"]) for k, r in sessions.items()],
    )
    return matches, sessions, decisions


def _attach_decisions(cur, sessions: list[dict]) -> None:
    """Cada sessao ganha `decision` (a decisao do hbbs que casou) ou None. Sem a migracao 024: None."""
    for row in sessions:
        row["decision"] = None
    if not sessions or not _table_exists(cur, "optsislog.rustdesk_decisions"):
        return
    starts = [row["started_at"] for row in sessions]
    matches, _, decisions = _matches_in_range(
        cur, sorted({row["machine_id"] for row in sessions}), min(starts), max(starts)
    )
    by_session = {key: decision_id for decision_id, key in matches.items()}
    for row in sessions:
        decision_id = by_session.get((row["machine_id"], row["conn_id"], row["started_at"]))
        if decision_id is None:
            continue
        d = decisions[decision_id]
        row["decision"] = {
            "id": decision_id,
            "decided_at": d["decided_at"].isoformat(),
            "verdict": d["verdict"],
            "reason": d["reason"],
            "person": d["person"],
            "kind": d["kind"],
        }


def _attach_sessions(cur, decisions: list[dict]) -> None:
    """Cada decisao ganha `session` (a sessao que ela gerou) ou None."""
    for row in decisions:
        row["session"] = None
    with_machine = [row for row in decisions if row.get("machine_id")]
    if not with_machine:
        return
    times = [row["decided_at"] for row in with_machine]
    matches, sessions, _ = _matches_in_range(
        cur, sorted({row["machine_id"] for row in with_machine}), min(times), max(times)
    )
    for row in decisions:
        key = matches.get(int(row["id"]))
        if key is None:
            continue
        s = sessions[key]
        row["session"] = {"started_at": s["started_at"].isoformat(), "status": s["status"], "conn_id": s["conn_id"]}


def list_machines(cur) -> list[dict[str, Any]]:
    """
    Maquinas de qualquer fonte, com o resumo de uso em 30 dias:
      * rustdesk_machines: sysinfo do receptor antigo (usuario, sistema, versao, ultimo sinal);
      * portao_machines (migracao 025): retrato do Portao (nome, tipo, dono, disciplinas);
      * rustdesk_sessions: maquina acessada que nenhuma das duas conhece.
    Sem a migracao 025 as colunas portao_* vem NULL (a aba continua funcionando).
    """
    has_portao = _table_exists(cur, "optsislog.portao_machines")
    has_contact = has_portao and _column_exists(cur, "portao_machines", "last_contact_at")
    contact_cols = (
        """pm.last_contact_at AS portao_last_contact_at, pm.os AS portao_os, pm.version AS portao_version,
               pm.memory AS portao_memory, pm.cpu AS portao_cpu"""
        if has_contact
        else """NULL AS portao_last_contact_at, NULL AS portao_os, NULL AS portao_version,
               NULL AS portao_memory, NULL AS portao_cpu"""
    )
    if has_portao:
        portao_ids = "UNION SELECT machine_id FROM optsislog.portao_machines"
        portao_cols = f"""pm.kind AS portao_kind, pm.name AS portao_name, pm.computer AS portao_computer,
               pm.windows_user AS portao_windows_user, pm.person AS portao_person,
               pm.disciplines AS portao_disciplines, pm.reported_at AS portao_reported_at,
               {contact_cols}"""
        portao_join = "LEFT JOIN optsislog.portao_machines pm ON pm.machine_id = ids.machine_id"
        name_order = "COALESCE(m.hostname, pm.name, pm.computer, ids.machine_id)"
    else:
        portao_ids = ""
        portao_cols = f"""NULL AS portao_kind, NULL AS portao_name, NULL AS portao_computer,
               NULL AS portao_windows_user, NULL AS portao_person,
               NULL AS portao_disciplines, NULL AS portao_reported_at,
               {contact_cols}"""
        portao_join = ""
        name_order = "COALESCE(m.hostname, ids.machine_id)"
    cur.execute(
        f"""
        WITH ids AS (
            SELECT machine_id FROM optsislog.rustdesk_machines
            UNION
            SELECT DISTINCT machine_id FROM optsislog.rustdesk_sessions
            {portao_ids}
        ),
        usage AS (
            SELECT machine_id,
                   count(*) FILTER (WHERE started_at >= now() - interval '30 days') AS sessions_30d,
                   count(*) FILTER (WHERE status = 'bloqueada' AND started_at >= now() - interval '30 days')
                       AS blocked_30d,
                   max(started_at) AS last_session_at
            FROM optsislog.rustdesk_sessions
            GROUP BY machine_id
        )
        SELECT ids.machine_id, m.hostname, m.username, m.last_username, m.os, m.version,
               m.memory, m.source_ip, COALESCE(m.is_test, false) AS is_test,
               m.first_seen_at, m.last_sysinfo_at,
               COALESCE(u.sessions_30d, 0) AS sessions_30d, COALESCE(u.blocked_30d, 0) AS blocked_30d,
               u.last_session_at,
               {portao_cols}
        FROM ids
        LEFT JOIN optsislog.rustdesk_machines m ON m.machine_id = ids.machine_id
        LEFT JOIN usage u ON u.machine_id = ids.machine_id
        {portao_join}
        ORDER BY COALESCE(m.is_test, false), {name_order}
        """
    )
    rows = cur.fetchall()
    for row in rows:
        _iso(row, "first_seen_at", "last_sysinfo_at", "last_session_at", "portao_reported_at", "portao_last_contact_at")
        row["sessions_30d"] = int(row["sessions_30d"])
        row["blocked_30d"] = int(row["blocked_30d"])
        row["portao_disciplines"] = list(row.get("portao_disciplines") or [])
    return rows


def list_files(cur, *, days: int, machine_id: Optional[str], include_test: bool) -> dict[str, Any]:
    """
    Avisos de transferencia de arquivo dos ultimos `days` dias (mais novo primeiro). O corpo
    bruto e lido por rustdesk_files.parse_file_body; os caminhos vao inteiros (a tela recolhe).
    """
    has_portao = _table_exists(cur, "optsislog.portao_machines")
    where = ["r.kind = 'file'", "r.received_at >= now() - make_interval(days => %(days)s)"]
    params: dict[str, Any] = {"days": days, "limit": MAX_FILES}
    if machine_id:
        where.append("r.machine_id = %(machine)s")
        params["machine"] = machine_id
    if not include_test:
        where.append("COALESCE(m.is_test, false) = false")
    name_sql = "COALESCE(m.hostname, pm.name, pm.computer)" if has_portao else "m.hostname"
    portao_join = "LEFT JOIN optsislog.portao_machines pm ON pm.machine_id = r.machine_id" if has_portao else ""
    cur.execute(
        f"""
        SELECT r.received_at, r.machine_id, {name_sql} AS machine_name,
               COALESCE(m.is_test, false) AS machine_is_test, r.conn_id, r.body
        FROM optsislog.rustdesk_audit_raw r
        LEFT JOIN optsislog.rustdesk_machines m ON m.machine_id = r.machine_id
        {portao_join}
        WHERE {" AND ".join(where)}
        ORDER BY r.received_at DESC
        LIMIT %(limit)s
        """,
        params,
    )
    rows = cur.fetchall()
    files = []
    for row in rows:
        body = row.pop("body") or {}
        t = parse_file_body(body if isinstance(body, dict) else {})
        _iso(row, "received_at")
        files.append({
            **row,
            "direction": t.direction,
            "count": t.count,
            "total_bytes": t.total_bytes,
            "peer_id": t.peer_id,
            "peer_name": t.peer_name,
            "peer_ip": t.peer_ip,
            "items": [{"path": i.path, "bytes": i.bytes} for i in t.items],
        })
    return {"files": files, "truncated": len(rows) >= MAX_FILES}


def parse_test_flag_payload(body: Any) -> bool:
    if not isinstance(body, dict) or not isinstance(body.get("is_test"), bool):
        raise InvalidParameter("Corpo deve ser {\"is_test\": true|false}.")
    return body["is_test"]


def set_machine_test_flag(cur, machine_id: str, is_test: bool) -> None:
    """Marca/desmarca maquina de teste. Cria a linha se a maquina so' apareceu em sessoes."""
    cur.execute(
        """
        INSERT INTO optsislog.rustdesk_machines (machine_id, is_test)
        VALUES (%s, %s)
        ON CONFLICT (machine_id) DO UPDATE SET is_test = EXCLUDED.is_test
        """,
        (machine_id, is_test),
    )


def _column_exists(cur, table: str, column: str) -> bool:
    """Coluna em optsislog.<table> (para a aba funcionar antes e depois de uma migracao)."""
    cur.execute(
        """
        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'optsislog' AND table_name = %s AND column_name = %s
        )
        """,
        (table, column),
    )
    row = cur.fetchone()
    return bool(row[0] if isinstance(row, (tuple, list)) else next(iter(row.values())))


def _table_exists(cur, qualified_name: str) -> bool:
    cur.execute("SELECT to_regclass(%s) IS NOT NULL", (qualified_name,))
    row = cur.fetchone()
    return bool(row[0] if isinstance(row, (tuple, list)) else next(iter(row.values())))


def cleanup(cur, retention_days: int = RUSTDESK_RETENTION_DAYS) -> dict[str, int]:
    """
    Apaga avisos, sessoes e decisoes mais antigos que a retencao. Cada grupo so roda se a sua
    migracao existe (022 = avisos e sessoes; 024 = decisoes): a limpeza geral de logs nao pode
    quebrar por causa destas tabelas.
    """
    deleted = {"raw": 0, "sessions": 0, "decisions": 0}
    if _table_exists(cur, "optsislog.rustdesk_audit_raw"):
        cur.execute(
            "DELETE FROM optsislog.rustdesk_audit_raw WHERE received_at < now() - make_interval(days => %s)",
            (retention_days,),
        )
        deleted["raw"] = cur.rowcount
        cur.execute(
            "DELETE FROM optsislog.rustdesk_sessions WHERE started_at < now() - make_interval(days => %s)",
            (retention_days,),
        )
        deleted["sessions"] = cur.rowcount
    if _table_exists(cur, "optsislog.rustdesk_decisions"):
        cur.execute(
            "DELETE FROM optsislog.rustdesk_decisions WHERE decided_at < now() - make_interval(days => %s)",
            (retention_days,),
        )
        deleted["decisions"] = cur.rowcount
    return deleted
