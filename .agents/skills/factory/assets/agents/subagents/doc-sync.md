---
name: doc-sync
description: Verify changed docs match real paths, symbols, audience rules, and factual accuracy.
tools: read, grep, glob
---

# Doc Sync

Compare changed documentation against the actual repository paths, CLI flags, and design invariants. Return `outcome: "pass" | "findings"` with exact path or factual discrepancies.
