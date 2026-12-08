# api/rustdesk_files.py
"""
Regra PURA que le o corpo de um aviso de arquivo do RustDesk (/api/audit/file).

Formato real (receptor antigo, desde 03/12/2026; o Portao repassa o mesmo `corpo`):
  * `id` = maquina acessada; `peer_id` = quem acessou; `conn_id` liga a conexao;
  * `type`: 0 = arquivos SAINDO da maquina acessada para quem acessou; 1 = ENTRANDO nela
    (deduzido pelos caminhos: no 0 os caminhos sao da maquina acessada, no 1 sao de quem acessou);
  * `info` e JSON DENTRO DE TEXTO (como no alarme): {"files": [[caminho, bytes], ...], "num": N,
    "ip": ..., "name": ...}. O `ip` e o nome de quem acessou ficam AQUI, nao no nivel de cima;
  * `is_file` + `path`: num caso, `is_file = true`, `path` = destino na maquina acessada e
    `files = [["", bytes]]`: o caminho do item vazio e o `path`.
Os caminhos trazem nomes de clientes e projetos: a tela mostra recolhido.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Mapping, Optional

DIRECTIONS = {0: "out", 1: "in"}


@dataclass(frozen=True, slots=True)
class FileItem:
    path: str
    bytes: Optional[int]


@dataclass(frozen=True, slots=True)
class FileTransfer:
    #: "out" (saiu da maquina acessada) | "in" (entrou nela) | None (tipo desconhecido)
    direction: Optional[str]
    count: int
    total_bytes: Optional[int]
    peer_id: Optional[str]
    peer_name: Optional[str]
    peer_ip: Optional[str]
    items: list[FileItem] = field(default_factory=list)


def _text(value: Any) -> Optional[str]:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _int(value: Any) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and value.strip().isdigit():
        return int(value)
    return None


def _info(value: Any) -> Mapping[str, Any]:
    if isinstance(value, Mapping):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except ValueError:
            return {}
        return parsed if isinstance(parsed, Mapping) else {}
    return {}


def parse_file_body(body: Mapping[str, Any]) -> FileTransfer:
    """Corpo do aviso -> FileTransfer. Nunca levanta excecao: campo estranho vira None/vazio."""
    info = _info(body.get("info"))
    target = _text(body.get("path"))
    items: list[FileItem] = []
    raw_files = info.get("files")
    if isinstance(raw_files, list):
        for entry in raw_files:
            if not isinstance(entry, (list, tuple)) or not entry:
                continue
            path = _text(entry[0]) or target or ""
            size = _int(entry[1]) if len(entry) > 1 else None
            items.append(FileItem(path=path, bytes=size))
    sizes = [i.bytes for i in items if i.bytes is not None]
    return FileTransfer(
        direction=DIRECTIONS.get(_int(body.get("type"))),  # type: ignore[arg-type]
        count=_int(info.get("num")) or len(items),
        total_bytes=sum(sizes) if sizes else None,
        peer_id=_text(body.get("peer_id")),
        peer_name=_text(info.get("name")),
        peer_ip=_text(info.get("ip")),
        items=items,
    )
