# KB4 saturated-token attribution

Model: `deepseek-chat`. Calls: 5. Seed messages: 100.

Deliberate profile: input budget 48,000, history high/low 80/56, tail ratio default.
Key was read from `DEEPSEEK_API_KEY` and is not recorded.

| Call | input | cache read | cache miss | output | first difference | history first | first seq | history msgs | trimmed | trim reasons | unread |
|---:|---:|---:|---:|---:|---|---|---|---:|---:|---|---|
| 1 | 22941 | 0 | 22941 | 64 | none | msg_seed_48 | 49 | 52 | 23 | over_limit:23 | 1-25 |
| 2 | 22941 | 0 | 22941 | 64 | history@0 | msg_seed_50 | 51 | 52 | 25 | over_limit:25 | 1-25 |
| 3 | 22941 | 0 | 22941 | 64 | history@0 | msg_seed_52 | 53 | 52 | 27 | over_limit:27 | 1-25 |
| 4 | 22941 | 0 | 22941 | 64 | history@0 | msg_seed_54 | 55 | 52 | 5 | over_limit:5 | 1-49 |
| 5 | 22941 | 0 | 22941 | 64 | history@0 | msg_seed_56 | 57 | 52 | 7 | over_limit:7 | 1-49 |

## Summary

- Weighted cache read ratio: 0.0% (0 / 114705).
- Cache miss tokens: 114705.
- Cost not computed: no unit prices were supplied.
