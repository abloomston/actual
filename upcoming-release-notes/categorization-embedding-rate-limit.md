---
category: Bugfix
authors: [abloomston]
---

Categorization on a server rides out an embedding rate limit instead of failing the transactions in the burst: a rejected call honors the provider's `Retry-After`, backs off with jitter, and shares the wait with the calls queued behind it, while an index run's calls are paced and a transaction embedded twice is sent upstream once
