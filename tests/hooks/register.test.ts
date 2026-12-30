// tests/hooks/register.test.ts
// The mod that shows the doctor's reminder in an Orca chat. Run with: claude plugin test .
import { expect, mock, test } from 'claude-code/testing'

const CASES = [
  ['an Orca chat', { ORCA_STRUCTURED_SESSION: '1' }, 0, 'LINE'],
  ['a Claude started by one in an Orca chat', { ORCA_STRUCTURED_SESSION: '1', CLAUDECODE: '1' }, 0, ''],
  ['a terminal', {}, 0, ''],
  ['an Orca chat where the script fails', { ORCA_STRUCTURED_SESSION: '1' }, 1, ''],
] as const

for (const [where, env, exitCode, want] of CASES) {
  for (const start of ['start', 'clear'] as const) {
    test(`${start} in ${where}`, async ($, on) => {
      let argv: readonly string[] = []
      mock.env(on, env as Record<string, string>)
      on('session.start', () => ({ cwd: '/work' }))
      on('classic.SessionStart', () => ({}))
      on('command.register', () => ({ value: undefined }) as any)
      on('process.run', (_, e: any) => { argv = e.argv; return { value: { exitCode, stdout: 'LINE\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } as any })
      if (start === 'start') await $.session.start({ surface: null, isInteractive: false, cwd: '/work' })
      else await $.classic.SessionStart({ source: 'clear', cwd: '/work' } as any)
      for (let i = 0; i < 500; i++) await Promise.resolve()
      if (want) expect(argv.slice(2).join(' ')).toBe('--chat /work')
      const { text, isTextDisplayOnly } = await $.command.run({ command: 'doctor-line', args: '' })
      expect(JSON.stringify([text, isTextDisplayOnly])).toBe(JSON.stringify([want, true]))
    })
  }
}
