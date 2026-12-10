---
category: Enhancements
authors: [abloomston]
---

Compute a transaction's category-embedding from only the fields that describe the purchase (amount, date, imported payee and notes) rather than the whole database record, which shrinks an embedding request for a bank-imported transaction by roughly 90%, and rebuild a budget's embedding index when the prompt or embedding model that produced it changes
