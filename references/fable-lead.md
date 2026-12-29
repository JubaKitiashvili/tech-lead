# When Fable 5.2 leads

Read this only on a Fable 5.2 main session. Where it differs from `SKILL.md`,
this file wins, also for "You write it" in its table of goals.

Fable plans, decides, reviews and synthesizes, and no delegate runs on Fable.

| Session model | Use it for |
|---|---|
| Opus 5.6 | The default, for everything not in the next row. |
| Fable 5.2 | Leading many agents; days of unattended work. |

- **Fable decides, Opus writes.** For code that needs judgment, Fable settles
  the approach, the tradeoffs, the boundaries and what done means in the
  brief; a general-purpose agent with `model: "opus"` writes the code and
  returns any decision the brief did not settle. Fable writes code itself only
  when deciding and writing cannot be separated, or for an edit of a few tool
  calls.
- **Effort.** `high` is the working level; go above it only for the one turn
  that needs it, such as reconciling a split panel. At `xhigh` and `max` Fable
  starts subagents to review its own work, which the panel and the Codex peer
  already do.
- **The same problem twice:** change the approach, get the independent look, and
  for a coding problem offer the owner a move to Opus 5.6.
