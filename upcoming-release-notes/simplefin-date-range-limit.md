---
category: Bugfix
authors: [abloomston]
---

Keep SimpleFIN requests inside the bridge's 90-day date range limit instead of being refused with HTTP 402 and no transactions: a range that overshoots only because it runs to the start of next month is narrowed, a longer history is requested in windows and merged back together, and a bridge that refuses the range anyway now reports its own limit instead of a generic server error.
