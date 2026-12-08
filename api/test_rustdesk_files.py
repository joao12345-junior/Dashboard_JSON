# api/test_rustdesk_files.py
"""Corpo do aviso de arquivo, no formato real (caminhos trocados por exemplos)."""
import json
import unittest

from rustdesk_files import parse_file_body


def body(info, **kw):
    base = {"id": "334075397", "info": json.dumps(info), "path": "", "type": 0, "uuid": "x",
            "nonce": "n", "conn_id": 935, "is_file": False, "peer_id": "334944436"}
    base.update(kw)
    return base


INFO = {"files": [["D:\\\\Projetos\\\\a.dxf", 4179392], ["D:\\\\Projetos\\\\b.dxf", 3708986]],
        "ip": "186.219.142.21", "name": "PC GAMER", "num": 2}


class ParseFileBodyTest(unittest.TestCase):
    def test_saida_com_varios_arquivos(self):
        t = parse_file_body(body(INFO))
        self.assertEqual((t.direction, t.count, t.total_bytes), ("out", 2, 4179392 + 3708986))
        self.assertEqual((t.peer_id, t.peer_name, t.peer_ip), ("334944436", "PC GAMER", "186.219.142.21"))
        self.assertEqual(t.items[1].path, "D:\\\\Projetos\\\\b.dxf")

    def test_entrada(self):
        self.assertEqual(parse_file_body(body(INFO, type=1)).direction, "in")

    def test_is_file_com_destino_no_path(self):
        t = parse_file_body(body({"files": [["", 64966]], "ip": "1.2.3.4", "name": "X", "num": 1},
                                 type=1, is_file=True, path="C:\\\\Users\\\\fulano\\\\x.dwg"))
        self.assertEqual((t.direction, t.items[0].path, t.items[0].bytes), ("in", "C:\\\\Users\\\\fulano\\\\x.dwg", 64966))

    def test_info_ja_como_objeto(self):
        self.assertEqual(parse_file_body({**body(INFO), "info": INFO}).count, 2)

    def test_corpo_estranho_nao_quebra(self):
        t = parse_file_body({"type": 7, "info": "nao e json"})
        self.assertEqual((t.direction, t.count, t.total_bytes, t.items, t.peer_ip), (None, 0, None, [], None))
        t = parse_file_body(body({"files": [["a"], "lixo", []], "num": "3"}))
        self.assertEqual((t.count, t.total_bytes, len(t.items)), (3, None, 1))


if __name__ == "__main__":
    unittest.main()
