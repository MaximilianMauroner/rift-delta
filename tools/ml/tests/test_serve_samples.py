"""Only HTTP 200 samples belong in the latency distribution."""

from unittest.mock import Mock

import pytest

from bench import serve


@pytest.mark.parametrize("statuses", [[200, 503, 503], [200, 503, 200], [200, 200, 200]])
def test_timed_statuses(monkeypatch, tmp_path, statuses):
    client = Mock()
    client.request.side_effect = [Mock(status_code=status) for status in statuses]
    monkeypatch.setattr(serve.httpx, "Client", Mock(return_value=client))
    monkeypatch.setattr(serve.subprocess, "Popen", Mock(return_value=Mock(poll=lambda: None)))
    monkeypatch.setattr(serve, "free_port", lambda: 1234)
    monkeypatch.setattr(serve, "peak_rss_mb", lambda _: 1)
    ticks = iter([0, 1, 2, 3, 4, 4.001, 5, 5.010])
    monkeypatch.setattr(serve.time, "perf_counter", lambda: next(ticks))
    result = serve.run("python", tmp_path, [("fixture", "GET", "/", None)], warmup=1, repeat=2)
    route = result["routes"]["fixture"]
    if statuses[1:] == [503, 503]:
        assert not {"p50_ms", "p95_ms", "p99_ms"}.intersection(route)
    else:
        assert route["p50_ms"] == (10 if statuses[1] == 503 else 5.5)
    assert route["failures"] == ({"503": statuses.count(503)} if 503 in statuses else {})
    assert route["samples"] == statuses[1:].count(200)
