---
description: Handover update
argument-hint: "[focus]"
---
Our context window is running low. Update these two files for the next agent:
1. `/bots/HANDOVER.md` (overwrite)
2. `/bots/<botname>/lab_log.md` (append only — replace `<botname>` with the active bot name from this session)

Optional focus: $1 (if empty or still says `$1`, cover everything active from this session).

## 1. `/bots/HANDOVER.md` — Session State (OVERWRITE)
- **Overwrite** the entire file; never append session history.
- Keep exact section order: `Status`, `Tasks`, `Verification`, `Facts & gotchas`, `Agreements`, `Git state`.
- **Tasks:** Ordered list of decisions and pointers only. If a step is documented elsewhere, name the doc/section — do not restate it. Never repeat rules from `.pi/SYSTEM.md`.
- **Open user questions** (put under `Status` or `Tasks`): one compact line each with enough context to answer without re-investigating. Delete once answered.
- **Prune aggressively:** Delete anything resolved since the last handover. If a gotcha is now a permanent rule, move it to its permanent home and remove it from `HANDOVER.md`.
- **Hard limit:** ≤ ~100 lines total. When in doubt, cut.

## 2. `/bots/<botname>/lab_log.md` — Durable Learnings (APPEND ONLY)
- Records the **"why" and discoveries**, never current task state (that goes in `HANDOVER.md`).
- **Skip appending** if this session produced no genuinely new learnings (no filler entries).
- Otherwise, **append** one new entry to the very bottom of the file. Never edit, summarize, or overwrite earlier entries.
- Entry format (≤ ~25 lines total; omit any empty sub-label):
  ```markdown
  ## YYYY-MM-DD — <short focus/topic>
  - **Findings:** Non-obvious discoveries, root causes, quirks, or verified behaviors.
  - **Tried & Failed:** Approaches that failed and *why* (prevents repeats).
  - **Decisions:** Choices made this session + brief rationale.
  - **Graduated:** Gotchas moved to permanent docs/rules (name destination).
