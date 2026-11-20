# KB1 token hysteresis — live saturated run (after)

Model: `deepseek-chat`. Calls: 8. Seed messages: 100.
Deliberate profile: input budget 48,000, history high/low 80/56, tail ratio default.
Key was read from `DEEPSEEK_API_KEY` and is not recorded.

| Call | input | cache read | cache miss | first difference | history first | first seq | history msgs | trimmed | trim reasons |
|---:|---:|---:|---:|---|---|---|---:|---:|---|
| 1 | 18552 | 0 | 18552 | none | msg_seed_58 | 59 | 42 | 33 | over_limit:33 |
| 2 | 19430 | 18432 | 998 | history@42 | msg_seed_58 | 59 | 44 | 33 | over_limit:33 |
| 3 | 20308 | 19328 | 980 | history@44 | msg_seed_58 | 59 | 46 | 33 | over_limit:33 |
| 4 | 21186 | 19968 | 1218 | history@46 | msg_seed_58 | 59 | 48 | 9 | over_limit:9 |
| 5 | 22064 | 20864 | 1200 | history@48 | msg_seed_58 | 59 | 50 | 9 | over_limit:9 |
| 6 | 22942 | 21760 | 1182 | history@50 | msg_seed_58 | 59 | 52 | 9 | over_limit:9 |
| 7 | 18552 | 0 | 18552 | history@0 | msg_seed_70 | 71 | 42 | 21 | over_limit:21 |
| 8 | 19430 | 18432 | 998 | history@42 | msg_seed_70 | 71 | 44 | 21 | over_limit:21 |
