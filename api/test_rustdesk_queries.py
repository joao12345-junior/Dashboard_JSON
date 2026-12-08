# api/test_rustdesk_queries.py
import unittest
from datetime import datetime, timezone
from decimal import Decimal

import rustdesk_queries as q


class FakeCursor:
    def __init__(self, results=(), rowcount=0):
        self.results = list(results)
        self.executed = []
        self.rowcount = rowcount

    def execute(self, sql, params=None):
        self.executed.append((" ".join(sql.split()), params))

    def fetchall(self):
        return self.results.pop(0)

    def fetchone(self):
        return self.results.pop(0)


T = datetime(2026, 11, 27, 20, 13, 47, tzinfo=timezone.utc)


class ParseTests(unittest.TestCase):
    def test_days(self):
        self.assertEqual(q.parse_days(None), 7)
        self.assertEqual(q.parse_days("", default=30), 30)
        self.assertEqual(q.parse_days("90"), 90)
        for bad in ("0", "366", "x", "1; DROP"):
            with self.assertRaises(q.InvalidParameter):
                q.parse_days(bad)

    def test_status_and_flag(self):
        self.assertIsNone(q.parse_status(None))
        self.assertEqual(q.parse_status("bloqueada"), "bloqueada")
        with self.assertRaises(q.InvalidParameter):
            q.parse_status("qualquer")
        self.assertTrue(q.parse_flag("1"))
        self.assertFalse(q.parse_flag(None))

    def test_test_flag_payload(self):
        self.assertTrue(q.parse_test_flag_payload({"is_test": True}))
        for bad in (None, {}, {"is_test": "sim"}):
            with self.assertRaises(q.InvalidParameter):
                q.parse_test_flag_payload(bad)


class ListSessionsTests(unittest.TestCase):
    def _run(self, **kw):
        session = {
            "machine_id": "419304090", "machine_name": "servweb", "machine_is_test": False, "conn_id": 631,
            "started_at": T, "authenticated_at": T, "ended_at": None, "peer_id": "234838759",
            "peer_name": "Joaov", "peer_ip": "170.244.220.173", "peer_hostname": "joao-dell",
            "primary_auth": 3, "conn_type": 0, "session_id": Decimal("14704232641301615989"),
            "alarm_type": None, "status": "aberta",
        }
        cur = FakeCursor([[session], [{"status": "aberta", "n": 1}], {"exists": False}])
        args = dict(days=7, status=None, machine_id=None, include_test=False)
        args.update(kw)
        return q.list_sessions(cur, **args), cur

    def test_session_id_goes_as_text_without_losing_digits(self):
        result, _ = self._run()
        self.assertEqual(result["sessions"][0]["session_id"], "14704232641301615989")
        self.assertEqual(result["sessions"][0]["started_at"], "2026-11-27T20:13:47+00:00")
        self.assertEqual(result["counts"], {"concluida": 0, "aberta": 1, "bloqueada": 0, "tentativa": 0})
        # sem a migracao 024: nenhuma decisao, e a aba Sessoes continua funcionando
        self.assertIsNone(result["sessions"][0]["decision"])

    def test_filters_are_parameters_and_test_machines_are_hidden_by_default(self):
        _, cur = self._run(status="bloqueada", machine_id="28426763")
        sql, params = cur.executed[0]
        self.assertIn("s.status = %(status)s", sql)
        self.assertIn("COALESCE(m.is_test, false) = false", sql)
        self.assertEqual((params["status"], params["machine"], params["days"]), ("bloqueada", "28426763", 7))
        self.assertNotIn("28426763", sql)
        # a contagem dos chips nao usa o filtro de status (senao "Todas" e os outros chips zeram)
        count_sql = cur.executed[1][0]
        self.assertNotIn("s.status = %(status)s", count_sql)
        self.assertIn("s.machine_id = %(machine)s", count_sql)
        _, cur = self._run(include_test=True)
        self.assertNotIn("is_test, false) = false", cur.executed[0][0])


D_AT = datetime(2026, 12, 8, 17, 40, 45, 567000, tzinfo=timezone.utc)
S_AT = datetime(2026, 12, 8, 17, 40, 45, 900000, tzinfo=timezone.utc)


def _session_row(**kw):
    row = {
        "machine_id": "28426763", "machine_name": "opt020", "machine_is_test": False, "conn_id": 1968,
        "started_at": S_AT, "authenticated_at": S_AT, "ended_at": None, "peer_id": "118497225",
        "peer_name": "Diego", "peer_ip": "189.4.123.204", "peer_hostname": None, "primary_auth": 3,
        "conn_type": 0, "session_id": None, "alarm_type": None, "status": "concluida",
    }
    row.update(kw)
    return row


def _decision_row(**kw):
    row = {
        "id": 61, "decided_at": D_AT, "verdict": "BARRARIA", "reason": "sem permissao para a maquina",
        "person": "João Vitor Farias", "kind": "punch", "machine_id": "28426763", "origin_ip": "189.4.123.204",
    }
    row.update(kw)
    return row


class DecisionSessionPairTests(unittest.TestCase):
    """O par decisao x sessao (regra em rustdesk_matching) chega nas duas rotas."""

    def test_sessions_get_their_decision(self):
        session = _session_row()
        range_session = {k: session[k] for k in ("machine_id", "conn_id", "started_at", "peer_ip", "status")}
        cur = FakeCursor([[session], [{"status": "concluida", "n": 1}], {"exists": True}, [range_session], [_decision_row()]])
        result = q.list_sessions(cur, days=7, status=None, machine_id=None, include_test=False)
        decision = result["sessions"][0]["decision"]
        self.assertEqual((decision["id"], decision["verdict"], decision["reason"]), (61, "BARRARIA", "sem permissao para a maquina"))
        self.assertEqual(decision["decided_at"], D_AT.isoformat())
        # a busca do par usa folga e todas as maquinas da pagina, por parametro
        sql, params = cur.executed[3]
        self.assertIn("machine_id = ANY(%(machines)s)", sql)
        self.assertEqual(params["machines"], ["28426763"])
        self.assertLess(params["start"], S_AT)
        self.assertGreater(params["end"], S_AT)

    def test_session_far_from_the_decision_gets_none(self):
        late = S_AT.replace(second=55)  # 9,4 s depois da decisao
        session = _session_row(started_at=late)
        range_session = {k: session[k] for k in ("machine_id", "conn_id", "started_at", "peer_ip", "status")}
        cur = FakeCursor([[session], [{"status": "concluida", "n": 1}], {"exists": True}, [range_session], [_decision_row()]])
        result = q.list_sessions(cur, days=7, status=None, machine_id=None, include_test=False)
        self.assertIsNone(result["sessions"][0]["decision"])

    def test_decisions_get_their_session(self):
        range_session = {"machine_id": "28426763", "conn_id": 1968, "started_at": S_AT, "peer_ip": "189.4.123.204", "status": "concluida"}
        cur = FakeCursor([[_decision_row()], [{"verdict": "BARRARIA", "n": 1}], [range_session], [_decision_row()]])
        result = q.list_decisions(cur, days=7, verdict=None, machine_id=None, include_test=False)
        self.assertEqual(result["decisions"][0]["session"], {"started_at": S_AT.isoformat(), "status": "concluida", "conn_id": 1968})

    def test_decision_without_machine_skips_the_search(self):
        cur = FakeCursor([[_decision_row(machine_id=None)], [{"verdict": "BARRARIA", "n": 1}]])
        result = q.list_decisions(cur, days=7, verdict=None, machine_id=None, include_test=False)
        self.assertIsNone(result["decisions"][0]["session"])
        self.assertEqual(len(cur.executed), 2)

    def test_empty_pages_do_not_query_more(self):
        cur = FakeCursor([[], []])
        q.list_sessions(cur, days=7, status=None, machine_id=None, include_test=False)
        self.assertEqual(len(cur.executed), 2)


class MachinesAndFilesTests(unittest.TestCase):
    def _machine(self, **kw):
        row = {"machine_id": "334075397", "hostname": "opt015", "username": "leonardo.beck", "last_username": None,
               "os": "Windows 11", "version": "1.5.3", "memory": None, "source_ip": "186.216.246.90", "is_test": False,
               "first_seen_at": T, "last_sysinfo_at": T, "sessions_30d": 3, "blocked_30d": 0, "last_session_at": T,
               "portao_kind": None, "portao_name": None, "portao_computer": None, "portao_windows_user": None,
               "portao_person": None, "portao_disciplines": None, "portao_reported_at": None,
               "portao_last_contact_at": None, "portao_os": None, "portao_version": None, "portao_memory": None, "portao_cpu": None}
        row.update(kw)
        return row

    def test_machines_without_migration_025(self):
        cur = FakeCursor([{"exists": False}, [self._machine()]])
        rows = q.list_machines(cur)
        self.assertNotIn("portao_machines", cur.executed[1][0])
        self.assertEqual(rows[0]["portao_disciplines"], [])
        self.assertEqual(rows[0]["last_sysinfo_at"], T.isoformat())

    def test_machines_with_portao(self):
        cur = FakeCursor([{"exists": True}, {"exists": True}, [self._machine(portao_kind="catalogada", portao_disciplines=["Coringa"], portao_reported_at=T, portao_last_contact_at=T)]])
        rows = q.list_machines(cur)
        self.assertIn("LEFT JOIN optsislog.portao_machines pm", cur.executed[2][0])
        self.assertIn("UNION SELECT machine_id FROM optsislog.portao_machines", cur.executed[2][0])
        self.assertIn("pm.last_contact_at AS portao_last_contact_at", cur.executed[2][0])
        self.assertEqual(rows[0]["portao_last_contact_at"], T.isoformat())
        self.assertEqual((rows[0]["portao_disciplines"], rows[0]["portao_reported_at"]), (["Coringa"], T.isoformat()))

    def test_machines_with_025_but_without_026(self):
        cur = FakeCursor([{"exists": True}, {"exists": False}, [self._machine(portao_last_contact_at=None)]])
        q.list_machines(cur)
        self.assertIn("NULL AS portao_last_contact_at", cur.executed[2][0])
        self.assertNotIn("pm.last_contact_at", cur.executed[2][0])

    def test_files_parse_body_and_hide_test_machines(self):
        body = {"id": "334075397", "type": 0, "peer_id": "334944436", "conn_id": 935,
                "info": '{"files": [["D:\\\\x.dxf", 100], ["D:\\\\y.dxf", 50]], "ip": "186.219.142.21", "name": "PC GAMER", "num": 2}'}
        row = {"received_at": T, "machine_id": "334075397", "machine_name": "opt015", "machine_is_test": False,
               "conn_id": 935, "body": body}
        cur = FakeCursor([{"exists": False}, [row]])
        result = q.list_files(cur, days=7, machine_id="x'; --", include_test=False)
        f = result["files"][0]
        self.assertEqual((f["direction"], f["count"], f["total_bytes"], f["peer_name"], f["peer_ip"]), ("out", 2, 150, "PC GAMER", "186.219.142.21"))
        self.assertNotIn("body", f)
        sql, params = cur.executed[1]
        self.assertIn("COALESCE(m.is_test, false) = false", sql)
        self.assertEqual(params["machine"], "x'; --")
        self.assertNotIn("x'; --", sql)


class CleanupTests(unittest.TestCase):
    def test_without_the_tables_does_nothing(self):
        cur = FakeCursor([(False,), (False,)])
        self.assertEqual(q.cleanup(cur), {"raw": 0, "sessions": 0, "decisions": 0})
        self.assertEqual(len(cur.executed), 2)  # so as duas verificacoes

    def test_deletes_by_retention(self):
        cur = FakeCursor([(True,), (True,)], rowcount=3)
        self.assertEqual(q.cleanup(cur, 365), {"raw": 3, "sessions": 3, "decisions": 3})
        self.assertEqual(cur.executed[1][1], (365,))
        self.assertIn("rustdesk_decisions", cur.executed[-1][0])

    def test_decisions_table_missing_keeps_the_rest(self):
        # migracao 022 aplicada, 024 ainda nao
        cur = FakeCursor([(True,), (False,)], rowcount=2)
        self.assertEqual(q.cleanup(cur), {"raw": 2, "sessions": 2, "decisions": 0})

    def test_decisions_only(self):
        cur = FakeCursor([(False,), (True,)], rowcount=5)
        self.assertEqual(q.cleanup(cur), {"raw": 0, "sessions": 0, "decisions": 5})


class DecisionsTests(unittest.TestCase):
    def test_parse_verdict(self):
        self.assertIsNone(q.parse_verdict(None))
        self.assertIsNone(q.parse_verdict(""))
        self.assertEqual(q.parse_verdict("barraria"), "BARRARIA")
        with self.assertRaises(q.InvalidParameter):
            q.parse_verdict("talvez")

    def _run(self, **kw):
        row = {"id": 7, "decided_at": T, "verdict": "BARRARIA", "blocked": False, "kind": "punch",
               "machine_id": "6146190", "machine_name": "opt004", "machine_is_test": False,
               "origin": "187.39.119.215:51234", "origin_ip": "187.39.119.215", "person": None,
               "reason": "sem permissao para a maquina"}
        cur = FakeCursor([[row], [{"verdict": "BARRARIA", "n": 5}, {"verdict": "OUTRO", "n": 1}], [], [dict(row)]])
        args = {"days": 7, "verdict": None, "machine_id": None, "include_test": False}
        args.update(kw)
        return q.list_decisions(cur, **args), cur

    def test_formats_and_counts(self):
        result, cur = self._run()
        self.assertEqual(result["decisions"][0]["decided_at"], T.isoformat())
        self.assertEqual(result["counts"], {"PERMITIDO": 0, "BARRARIA": 5, "BARRADO": 0, "OUTRO": 1})
        self.assertFalse(result["truncated"])
        self.assertIn("COALESCE(m.is_test, false) = false", cur.executed[0][0])  # teste fora por padrao

    def test_filters_are_parameters_not_text(self):
        _, cur = self._run(verdict="BARRADO", machine_id="x'; DROP TABLE y; --", include_test=True)
        sql, params = cur.executed[0]
        self.assertNotIn("DROP", sql)
        self.assertEqual((params["verdict"], params["machine"]), ("BARRADO", "x'; DROP TABLE y; --"))
        self.assertNotIn("d.verdict = %(verdict)s", cur.executed[1][0])  # contagem sem o filtro de veredito
        self.assertNotIn("COALESCE(m.is_test, false) = false", sql)


if __name__ == "__main__":
    unittest.main()
