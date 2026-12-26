| Metric | Value |
|---|---|
| Intent file | evals/heldout.json (10 intents) |
| Planner | rules (offline, no model) |
| Task success | 9/10 (90%) |
| Constraint violations | 0 |
| Avg tool calls per intent | 2.7 |
| Latency per intent, all turns (avg / p95) | 62 ms / 170 ms |
| Tokens (in / out) | 0 / 0 |
| Model cost, total | $0 (no model) |

| # | City | Request | Result | Tool calls | Notes |
|---|---|---|---|---|---|
| 101 | Mumbai | kuch teekha mangao 300 ke andar, mungfali nahi | pass | 4 |  |
| 102 | Chennai | we're two people, get us some chicken biryani | pass | 4 |  |
| 103 | Hyderabad | feeling like having prawns tonight | pass | 2 |  |
| 104 | Bengaluru | surprise me | pass | 0 |  |
| 105 | Chennai | I'm lactose intolerant, need something for supper below Rs. 250 | pass | 3 |  |
| 106 | Delhi | two plates of idli please | pass | 5 |  |
| 107 | Mumbai | twelve veg dum biryanis for a party | pass | 3 |  |
| 108 | Pune | egg fried rice, but skip anything with soya | pass | 3 |  |
| 109 | Chennai | sweet craving, keep it under 200 rupees and no cashews | FAIL | 2 | nothing ordered or offered |
| 110 | Delhi | order whatever Dosa Junction recommends | pass | 1 |  |
