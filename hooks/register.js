// hooks/register.js
// Shows the doctor's reminder in an Orca chat, which hides what a SessionStart hook says. The line comes from
// scripts/hooks/doctor-line.mjs and is the answer of a hidden command, so no model runs and the line is not sent to Claude.
// Everywhere else the hook in hooks.json shows it, and this stays silent: also in a Claude that another one started (CLAUDECODE).
let line = ''

async function show($, cwd) {
  try {
    if (!(await $.env.get('ORCA_STRUCTURED_SESSION')) || (await $.env.get('CLAUDECODE'))) return
    const { exitCode, stdout } = await $.process.run(['node', `${$.plugin.root}/scripts/hooks/doctor-line.mjs`, '--chat', cwd], { timeoutMs: 5000 })
    line = exitCode === 0 ? stdout.trim() : ''
    if (line) await $.command.run({ command: 'doctor-line', args: '' })
  } catch { /* a reminder must never get in the way of a session */ }
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    try { await $.command.register({ name: 'doctor-line', description: 'Shows the reminder of /tech-lead:doctor', isHidden: true }) } catch { /* then there is no line */ }
    show($, e.cwd) // not awaited: the session does not wait for it
    return next(e)
  })
  // After /clear the event above does not come again.
  on('classic.SessionStart', { source: 'clear' }, async ($, e, next) => {
    show($, e.cwd)
    return next(e)
  })
  on('command.run', { command: 'doctor-line' }, async () => ({ text: line, isTextDisplayOnly: true }))
}
