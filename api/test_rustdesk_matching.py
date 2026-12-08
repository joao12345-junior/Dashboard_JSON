# api/test_rustdesk_matching.py
"""Regra decisao do hbbs x sessao, com os tempos medidos pelo Portao em 08/12/2026."""
import unittest
from datetime import datetime, timedelta, timezone

from rustdesk_matching import DecisionPoint, SessionPoint, match_decisions, normalize_ip

# Decisao real (id 61): 2026-12-08T17:40:45.567Z, maquina 28426763, origem 189.4.123.204:8657.
D_AT = datetime(2026, 12, 8, 17, 40, 45, 567000, tzinfo=timezone.utc)
MACHINE = "28426763"
IP = "189.4.123.204"


def decision(i, at=D_AT, machine=MACHINE, ip=IP):
    return DecisionPoint(i, machine, ip, at)


def session(key, seconds_after, machine=MACHINE, ip=IP, base=D_AT):
    return SessionPoint(key, machine, ip, base + timedelta(seconds=seconds_after))


class MatchTest(unittest.TestCase):
    def test_conn_open_entre_0_23_e_0_36_s_depois(self):
        for delay in (0.23, 0.30, 0.36):
            self.assertEqual(match_decisions([decision(61)], [session("s", delay)]), {61: "s"})

    def test_ate_5_s_casa_depois_nao(self):
        self.assertEqual(match_decisions([decision(1)], [session("s", 5.0)]), {1: "s"})
        self.assertEqual(match_decisions([decision(1)], [session("s", 5.01)]), {})

    def test_sessoes_antigas_do_mesmo_ip_nao_casam(self):
        # o Portao viu casamentos falsos de -277 s a +155 s com janelas largas
        self.assertEqual(match_decisions([decision(1)], [session("a", -277), session("b", 155)]), {})

    def test_hora_do_receptor_antigo_truncada_no_segundo(self):
        # conn_open chegou 17:40:45.9, mas o avisos.jsonl grava "17:40:45" (0,567 s ANTES da decisao)
        truncated = SessionPoint("s", MACHINE, IP, D_AT.replace(microsecond=0))
        self.assertEqual(match_decisions([decision(1)], [truncated]), {1: "s"})
        # mais de 1 s antes ja e outra sessao
        self.assertEqual(match_decisions([decision(1)], [session("s", -1.2)]), {})

    def test_casa_com_o_primeiro_conn_open(self):
        got = match_decisions([decision(1)], [session("depois", 2.0), session("primeiro", 0.3)])
        self.assertEqual(got, {1: "primeiro"})

    def test_cada_sessao_casa_com_uma_decisao_so(self):
        # D1 -> S1 (0,3 s); D2 0,8 s depois -> S2; com a folga de -1 s, D2 poderia pegar S1.
        d2_at = D_AT + timedelta(seconds=0.8)
        got = match_decisions(
            [decision(2, at=d2_at), decision(1)],
            [session("s1", 0.3), session("s2", 1.1)],
        )
        self.assertEqual(got, {1: "s1", 2: "s2"})

    def test_duas_decisoes_e_uma_sessao(self):
        # ex.: direta e rele da mesma tentativa: a primeira decisao fica com a sessao
        got = match_decisions([decision(1), decision(2, at=D_AT + timedelta(seconds=3))], [session("s", 3.3)])
        self.assertEqual(got, {1: "s"})

    def test_maquina_ou_ip_diferente_nao_casa(self):
        self.assertEqual(match_decisions([decision(1)], [session("s", 0.3, machine="999")]), {})
        self.assertEqual(match_decisions([decision(1)], [session("s", 0.3, ip="10.0.0.5")]), {})

    def test_sem_maquina_ou_ip_nao_casa(self):
        self.assertEqual(match_decisions([decision(1, ip=None)], [session("s", 0.3)]), {})
        self.assertEqual(match_decisions([decision(1, machine=None)], [session("s", 0.3)]), {})
        self.assertEqual(match_decisions([decision(1)], [session("s", 0.3, ip=None)]), {})

    def test_ipv4_mapeado_em_ipv6(self):
        self.assertEqual(match_decisions([decision(1)], [session("s", 0.3, ip="::FFFF:189.4.123.204")]), {1: "s"})
        self.assertEqual(normalize_ip(" ::ffff:1.2.3.4 "), "1.2.3.4")
        self.assertIsNone(normalize_ip(""))

    def test_vazio(self):
        self.assertEqual(match_decisions([], []), {})
        self.assertEqual(match_decisions([decision(1)], []), {})


if __name__ == "__main__":
    unittest.main()
