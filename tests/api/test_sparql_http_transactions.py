"""DATA-03: the Oxigraph HTTP store sends a transaction as one update request."""

from __future__ import annotations

import pytest
from campus_tickets_api.storage.sparql_http import SparqlHttpStore

G = "https://campus-tickets.example/test/g"


class Recorder:
    def __init__(self):
        self.requests = []

    def __call__(self, request, timeout):
        self.requests.append((request.full_url, request.data.decode("utf-8")))

        class Response:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def read(self):
                return b""

        return Response()


def test_a_transaction_is_one_post_to_the_update_endpoint():
    opener = Recorder()
    store = SparqlHttpStore("http://oxigraph:7878", opener=opener)
    with store.transaction() as transaction:
        transaction.drop(G)
        transaction.update(f'INSERT DATA {{ GRAPH <{G}> {{ <{G}> <{G}#p> "a" }} }}')
        assert opener.requests == []
    ((url, body),) = opener.requests
    assert url == "http://oxigraph:7878/update"
    assert body.startswith(f"DROP SILENT GRAPH <{G}> ;\nINSERT DATA")


def test_nothing_is_sent_when_the_block_raises():
    opener = Recorder()
    store = SparqlHttpStore("http://oxigraph:7878", opener=opener)
    with pytest.raises(RuntimeError), store.transaction() as transaction:
        transaction.drop(G)
        raise RuntimeError
    assert opener.requests == []


def test_writers_of_one_process_share_its_lock():
    store = SparqlHttpStore("http://oxigraph:7878", opener=Recorder())
    with store.write_lock, store.transaction() as transaction:
        transaction.drop(G)
        store.update(f"DROP SILENT GRAPH <{G}>")  # re-entrant
