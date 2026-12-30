// hooks/register.js
// Shows the doctor's reminder in an Orca chat, which hides what a SessionStart hook says. The line comes from
// scripts/hooks/doctor-line.mjs and is the answer of a hidden command, so no model runs and the line is not sent to Claude.
// The command has to be run before the start of the session is answered: Claude Code 2.1.358 does not let a later one
// reach the hook below (`claude plugin test` does not show that). So the start waits for the script, about a tenth of a second.
// Everywhere else the hook in hooks.json shows it, and this stays silent: also in a Claude that another one started (CLAUDECODE).
let line = ''

async function show($, cwd) {
  try {
    if (!(await $.env.get('ORCA_STRUCTURED_SESSION')) || (await $.env.get('CLAUDECODE'))) return
    const { exitCode, stdout } = await $.process.run(['node', `${$.plugin.root}/scripts/hooks/doctor-line.mjs`, '--chat', cwd], { timeoutMs: 2000 })
    line = exitCode === 0 ? stdout.trim() : ''
    if (line) $.command.run({ command: 'doctor-line', args: '' }).catch(() => {}) // it waits for the end of the start
  } catch { /* a reminder must never get in the way of a session */ }
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    try { await $.command.register({ name: 'doctor-line', description: 'Shows the reminder of /tech-lead:doctor', isHidden: true }) } catch { /* then there is no line */ }
    await show($, e.cwd)
    return next(e)
  })
  // After /clear the event above does not come again.
  on('classic.SessionStart', { source: 'clear' }, async ($, e, next) => {
    await show($, e.cwd)
    return next(e)
  })
  on('command.run', { command: 'doctor-line' }, async () => ({ text: line, isTextDisplayOnly: true }))
}
