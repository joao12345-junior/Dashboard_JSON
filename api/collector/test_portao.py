# api/collector/test_portao.py
"""Testes da integracao com o Portao: mapeadores, API HTTP (sem rede) e os dois jobs."""
import unittest
from datetime import datetime, timezone

from .portao_mapper import AVISOS_SOURCE, LOG_SOURCE, map_aviso, map_log, parse_utc
from .portao_source import HttpPortaoApi, Page, PortaoError, parse_page
from .portao_sync import MAX_PAGES, PortaoAvisosJob, PortaoLogsJob, read_interval_seconds
from .rustdesk_audit import build_sessions
from .rustdesk_source import FileState

NOW = datetime(2026, 12, 8, 20, 0, tzinfo=timezone.utc)

LOG_ITEM = {
    "id": 7, "quando": "2026-12-08T16:58:05.227Z", "nivel": "Warning",
    "categoria": "Optare.Portao.Infrastructure.PulseHttpIdentityProvider", "evento": 0,
    "mensagem": "Pulse indisponível em /api/integracao/v1/usuarios/status.", "excecao": None,
}


def aviso(item_id, tipo, corpo, when="2026-12-08T17:00:00Z", **extra):
    base = {"id": item_id, "recebidoEm": when, "tipo": tipo, "maquinaId": "419304090",
            "maquina": "PC-Obra", "conexao": 1236, "ip": "186.216.246.90",
            "quemId": None, "quemNome": None, "pessoa": None, "corpo": corpo}
    base.update(extra)
    return base


OPEN = aviso(1, "conn_open", {"action": "new", "conn_id": 1236, "id": "419304090",
                              "ip": "170.244.220.173", "session_id": 0})
AUTH = aviso(2, "conn_auth", {"conn_id": 1236, "id": "419304090", "peer": ["234838759", "Joaov"],
                              "primary_auth": 3, "session_id": 14704232641301615989, "type": 0},
             when="2026-12-08T17:00:06Z", quemId="234838759", quemNome="Joaov", pessoa="João")
CLOSE = aviso(3, "conn_close", {"action": "close", "conn_id": 1236, "id": "419304090"},
              when="2026-12-08T17:10:00Z")


class MapLogTest(unittest.TestCase):
    def test_warning_vira_aviso(self):
        log = map_log(LOG_ITEM)
        self.assertEqual(log.type, "aviso")
        self.assertEqual(log.source_key, "portao:7")
        self.assertEqual(log.occurred_at, datetime(2026, 12, 8, 16, 58, 5, 227000, tzinfo=timezone.utc))
        self.assertIsNone(log.details)

    def test_niveis(self):
        for level, expected in [("Error", "erro"), ("Critical", "erro"), ("Information", "info"),
                                ("Desconhecido", "info")]:
            self.assertEqual(map_log({**LOG_ITEM, "nivel": level}).type, expected)

    def test_excecao_vai_para_detalhes(self):
        self.assertEqual(map_log({**LOG_ITEM, "excecao": "System.Exception: x"}).details, "System.Exception: x")

    def test_categoria_longa_guarda_o_final(self):
        log = map_log({**LOG_ITEM, "categoria": "A" * 150 + ".MinhaClasse"})
        self.assertEqual(len(log.class_name), 100)
        self.assertTrue(log.class_name.endswith("MinhaClasse"))

    def test_sem_id_ou_data_e_ignorado(self):
        self.assertIsNone(map_log({**LOG_ITEM, "id": None}))
        self.assertIsNone(map_log({**LOG_ITEM, "quando": "ontem"}))
        self.assertIsNone(map_log({**LOG_ITEM, "quando": "2026-12-08T16:58:05"}))  # sem fuso

    def test_parse_utc(self):
        self.assertEqual(parse_utc("2026-12-08T16:58:05Z"), datetime(2026, 12, 8, 16, 58, 5, tzinfo=timezone.utc))
        self.assertIsNone(parse_utc(None))
        # 7 digitos de fracao (.NET) e sem fracao
        self.assertEqual(parse_utc("2026-12-08T16:58:05.2270000Z"),
                         datetime(2026, 12, 8, 16, 58, 5, 227000, tzinfo=timezone.utc))
        self.assertEqual(parse_utc("2026-12-08T13:58:05-03:00"), datetime(2026, 12, 8, 16, 58, 5, tzinfo=timezone.utc))


class MapAvisoTest(unittest.TestCase):
    def test_conexao_completa_vira_sessao(self):
        events = [map_aviso(i) for i in (OPEN, AUTH, CLOSE)]
        self.assertTrue(all(events))
        self.assertEqual([e.action for e in events], ["new", "auth", "close"])
        self.assertEqual(events[1].peer_id, "234838759")
        self.assertEqual(events[1].session_id, 14704232641301615989)
        sessions = build_sessions(events, NOW)
        self.assertEqual(len(sessions), 1)
        self.assertEqual(sessions[0].status, "concluida")
        self.assertEqual(sessions[0].machine_id, "419304090")

    def test_pessoa_e_maquina_ficam_no_body(self):
        body = map_aviso(AUTH).body
        self.assertEqual(body["portao"], {"id": 2, "maquina": "PC-Obra", "pessoa": "João"})
        self.assertEqual(body["peer"], ["234838759", "Joaov"])

    def test_tipo_do_portao_decide_o_action(self):
        # corpo sem action: o tipo conn_open/conn_close manda.
        self.assertEqual(map_aviso(aviso(5, "conn_open", {"conn_id": 9, "id": "1"})).action, "new")
        self.assertEqual(map_aviso(aviso(6, "conn_close", {"conn_id": 9, "id": "1"})).action, "close")

    def test_campos_de_primeiro_nivel_completam_o_corpo(self):
        event = map_aviso(aviso(8, "conn_auth", {"primary_auth": 3}, quemId="55", quemNome="Notebook"))
        self.assertEqual((event.machine_id, event.conn_id, event.peer_id, event.peer_name),
                         ("419304090", 1236, "55", "Notebook"))

    def test_alarme_com_info_em_texto(self):
        event = map_aviso(aviso(9, "alarm", {"conn_id": 1499, "id": "28426763", "typ": 2,
                                             "info": "{\"id\":\"234838759\",\"ip\":\"1.2.3.4\",\"name\":\"Joaov\"}"}))
        self.assertEqual((event.kind, event.alarm_type, event.peer_id, event.peer_ip), ("alarm", 2, "234838759", "1.2.3.4"))

    def test_corpo_como_texto_json(self):
        event = map_aviso(aviso(10, "conn_open", '{"conn_id": 3, "id": "1", "ip": "9.9.9.9"}'))
        self.assertEqual((event.conn_id, event.peer_ip), (3, "9.9.9.9"))

    def test_invalidos_viram_none(self):
        self.assertIsNone(map_aviso(aviso(11, "tipo_novo", {"id": "1"})))
        self.assertIsNone(map_aviso(aviso(12, "conn_open", "nao e json")))
        self.assertIsNone(map_aviso(aviso(13, "conn_open", {"id": "1"}, when="ontem")))
        self.assertIsNone(map_aviso({**OPEN, "id": None}))

    def test_hash_estavel_e_distinto_por_id(self):
        self.assertEqual(map_aviso(OPEN).line_hash, map_aviso(dict(OPEN)).line_hash)
        self.assertNotEqual(map_aviso(OPEN).line_hash, map_aviso({**OPEN, "id": 99}).line_hash)


class FakeResponse:
    def __init__(self, status=200, payload=None, bad_json=False):
        self.status_code, self._payload, self._bad = status, payload, bad_json

    def json(self):
        if self._bad:
            raise ValueError("x")
        return self._payload


class FakeSession:
    def __init__(self, response=None, error=None):
        self.response, self.error, self.calls = response, error, []

    def get(self, url, params, headers, timeout):
        self.calls.append((url, params, headers, timeout))
        if self.error:
            raise self.error
        return self.response


class HttpApiTest(unittest.TestCase):
    def test_envia_chave_e_cursor(self):
        session = FakeSession(FakeResponse(payload={"logs": [LOG_ITEM], "proximo": 7, "maisDisponivel": False}))
        page = HttpPortaoApi("https://portao.exemplo/", "segredo", session=session).fetch("logs", 3, 100)
        url, params, headers, _ = session.calls[0]
        self.assertEqual(url, "https://portao.exemplo/api/integracao/v1/logs")
        self.assertEqual(params, {"apos": 3, "limite": 100})
        self.assertEqual(headers["X-Api-Key"], "segredo")
        self.assertEqual((len(page.items), page.next_id, page.has_more), (1, 7, False))

    def test_erros_nao_vazam_a_chave(self):
        for session, text in [
            (FakeSession(FakeResponse(401)), "401"),
            (FakeSession(FakeResponse(429)), "429"),
            (FakeSession(FakeResponse(500)), "500"),
            (FakeSession(FakeResponse(bad_json=True)), "JSON"),
            (FakeSession(error=ConnectionError("segredo na url")), "ConnectionError"),
        ]:
            with self.assertRaises(PortaoError) as ctx:
                HttpPortaoApi("https://p", "segredo", session=session).fetch("logs", 0)
            self.assertIn(text, str(ctx.exception))
            self.assertNotIn("segredo", str(ctx.exception))

    def test_parse_page(self):
        self.assertEqual(parse_page("avisos", {"itens": [{"id": 1}], "proximo": 1}, 0).next_id, 1)
        self.assertEqual(parse_page("logs", {"logs": [], "proximo": 2}, 5).next_id, 5)  # nunca anda para tras
        self.assertEqual(parse_page("logs", {"logs": [], "proximo": "x"}, 5).next_id, 5)
        with self.assertRaises(PortaoError):
            parse_page("avisos", {"foo": []}, 0)
        with self.assertRaises(PortaoError):
            parse_page("logs", [], 0)


class FakeApi:
    """Portao de mentira com paginas pre-definidas por rota."""

    def __init__(self, pages=None, error=None):
        self.pages, self.error, self.calls = list(pages or []), error, []

    def fetch(self, route, after, limit=500):
        self.calls.append((route, after))
        if self.error:
            raise self.error
        return self.pages.pop(0)


class MemoryLogSink:
    def __init__(self, cursor=0):
        self.cursor, self.rows, self.fail = cursor, {}, False

    def load_cursor(self, source):
        return self.cursor

    def save_logs(self, logs, source, cursor):
        if self.fail:
            raise RuntimeError("banco fora")
        new = [l for l in logs if l.source_key not in self.rows]
        for l in new:
            self.rows[l.source_key] = l
        self.cursor = max(self.cursor, cursor)
        return len(new)

    def close(self):
        pass


class MemoryRustDeskSink:
    def __init__(self):
        self.state, self.raw, self.sessions, self.names, self.fail_sessions = None, {}, [], [], False

    def load_state(self, file_name):
        return self.state

    def save_batch(self, events, machines, file_name, state):
        self.names.append(file_name)
        new = [e for e in events if e.line_hash not in self.raw]
        for e in new:
            self.raw[e.line_hash] = e
        self.state = state
        return len(new)

    def load_events(self, since):
        return [e for e in self.raw.values() if e.kind in ("conn", "alarm") and e.received_at >= since]

    def replace_sessions(self, since, sessions):
        if self.fail_sessions:
            raise RuntimeError("banco fora")
        self.sessions = list(sessions)

    def close(self):
        pass


class LogsJobTest(unittest.TestCase):
    def test_grava_e_avanca_o_cursor(self):
        sink = MemoryLogSink()
        r = PortaoLogsJob(FakeApi([Page([LOG_ITEM], 7, False)]), sink).run_once()
        self.assertTrue(r.ok)
        self.assertEqual((r.fetched, r.inserted, sink.cursor), (1, 1, 7))

    def test_comeca_do_cursor_salvo_e_nao_duplica(self):
        sink = MemoryLogSink(cursor=7)
        api = FakeApi([Page([LOG_ITEM], 7, False), Page([LOG_ITEM], 7, False)])
        job = PortaoLogsJob(api, sink)
        job.run_once()
        r = job.run_once()
        self.assertEqual(api.calls[0], ("logs", 7))
        self.assertEqual(r.inserted, 0)
        self.assertEqual(len(sink.rows), 1)

    def test_mais_disponivel_chama_de_novo_na_hora(self):
        sink = MemoryLogSink()
        api = FakeApi([Page([LOG_ITEM], 7, True), Page([{**LOG_ITEM, "id": 8}], 8, False)])
        r = PortaoLogsJob(api, sink).run_once()
        self.assertEqual(api.calls, [("logs", 0), ("logs", 7)])
        self.assertEqual((r.inserted, sink.cursor), (2, 8))

    def test_cursor_parado_nao_entra_em_laco(self):
        # "tem mais" sem o cursor andar: para em vez de martelar o Portao.
        api = FakeApi([Page([], 0, True)] * (MAX_PAGES + 1))
        PortaoLogsJob(api, MemoryLogSink()).run_once()
        self.assertEqual(len(api.calls), 1)

    def test_teto_de_paginas_por_ciclo(self):
        pages = [Page([{**LOG_ITEM, "id": n}], n, True) for n in range(1, MAX_PAGES + 5)]
        api = FakeApi(pages)
        PortaoLogsJob(api, MemoryLogSink()).run_once()
        self.assertEqual(len(api.calls), MAX_PAGES)

    def test_item_invalido_e_contado_como_ignorado(self):
        r = PortaoLogsJob(FakeApi([Page([LOG_ITEM, {"id": 8}], 8, False)]), MemoryLogSink()).run_once()
        self.assertEqual((r.inserted, r.skipped), (1, 1))

    def test_portao_fora_nao_perde_o_cursor(self):
        sink = MemoryLogSink(cursor=5)
        r = PortaoLogsJob(FakeApi(error=PortaoError("/logs: HTTP 503")), sink).run_once()
        self.assertFalse(r.ok)
        self.assertIn("503", r.error)
        self.assertEqual(sink.cursor, 5)

    def test_banco_fora_nao_avanca_o_cursor(self):
        sink = MemoryLogSink(cursor=5)
        sink.fail = True
        r = PortaoLogsJob(FakeApi([Page([LOG_ITEM], 7, False)]), sink).run_once()
        self.assertFalse(r.ok)
        self.assertEqual(sink.cursor, 5)


class AvisosJobTest(unittest.TestCase):
    def pages(self):
        return [Page([OPEN, AUTH, CLOSE], 3, False)]

    def test_grava_avisos_cursor_e_sessoes(self):
        sink = MemoryRustDeskSink()
        r = PortaoAvisosJob(FakeApi(self.pages()), sink, now=lambda: NOW).run_once()
        self.assertTrue(r.ok)
        self.assertEqual((r.fetched, r.inserted, r.sessions), (3, 3, 1))
        self.assertEqual(sink.state, FileState(3, None, 0))
        self.assertEqual(sink.names, [AVISOS_SOURCE])
        self.assertEqual(sink.sessions[0].peer_id, "234838759")

    def test_cursor_vem_do_estado_salvo(self):
        sink = MemoryRustDeskSink()
        sink.state = FileState(3, None, 0)
        api = FakeApi([Page([], 3, False)])
        r = PortaoAvisosJob(api, sink, now=lambda: NOW).run_once()
        self.assertEqual(api.calls[0], ("avisos", 3))
        self.assertEqual((r.inserted, r.sessions), (0, 0))

    def test_sem_novidade_nao_refaz_sessoes(self):
        sink = MemoryRustDeskSink()
        sink.fail_sessions = True  # se tentasse refazer, falharia
        r = PortaoAvisosJob(FakeApi([Page([], 0, False)]), sink, now=lambda: NOW).run_once()
        self.assertTrue(r.ok)

    def test_falha_nas_sessoes_mantem_os_avisos(self):
        sink = MemoryRustDeskSink()
        sink.fail_sessions = True
        r = PortaoAvisosJob(FakeApi(self.pages()), sink, now=lambda: NOW).run_once()
        self.assertFalse(r.ok)
        self.assertTrue(r.error.startswith("sessoes"))
        self.assertEqual((r.inserted, len(sink.raw)), (3, 3))

    def test_portao_fora(self):
        r = PortaoAvisosJob(FakeApi(error=PortaoError("/avisos: chave recusada (401)")), MemoryRustDeskSink()).run_once()
        self.assertFalse(r.ok)
        self.assertIn("401", r.error)


class ConfigTest(unittest.TestCase):
    def test_intervalo(self):
        self.assertEqual(read_interval_seconds(None), 60.0)
        self.assertEqual(read_interval_seconds("10"), 30.0)
        self.assertEqual(read_interval_seconds("120"), 120.0)
        self.assertEqual(read_interval_seconds("abc"), 60.0)


if __name__ == "__main__":
    unittest.main()
