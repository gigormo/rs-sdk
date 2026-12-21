---
description: Handover update
argument-hint: "[focus]"
---
Our context window is running low. Update these two files for the next agent:
1. `/bots/HANDOVER.md` (overwrite)

$1

## `/bots/HANDOVER.md` — Session State (OVERWRITE)
- **Overwrite** the entire file; never append session history.
- Keep exact section order: `Status`, `Tasks`, `Verification`, `Facts & gotchas`, `Agreements`.
- **Tasks:** Ordered list of decisions and pointers only. If a step is documented elsewhere, name the doc/section — do not restate it.
- **Open user questions** (put under `Status` or `Tasks`): one compact line each with enough context to answer without re-investigating. Delete once answered.
- **Prune aggressively:** Delete anything resolved since the last handover.
- **Hard limit:** ≤ ~100 lines total. When in doubt, cut.
