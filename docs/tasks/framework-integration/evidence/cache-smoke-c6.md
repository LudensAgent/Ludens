# Real-provider prompt-cache smoke

Model: `deepseek-chat`. Calls: 12.

`Predicted prefix` is the offline C0-1 estimate; provider hit/miss tokens come from the provider response. They are different measurements and are shown side by side.

| Call | Note | Predicted prefix | Predicted bytes | Predicted ratio | Provider input | Provider hit | Provider miss | Actual hit ratio |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 1 |  | 0 | 0 | 0.0% | 390 | 256 | 134 | 65.6% |
| 2 |  | 194 | 415 | 48.7% | 463 | 256 | 207 | 55.3% |
| 3 |  | 255 | 619 | 55.6% | 536 | 384 | 152 | 71.6% |
| 4 |  | 316 | 823 | 60.8% | 609 | 384 | 225 | 63.1% |
| 5 |  | 377 | 1027 | 64.9% | 682 | 512 | 170 | 75.1% |
| 6 | workspace commit | 438 | 1231 | 68.2% | 755 | 512 | 243 | 67.8% |
| 7 |  | 499 | 1435 | 71.0% | 828 | 640 | 188 | 77.3% |
| 8 |  | 560 | 1639 | 73.3% | 901 | 767 | 134 | 85.1% |
| 9 |  | 621 | 1843 | 75.3% | 974 | 768 | 206 | 78.9% |
| 10 |  | 682 | 2047 | 77.0% | 1047 | 896 | 151 | 85.6% |
| 11 |  | 207 | 342 | 18.6% | 1110 | 896 | 214 | 80.7% |
| 12 |  | 210 | 342 | 18.8% | 1110 | 896 | 214 | 80.7% |

## Summary

- Mean predicted ratio (call 2+): 57.5%.
- Mean provider hit ratio (call 2+): 74.7%.
- Final token calibration factor: 1.184.
- Totals: input 9405, cache hit 7167, cache miss 2238, output 659.

- Cost not computed: no unit prices were supplied. Use the account's current price sheet with the reported hit/miss tokens.
