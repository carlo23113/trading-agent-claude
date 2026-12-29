from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.config import Settings
from app.main import create_app, from_environment
from app.reader import Mt5Reader
from app.terminal import read_only
from tests.fake_terminal import NOW, SERVER_ZONE, FakeMt5, stamp

TOKEN = "t" * 32
AUTH = {"Authorization": f"Bearer {TOKEN}"}
ENV = {
    "MT5_EXPECTED_DEMO_ACCOUNT": "1001",
    "MT5_EXPECTED_DEMO_SERVER": "Fictional-Demo",
    "MT5_BROKER_SYMBOL": "XAUUSDm",
    "MT5_SERVER_TIMEZONE": SERVER_ZONE,
    "MT5_BRIDGE_READ_TOKEN": TOKEN,
}
READS = ("account", "instruments", "quotes", "bars")


@pytest.fixture
def mt5() -> FakeMt5:
    return FakeMt5()


@pytest.fixture
def client(mt5: FakeMt5, monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    for name, value in ENV.items():
        monkeypatch.setenv(name, value)
    settings = Settings()
    reader = Mt5Reader(read_only(mt5), settings, now=lambda: NOW)
    with TestClient(create_app(settings, reader), headers=AUTH) as test_client:
        yield test_client


def read(client: TestClient, name: str, **params: str) -> Any:
    if name == "bars":
        window = {"from": "2026-12-02T13:50:00Z", "to": "2026-12-02T15:00:00Z"}
        params = {"timeframe": "M5"} | window | params
    return client.get(f"/internal/v1/{name}", params=params)


def test_quote_is_converted_from_server_time_to_utc(client: TestClient) -> None:
    quote = read(client, "quotes").json()
    assert quote["brokerAt"] == "2026-12-02T14:05:01.000Z"
    assert (quote["bid"], quote["ask"], quote["source"]) == ("3999.90", "4000.10", "DEMO_BROKER")


def test_bars_are_utc_and_exclude_the_forming_bar(client: TestClient, mt5: FakeMt5) -> None:
    bars = read(client, "bars").json()
    assert [bar["openAt"] for bar in bars] == [
        "2026-12-02T13:50:00.000Z",
        "2026-12-02T13:55:00.000Z",
        "2026-12-02T14:00:00.000Z",
    ]
    assert bars[-1]["closeAt"] == "2026-12-02T14:05:00.000Z"
    # The request is translated into server time too.
    assert mt5.requested[2] == datetime(2026, 12, 2, 15, 50, tzinfo=UTC)


def test_summer_time_uses_the_summer_offset(client: TestClient, mt5: FakeMt5) -> None:
    summer = datetime(2026, 7, 1, 12, 0, tzinfo=UTC)
    assert stamp(summer) - summer.timestamp() == 3 * 3600
    mt5.rates = [mt5.rate(summer)]
    window = {"from": "2026-07-01T00:00:00Z", "to": "2026-07-02T00:00:00Z"}
    assert read(client, "bars", **window).json()[0]["openAt"] == "2026-07-01T12:00:00.000Z"


def test_instrument_reports_broker_values_exactly(client: TestClient) -> None:
    [spec] = read(client, "instruments").json()
    assert spec["brokerSymbol"] == "XAUUSDm"
    assert (spec["tickSize"], spec["contractSize"], spec["volumeStep"]) == ("0.01", "100", "0.01")
    assert spec["fillingModes"] == ["IOC"]


def test_account_hides_the_login_and_fingerprints_positions(
    client: TestClient, mt5: FakeMt5
) -> None:
    before = read(client, "account")
    assert "1001" not in before.text
    assert before.json()["marginFree"] == "9900.50"
    mt5.positions = (SimpleNamespace(ticket=1, type=0, volume=0.01, sl=3990.0, tp=4030.0),)
    after = read(client, "account").json()
    assert after["positionsFingerprint"] != before.json()["positionsFingerprint"]


@pytest.mark.parametrize("name", READS)
@pytest.mark.parametrize(
    "change", [{"trade_mode": 2}, {"trade_mode": 1}, {"login": 7}, {"server": "Fictional-Live"}]
)
def test_every_read_refuses_any_other_account(
    client: TestClient, mt5: FakeMt5, name: str, change: dict[str, Any]
) -> None:
    assert read(client, name).status_code == 200
    # The terminal is switched to another account while the bridge is running.
    vars(mt5.account).update(change)
    response = read(client, name)
    assert (response.status_code, response.json()["code"]) == (503, "IDENTITY_REFUSED")


@pytest.mark.parametrize("name", READS)
def test_a_disconnected_terminal_is_refused(client: TestClient, mt5: FakeMt5, name: str) -> None:
    mt5.account = None
    assert read(client, name).json()["code"] == "IDENTITY_REFUSED"


def test_failures_are_not_reported_as_empty(client: TestClient, mt5: FakeMt5) -> None:
    mt5.rates = None
    assert read(client, "bars").json()["code"] == "TERMINAL_UNAVAILABLE"
    mt5.positions = None
    assert read(client, "account").json()["code"] == "TERMINAL_UNAVAILABLE"


@pytest.mark.parametrize("name", ["quotes", "bars"])
def test_a_wrong_time_zone_is_detected(client: TestClient, mt5: FakeMt5, name: str) -> None:
    # The server runs an hour ahead of the configured zone.
    mt5.tick.time_msc = stamp(NOW + timedelta(hours=1)) * 1000
    assert read(client, name).json()["code"] == "DATA_REFUSED"


@pytest.mark.parametrize("prices", [(4000.1, 3999.9), (0.0, 4000.1), (float("nan"), 4000.1)])
def test_bad_quotes_are_refused(
    client: TestClient, mt5: FakeMt5, prices: tuple[float, float]
) -> None:
    mt5.tick.bid, mt5.tick.ask = prices
    assert read(client, "quotes").json()["code"] == "DATA_REFUSED"


def test_only_authenticated_reads_exist(client: TestClient) -> None:
    app: Any = client.app
    paths = app.openapi()["paths"]
    assert {path: set(ops) for path, ops in paths.items()} == {
        f"/internal/v1/{name}": {"get"} for name in ("health", *READS)
    }
    for name in READS:
        for headers in ({"Authorization": ""}, {"Authorization": "Bearer wrong"}):
            assert client.get(f"/internal/v1/{name}", headers=headers).status_code == 401


def test_the_terminal_wrapper_exposes_no_trading_function(mt5: FakeMt5) -> None:
    assert hasattr(mt5, "order_send")
    assert not hasattr(read_only(mt5), "order_send")


def test_oversized_ranges_are_rejected(client: TestClient) -> None:
    assert read(client, "bars", **{"from": "2020-01-01T00:00:00Z"}).status_code == 422


@pytest.mark.parametrize("missing", ENV)
def test_the_bridge_does_not_start_with_a_setting_missing(
    monkeypatch: pytest.MonkeyPatch, missing: str
) -> None:
    for name, value in ENV.items():
        monkeypatch.setenv(name, value)
    monkeypatch.delenv(missing)
    with pytest.raises(ValidationError):
        from_environment()
