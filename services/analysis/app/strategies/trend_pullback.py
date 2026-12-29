"""trend_pullback_v1: join an H1/H4 trend after an M15 pullback, on an M5 confirmation candle.

Written for a rising market. A falling market is the same code with prices mirrored by `sign`, so
the two sides cannot drift apart.
"""

import hashlib
import json
from datetime import UTC, datetime, time, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo

from app.features.indicators import Swing
from app.features.market import Candle
from app.models.contracts import Candidate, Evidence
from app.strategies.base import Context, Outcome, Parameters, Strategy, ceil_tick, exact, floor_tick

SESSIONS = (("Europe/London", time(8), time(17)), ("America/New_York", time(8), time(17)))
REQUIRED = (
    "H4.bias",
    "H1.bias",
    "M15.ema_20",
    "M15.ema_50",
    "M15.atr_14",
    "M5.atr_14",
    "M5.body_ratio",
    "quote.spread_atr",
)


class TrendPullbackParameters(Parameters):
    pullback_bars_m15: int = 6
    zone_tolerance_atr: Decimal = Decimal("0.25")
    trigger_min_body_ratio: Decimal = Decimal("0.5")
    trigger_max_age_seconds: int = 60
    stop_buffer_atr: Decimal = Decimal("0.2")
    min_stop_atr: Decimal = Decimal("0.5")
    max_stop_atr: Decimal = Decimal("4")
    min_reward_risk: Decimal = Decimal("2")
    fallback_reward_risk: Decimal = Decimal("2.5")
    entry_tolerance_atr_m5: Decimal = Decimal("0.15")
    max_spread_atr: Decimal = Decimal("0.2")
    valid_for_seconds: int = 90
    require_session: bool = True


class TrendPullback(Strategy):
    strategy_id = "trend_pullback_v1"
    version = "1.0.0"
    description = (
        "Joins an H1 and H4 trend after an M15 pullback to the EMA 20-50 zone, "
        "once an M5 candle closes back in the trend direction."
    )

    def __init__(self, parameters: TrendPullbackParameters | None = None) -> None:
        self.parameters: TrendPullbackParameters = parameters or TrendPullbackParameters()

    def evaluate(self, context: Context) -> Outcome:
        p, features, market = self.parameters, context.features, context.market
        needed = {name: features.get(name) for name in REQUIRED}
        missing = sorted(name for name, value in needed.items() if value is None)
        if missing:
            return Outcome(reasons=[f"WARMING_UP:{name}" for name in missing])
        value = {name: number for name, number in needed.items() if number is not None}

        if p.require_session and not in_session(market.as_of):
            return Outcome(reasons=["OUTSIDE_SESSION"])
        if value["quote.spread_atr"] > float(p.max_spread_atr):
            return Outcome(reasons=["SPREAD_TOO_WIDE"])
        if features.regime != "TREND":
            return Outcome(reasons=["NO_TREND"])

        rising = value["H1.bias"] > 0
        sign = 1 if rising else -1
        atr = value["M15.atr_14"]
        fast, slow = sign * value["M15.ema_20"], sign * value["M15.ema_50"]
        recent = market.candles["M15"][-p.pullback_bars_m15 :]
        tolerance = float(p.zone_tolerance_atr) * atr

        # From here on, mirrored prices: "low" is always the side the stop is on.
        def low(candle: Candle) -> float:
            return candle.low if rising else -candle.high

        deepest = min(recent, key=low)
        if fast <= slow:
            return Outcome(reasons=["M15_AGAINST_TREND"])
        if low(deepest) > fast + tolerance:
            return Outcome(reasons=["NO_PULLBACK"])
        if any(sign * candle.close < slow - tolerance for candle in recent):
            return Outcome(reasons=["PULLBACK_TOO_DEEP"])

        swing = (features.swing_lows if rising else features.swing_highs)["M15"]
        if swing is None:
            return Outcome(reasons=["WARMING_UP:M15.swing"])
        if any(
            sign * candle.close < sign * swing.price
            for candle in recent
            if candle.open_at > swing.candle.open_at
        ):
            return Outcome(reasons=["SWING_BROKEN"])

        trigger, previous = market.candles["M5"][-1], market.candles["M5"][-2]
        if market.as_of - trigger.close_at > timedelta(seconds=p.trigger_max_age_seconds):
            return Outcome(reasons=["TRIGGER_TOO_OLD"])
        beyond = trigger.close > previous.high if rising else trigger.close < previous.low
        if sign * value["M5.body_ratio"] < float(p.trigger_min_body_ratio) or not beyond:
            return Outcome(reasons=["NO_TRIGGER"])

        return self._propose(context, sign, swing, deepest, trigger, atr, value["M5.atr_14"])

    def _propose(
        self,
        context: Context,
        sign: int,
        swing: Swing,
        deepest: Candle,
        trigger: Candle,
        atr: float,
        atr_m5: float,
    ) -> Outcome:
        p, market = self.parameters, context.market
        tick = Decimal(context.instrument.tickSize)
        rising = sign > 0
        # A buyer pays the ask, a seller receives the bid.
        price = market.ask if rising else market.bid
        margin = float(p.entry_tolerance_atr_m5) * atr_m5
        entry_min, entry_max = ceil_tick(price - margin, tick), floor_tick(price + margin, tick)
        if entry_min > entry_max:
            return Outcome(reasons=["ENTRY_RANGE_BELOW_TICK"])
        # The least favourable entry inside the range decides risk and reward.
        worst = entry_max if rising else entry_min

        extreme = min(sign * swing.price, sign * (deepest.low if rising else deepest.high))
        raw_stop = sign * (extreme - float(p.stop_buffer_atr) * atr)
        stop = floor_tick(raw_stop, tick) if rising else ceil_tick(raw_stop, tick)
        risk = sign * (worst - stop)
        if risk < p.min_stop_atr * Decimal(atr):
            return Outcome(reasons=["STOP_TOO_CLOSE"])
        if risk > p.max_stop_atr * Decimal(atr):
            return Outcome(reasons=["STOP_TOO_FAR"])

        level = self._opposing_level(context, sign, float(worst))
        if level is None:
            raw_target = worst + sign * risk * p.fallback_reward_risk
        else:
            raw_target = exact(level[1])
        target = floor_tick(raw_target, tick) if rising else ceil_tick(raw_target, tick)
        if sign * (target - worst) < p.min_reward_risk * risk:
            return Outcome(reasons=["TARGET_TOO_CLOSE"])

        stop_from_swing = extreme == sign * swing.price
        evidence = [
            _trend("H4", market.candles["H4"][-1]),
            _trend("H1", market.candles["H1"][-1]),
            Evidence(
                evidenceId="m15-pullback",
                kind="PULLBACK",
                timeframe="M15",
                barOpenAt=iso(deepest.open_at),
                availableAt=iso(deepest.available_at),
                price=text(deepest.low if rising else deepest.high),
                features=["M15.ema_20", "M15.ema_50"],
            ),
            Evidence(
                evidenceId="m5-trigger",
                kind="TRIGGER",
                timeframe="M5",
                barOpenAt=iso(trigger.open_at),
                availableAt=iso(trigger.available_at),
                price=text(trigger.close),
                features=["M5.body_ratio"],
            ),
            Evidence(
                evidenceId="m15-stop",
                kind="STOP_LEVEL",
                timeframe="M15",
                barOpenAt=iso(swing.candle.open_at if stop_from_swing else deepest.open_at),
                availableAt=iso(
                    swing.confirmed_by.available_at if stop_from_swing else deepest.available_at
                ),
                price=text(sign * extreme),
                features=["M15.atr_14"],
            ),
        ]
        if level is not None:
            evidence.append(level[0])

        geometry = {
            "side": "BUY" if rising else "SELL",
            "entryMin": str(entry_min),
            "entryMax": str(entry_max),
            "stopLoss": str(stop),
            "takeProfit": str(target),
        }
        identity = [self.strategy_id, self.version, iso(trigger.open_at), geometry]
        digest = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
        candidate = Candidate.model_validate(
            {
                "schemaVersion": "1.0",
                "candidateId": f"c-{digest[:24]}",
                "snapshotId": context.snapshot_id,
                "strategyId": self.strategy_id,
                "strategyVersion": self.version,
                "symbol": "XAUUSD",
                "entryType": "MARKET",
                "expiresAt": iso(trigger.close_at + timedelta(seconds=p.valid_for_seconds)),
                "evidenceIds": [item.evidenceId for item in evidence],
                "invalidationCode": "SWING_BREAK",
                "regime": "TREND",
                **geometry,
            }
        )
        return Outcome(candidates=[candidate], evidence=evidence)

    @staticmethod
    def _opposing_level(context: Context, sign: int, entry: float) -> tuple[Evidence, float] | None:
        """The nearest known level in the way of the trade, if there is one."""
        rising = sign > 0
        features, market = context.features, context.market
        levels: list[tuple[Evidence, float]] = []
        swing = (features.swing_highs if rising else features.swing_lows)["H1"]
        if swing is not None:
            levels.append(
                (
                    Evidence(
                        evidenceId="h1-target",
                        kind="TARGET_LEVEL",
                        timeframe="H1",
                        barOpenAt=iso(swing.candle.open_at),
                        availableAt=iso(swing.confirmed_by.available_at),
                        price=text(swing.price),
                        features=["H1.swing_high" if rising else "H1.swing_low"],
                    ),
                    swing.price,
                )
            )
        if market.candles["D1"]:
            day = market.candles["D1"][-1]
            price = day.high if rising else day.low
            levels.append(
                (
                    Evidence(
                        evidenceId="d1-target",
                        kind="TARGET_LEVEL",
                        timeframe="D1",
                        barOpenAt=iso(day.open_at),
                        availableAt=iso(day.available_at),
                        price=text(price),
                        features=["D1.previous_high" if rising else "D1.previous_low"],
                    ),
                    price,
                )
            )
        ahead = [level for level in levels if sign * (level[1] - entry) > 0]
        return min(ahead, key=lambda level: sign * level[1], default=None)


def _trend(timeframe: str, candle: Candle) -> Evidence:
    return Evidence.model_validate(
        {
            "evidenceId": f"{timeframe.lower()}-trend",
            "kind": "TREND",
            "timeframe": timeframe,
            "barOpenAt": iso(candle.open_at),
            "availableAt": iso(candle.available_at),
            "price": None,
            "features": [f"{timeframe}.bias", f"{timeframe}.ema_50_slope"],
        }
    )


def in_session(at: datetime) -> bool:
    """London or New York business hours, following each city's own daylight saving."""
    for zone, start, end in SESSIONS:
        local = at.astimezone(ZoneInfo(zone))
        if local.weekday() < 5 and start <= local.time() < end:
            return True
    return False


def iso(at: datetime) -> str:
    return at.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def text(price: float) -> str:
    return f"{price:.10f}".rstrip("0").rstrip(".")
