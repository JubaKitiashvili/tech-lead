# High-Stakes Panel Protocol

This protocol applies to decisions that are expensive to reverse:
architecture and data-model choices, security-sensitive designs, public API
shapes, and migration strategies. Every tech-lead entry point runs it the
same way: the root skill, `/tech-lead:panel`, and the loop.

## 1 · Brief

Write ONE self-contained brief to a file, following `briefing-template.md`:

- Write it to your scratchpad directory, or to
  `<P>/.tech-lead/briefs/<id>-panel.md` in loop mode, where `<id>` is the
  item's id. Pass the path as an absolute path.
- List 2–5 options with stable ids.
- Keep the brief neutral: no preferred option, and no wording, ordering, or
  level of detail that favours one.

Both seats read the same file.

## 2 · Seats (in parallel)

- **Workflow opted in:**
  `Workflow({name: "tech-lead:panel-seats", args: {briefPath, options}})`.
  - **Seat A** is `tech-lead:deep-reasoner` on Opus at effort `xhigh`, in a
    fresh context. Pass `seatEffort: "max"` only for a decision where you
    want the extra depth despite the documented overthinking risk, such as a
    security design. If Opus returns nothing, the seat retries once on
    Sonnet at `high`. That fallback is a documented exception to the reflex
    rules, and the result reports it. The retry helps with an Opus-only
    usage limit, not with session or weekly limits, which every model
    shares.
  - **Seat B** is Codex. It runs `--wait`, read-only, `--effort xhigh`, and
    gets the options in reversed order.
  - The workflow returns `agreement`, computed in code.
- **Otherwise** (not opted in, or the workflow says "not found"): send two
  Agent calls in one message, and keep the agent id each returns.
  - Seat A, `tech-lead:deep-reasoner`. Prompt: "Read the brief at
    `<path>` and answer it. Options: `<list>`."
  - Seat B, `codex:codex-rescue`. Prompt, in order:
    1. `--wait --effort xhigh --fresh`
    2. the line "Read-only: do not add --write; Codex must not modify files."
    3. "Forward to Codex as written: Read the brief at `<path>` and answer it.
       Options: `<reversed list>`. End with 'RECOMMENDATION: `<id>`'."

## 3 · Independence

- Never show either seat the other's answer.
- Never reveal a preferred option.
- Never use `subagent_type: "fork"` for a seat.

## 4 · Empty seat

Seat B is empty when any of these holds:

- `codex:codex-rescue` is absent from the agent types;
- its output is empty;
- its output starts with `SEAT-EMPTY:`;
- its output is a job id, or a queued or background notice, rather than an
  analysis.

When seat B is empty, run with seat A alone and tell the user why the second
seat was empty.

**`seatB.unmapped: true` may not be an empty seat.** Codex returned text, and
the step that turns it into fields failed. Read `seatB.raw`. If it is an
analysis, take its RECOMMENDATION line and compare it with seat A yourself;
the workflow's `agreement` did not count it, and say so when you present the
panel. If it is a job notice or an error, the seat is empty.

Seat A is empty when its verdict is still null after the retry. With one seat,
say which seat was empty and why.

**`no-seats`.** If `seatB.unmapped` is true, read `seatB.raw` first: when it is
an analysis, one seat did answer, so present it as seat B alone. Otherwise no
panel ran: say so, do not present a recommendation as panel-backed, and offer
to re-run the panel.

## 5 · Synthesis

**Agreement is corroboration, not proof.** A shared wrong assumption produces
agreement too.

**Disagreement.** Where the seats disagree, the disagreement itself is the
finding.

1. Compare the seats' load-bearing assumptions to find the one that differs.
2. Resolve it with codebase evidence, or with one targeted follow-up to a
   single seat:
   - **Seat A:** use `SendMessage` to its agent id (Agent form), or a fresh
     `tech-lead:deep-reasoner` call with a brief narrowed to the assumption.
   - **Seat B:** every follow-up repeats the full Codex prefix:
     `--wait --effort xhigh`, the read-only line, and a brief file path. Add
     `--fresh` for a new question, or `--resume` to continue. Codex does not
     remember its earlier answer unless you pass `--resume`. `SendMessage`
     to seat B's agent reaches only the forwarding wrapper, not Codex.
3. Never include the other seat's answer, or your own leaning, in a
   follow-up.

## 6 · Present

Present the decision to the user:

- your recommendation, as the tech lead;
- each seat's answer in one or two sentences, with the model it ran on;
- the agreement status, and what it does and does not establish;
- what would flip the decision.

The decision belongs to the user. Do not implement it until they have chosen.
