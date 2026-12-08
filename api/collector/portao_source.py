# api/collector/portao_source.py
"""
Leitura da API de integracao do Portao Optare (https://portao.optare.com.br).

Ports and Adapters (Alistair Cockburn): `PortaoApi` e a PORTA (o contrato "me de a proxima
pagina depois do id X"); `HttpPortaoApi` e o ADAPTADOR que fala HTTPS. Os testes usam uma API
de mentira, sem rede.

Contrato do Portao (documentacao/25-api-avisos-logdash.md, repo do Portao):
    GET /api/integracao/v1/<rota>?apos=<id>&limite=<n>      header X-Api-Key
    -> {"<rota>": [...], "proximo": <id>, "maisDisponivel": <bool>}
    Sem chave ou chave errada: 401. Resposta com Cache-Control: no-store.

A chave NUNCA vai para o log nem para mensagens de erro.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping, Optional, Protocol

LOGS_ROUTE = "logs"
AVISOS_ROUTE = "avisos"
DECISIONS_ROUTE = "decisoes"
#: Retrato completo, sem cursor (`geradoEm` + lista).
MACHINES_ROUTE = "maquinas"
API_PREFIX = "/api/integracao/v1"
#: O Portao aceita de 1 a 1000 (padrao 500).
PAGE_LIMIT = 500


class PortaoError(Exception):
    """Falha ao falar com o Portao (rede, status, formato). So loga; o proximo ciclo tenta de novo."""


@dataclass(frozen=True, slots=True)
class Page:
    items: list[Mapping[str, Any]]
    #: Cursor para a proxima chamada (`proximo`).
    next_id: int
    #: `maisDisponivel`: ainda ha itens depois deste lote.
    has_more: bool


@dataclass(frozen=True, slots=True)
class Snapshot:
    """Retrato completo de uma rota sem cursor (hoje so /maquinas)."""

    items: list[Mapping[str, Any]]
    #: `geradoEm` como veio (o mapeador converte).
    generated_at: Optional[str]


class PortaoApi(Protocol):
    def fetch(self, route: str, after: int, limit: int = PAGE_LIMIT) -> Page: ...


class PortaoSnapshotApi(Protocol):
    """
    Porta separada para o retrato (Interface Segregation, o "I" do SOLID): quem so pagina
    com cursor nao precisa conhecer `fetch_snapshot`, e vice-versa.
    """

    def fetch_snapshot(self, route: str) -> Snapshot: ...


def parse_page(route: str, payload: Any, after: int) -> Page:
    """
    Resposta JSON -> Page. A lista vem sob a chave da rota ("logs"/"avisos"); se o Portao
    usar outro nome para os avisos, a mensagem de erro lista as chaves recebidas.
    """
    if not isinstance(payload, Mapping):
        raise PortaoError(f"resposta de /{route} nao e um objeto JSON")
    items = payload.get(route)
    if items is None:
        for alt in ("itens", "items"):
            if alt in payload:
                items = payload[alt]
                break
    if not isinstance(items, list):
        raise PortaoError(f"resposta de /{route} sem a lista esperada (chaves: {sorted(payload.keys())})")
    raw_next = payload.get("proximo")
    next_id = raw_next if isinstance(raw_next, int) and not isinstance(raw_next, bool) else after
    # O cursor nunca anda para tras (resposta estranha nao pode causar releitura em massa).
    next_id = max(next_id, after)
    return Page(items=[i for i in items if isinstance(i, Mapping)], next_id=next_id,
                has_more=bool(payload.get("maisDisponivel")))


def parse_snapshot(route: str, payload: Any) -> Snapshot:
    if not isinstance(payload, Mapping):
        raise PortaoError(f"resposta de /{route} nao e um objeto JSON")
    items = payload.get(route)
    if not isinstance(items, list):
        raise PortaoError(f"resposta de /{route} sem a lista esperada (chaves: {sorted(payload.keys())})")
    generated = payload.get("geradoEm")
    return Snapshot(
        items=[i for i in items if isinstance(i, Mapping)],
        generated_at=generated if isinstance(generated, str) else None,
    )


class HttpPortaoApi:
    """Adaptador HTTPS. `session` e injetavel para teste."""

    def __init__(self, base_url: str, api_key: str, *, timeout: float = 15.0, session: Optional[Any] = None) -> None:
        self._base = base_url.rstrip("/")
        self._key = api_key
        self._timeout = timeout
        self._session = session

    def _http(self):
        if self._session is None:
            import requests

            self._session = requests.Session()
        return self._session

    def _get_json(self, route: str, params: Optional[dict[str, Any]] = None) -> Any:
        url = f"{self._base}{API_PREFIX}/{route}"
        try:
            response = self._http().get(
                url,
                params=params,
                headers={"X-Api-Key": self._key, "Accept": "application/json"},
                timeout=self._timeout,
            )
        except Exception as e:
            # Nao repete a excecao inteira: a URL de algumas libs pode carregar parametros.
            raise PortaoError(f"/{route}: sem resposta do Portao ({type(e).__name__})") from None
        if response.status_code == 401:
            raise PortaoError(f"/{route}: chave recusada (401); confira PORTAO_API_KEY no api/.env")
        if response.status_code == 429:
            raise PortaoError(f"/{route}: limite de requisicoes do Portao (429); tenta no proximo ciclo")
        if response.status_code != 200:
            raise PortaoError(f"/{route}: HTTP {response.status_code}")
        try:
            return response.json()
        except ValueError:
            raise PortaoError(f"/{route}: resposta nao e JSON") from None

    def fetch(self, route: str, after: int, limit: int = PAGE_LIMIT) -> Page:
        return parse_page(route, self._get_json(route, {"apos": after, "limite": limit}), after)

    def fetch_snapshot(self, route: str) -> Snapshot:
        return parse_snapshot(route, self._get_json(route))
