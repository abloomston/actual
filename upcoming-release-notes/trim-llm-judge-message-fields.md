---
category: Enhancements
authors: [abloomston]
---

Send only the fields an LLM categorization judge can use (amount, date, imported payee and notes) instead of whole transaction objects, which cuts an outgoing judge request by roughly 80% and fails loudly if a required field ever changes shape
