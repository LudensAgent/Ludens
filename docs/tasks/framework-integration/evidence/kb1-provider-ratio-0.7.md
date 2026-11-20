# KB1 low-watermark comparison — 0.7

Model: `deepseek-chat`. Calls: 5. Seed messages: 100.

| Call | input | cache read | cache miss | history first | history msgs |
|---:|---:|---:|---:|---|---:|
| 1 | 15916 | 0 | 15916 | msg_seed_64 | 36 |
| 2 | 16794 | 15616 | 1178 | msg_seed_64 | 38 |
| 3 | 17672 | 16512 | 1160 | msg_seed_64 | 40 |
| 4 | 18550 | 17408 | 1142 | msg_seed_64 | 42 |
| 5 | 19428 | 18432 | 996 | msg_seed_64 | 44 |

Weighted cache read: 76.9% (67968 / 88360); miss 20392.
