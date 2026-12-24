---
description: lab_log update
argument-hint: "[focus]"
---
Our context window is running low. Update these two files for the next agent:
1. `bots/<botname>/lab_log.md` (append only — replace `<botname>` with the bot's name from this session)

$1

## `bots/<botname>/lab_log.md` — Durable Learnings (APPEND ONLY DO NOT READ)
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
