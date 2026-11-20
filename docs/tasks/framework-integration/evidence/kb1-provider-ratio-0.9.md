# KB1 low-watermark comparison — 0.9

Model: `deepseek-chat`. Calls: 5. Seed messages: 100.

| Call | input | cache read | cache miss | history first | history msgs |
|---:|---:|---:|---:|---|---:|
| 1 | 20746 | 0 | 20746 | msg_seed_53 | 47 |
| 2 | 21624 | 20480 | 1144 | msg_seed_53 | 49 |
| 3 | 22502 | 21504 | 998 | msg_seed_53 | 51 |
| 4 | 20746 | 0 | 20746 | msg_seed_59 | 47 |
| 5 | 21624 | 20480 | 1144 | msg_seed_59 | 49 |

Weighted cache read: 58.2% (62464 / 107242); miss 44778.
