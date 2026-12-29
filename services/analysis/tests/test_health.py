import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.config import Settings
from app.main import create_app


def test_health() -> None:
    response = TestClient(create_app(Settings())).get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok", "service": "analysis", "llm_provider": "MOCK"}


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("TRADING_MODE", "LIVE"),
        ("ALLOW_LIVE_TRADING", "true"),
        ("LIVE_EXECUTION_COMPILED", "true"),
    ],
)
def test_live_configuration_is_refused(
    monkeypatch: pytest.MonkeyPatch, name: str, value: str
) -> None:
    monkeypatch.setenv(name, value)
    with pytest.raises(ValidationError):
        Settings()


def test_no_route_can_change_anything() -> None:
    paths = create_app(Settings()).openapi()["paths"]
    assert {path: set(ops) for path, ops in paths.items()} == {
        "/health": {"get"},
        "/internal/v1/strategies": {"get"},
        "/internal/v1/analyze": {"post"},
        "/internal/v1/decide": {"post"},
    }
