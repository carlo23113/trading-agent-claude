# MT5 bridge host

**Not needed yet.** The bridge is read-only and has only been tested against a fake terminal. The
platform does not call it. Never log the terminal in to a real-money account.

Set these in the bridge's own environment. There is no password setting: log in to the demo account
in the terminal itself.

| Variable                    | Value                                                    |
| --------------------------- | -------------------------------------------------------- |
| `MT5_EXPECTED_DEMO_ACCOUNT` | Demo account number                                      |
| `MT5_EXPECTED_DEMO_SERVER`  | Server name exactly as the terminal shows it             |
| `MT5_BROKER_SYMBOL`         | The broker's name for XAUUSD                             |
| `MT5_SERVER_TIMEZONE`       | IANA zone of the server clock, such as `Europe/Athens`   |
| `MT5_BRIDGE_READ_TOKEN`     | At least 32 random characters                            |
| `MT5_TERMINAL_PATH`         | Optional path to `terminal64.exe`                        |

The `MetaTrader5` package is Windows-only and is not in the lockfile yet.
