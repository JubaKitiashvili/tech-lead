# Other commands of /tech-lead:doctor

Each is one call of `node "${CLAUDE_PLUGIN_ROOT}/scripts/doctor.mjs"` with the
words below, then one short answer in the user's language, and stop. Take ids and
numbers only as the user gave them; run nothing for a word that is no id
(`sec-1234abcd`, `work-1234abcd`) and no number. `--dir` goes with all but `all`.

When `snooze` or `accept` answers `changed`, nothing was saved: the item has changed
since the last report that showed it. Offer a new scan.

| The user says | Words | Then |
|---|---|---|
| `snooze <id> <days>` | `snooze <id> <days>` | Say what is hidden (`text`) and until which day. 1 to 365 days, an urgent item 14 at most. It comes back earlier when something new joins it |
| `accept <id>` | `accept <id>` | Say what is closed (`text`), and that it comes back when something new joins it. When the user says why, add `revoked`, `not-used`, `test-data`, `placeholder`, `public-by-design` or `wrong-match`; the reason is `accepted-risk` without one. No other text goes into the call |
| `off`, `on` | `off`, `on` | The line at the start of a session, in this project |
| `off all`, `on all` | `off all`, `on all` | The same for every project. `off all` also ends the daily look at them |
| `all` | `all` | Up to a minute. Print the table below |

For `all`, print one row for each entry of `projects`, in the given order: name,
`urgent`, `to_look` (possibly urgent, nobody checked them yet), `important`,
`convenient`, `last_full` ("never" when it is null), and "reminder off" where it
says so. Projects with nothing in the four counts go into one line together, by
number. With `old`, add that the numbers are from `last_look`. `this_computer` counts what
belongs to no project, such as your user settings: one line of its own when a count
is over 0. With `not_looked` over 0, say how many projects could not be looked at. This
is the ten-second look at files and git, so say that a full check is
`/tech-lead:doctor` in that project, and name the first one to go to. Look into no
other project yourself.
