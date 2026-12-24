# Decky compatibility

Whether the latest published CE Decky release still works in Decky's latest stable release and its newest prerelease.
Each pair runs the probe from that release's own tag, beside a control run in the Decky the release was pinned to.
These are backend and package checks on Linux x86-64; the Quick Access Menu, controller navigation and Proton are not tested.

## Now

| CE Decky | Decky | Result | Checked | Detail | Key |
|---|---|---|---|---|---|
| 0.9.40 | [v4.0.0](https://github.com/SteamDeckHomebrew/decky-loader/releases/tag/v4.0.0) (stable) | COMPATIBLE | [2026-12-24 14:57 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/51609422884/attempts/1) | CE Decky 0.9.40 passed in Decky v4.0.0. | `github/0.9.40/44c27103639c2337+v4.0.0/e8f10df8b2f7e213` |
| 0.9.40 | [v4.0.1-pre1](https://github.com/SteamDeckHomebrew/decky-loader/releases/tag/v4.0.1-pre1) (prerelease) | COMPATIBLE | [2026-12-24 14:57 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/51609422884/attempts/1) | CE Decky 0.9.40 passed in Decky v4.0.1-pre1. | `github/0.9.40/44c27103639c2337+v4.0.1-pre1/d36fd2ba5d56ab06` |

## Earlier pairs

| CE Decky | Decky | Result | Checked |
|---|---|---|---|
| 0.9.39 | v4.0.1-pre1 | COMPATIBLE | [2026-12-22 15:08 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/51091170679/attempts/1) |
| 0.9.39 | v4.0.0 | COMPATIBLE | [2026-12-17 14:29 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/50076001717/attempts/1) |
| 0.9.39 | v4.0.0-pre2 | COMPATIBLE | [2026-12-08 19:38 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/48144274905/attempts/1) |
| 0.9.39 | v3.3.1 | COMPATIBLE | [2026-12-08 19:38 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/48144274905/attempts/1) |
| 0.9.38 | v4.0.0-pre2 | COMPATIBLE | [2026-12-06 16:28 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/47673208466/attempts/1) |
| 0.9.38 | v3.3.1 | COMPATIBLE | [2026-12-06 16:28 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/47673208466/attempts/1) |
| 0.9.37 | v4.0.0-pre2 | COMPATIBLE | [2026-12-04 16:07 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/47372182836/attempts/1) |
| 0.9.37 | v3.3.1 | COMPATIBLE | [2026-12-04 16:07 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/47372182836/attempts/1) |
| 0.9.36 | v4.0.0-pre1 | COMPATIBLE | [2026-11-30 20:23 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/46505473267/attempts/1) |
| 0.9.36 | v3.3.1 | COMPATIBLE | [2026-11-30 20:23 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/46505473267/attempts/1) |
| 0.9.35 | v4.0.0-pre1 | COMPATIBLE | [2026-11-22 15:28 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/45038472925/attempts/1) |
| 0.9.35 | v3.3.1 | COMPATIBLE | [2026-11-12 16:04 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/43254488810/attempts/1) |
| 0.9.34 | v3.3.1 | COMPATIBLE | [2026-11-08 14:23 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/42489545639/attempts/1) |
| 0.9.33 | v3.3.1 | COMPATIBLE | [2026-11-02 17:16 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/41489343012/attempts/1) |
| 0.9.32 | v3.3.1 | COMPATIBLE | [2026-10-27 13:23 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/40511521297/attempts/1) |
| 0.9.32 | v3.3.0 | COMPATIBLE | [2026-10-26 14:24 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/40339302398/attempts/1) |
| 0.9.31 | v3.3.0 | COMPATIBLE | [2026-10-24 12:06 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/40092499016/attempts/1) |
| 0.9.30 | v3.3.0 | COMPATIBLE | [2026-10-19 12:47 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/39254729647/attempts/1) |
| 0.9.29 | v3.3.0 | UNSUPPORTED | [2026-10-19 12:22 UTC](https://github.com/goooroooX/CE-Decky/actions/runs/39251444241/attempts/1) |

To test a pair again, run the workflow by hand with `retest` set to its key, or to `current`.
