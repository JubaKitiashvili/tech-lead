// tests/doctor/stack-fixture.mjs
// Repositories with a branch on a branch, for the tests of what an upper one that was merged did with the lower.
//
// stack(t, feature, clean, {base}?) -> repo: `feature` with these files, and `clean` on top of it, which was squash-merged;
//   null deletes a file
// stackOnMoved(t, build, {feature, main, base}?) -> repo: the same, where main went on in between and build(r) makes the
//   commits of `clean`, 26 to 27 days ago. main's version is on the remote before `clean` is
// mergeMain(r, day, how?): a merge of main into the branch that is checked out
// REWRITE, MAIN: base.txt as `feature` and as main have it, when nothing else is said
import { ago, branch, cloned, copied, gitAt, lines, pushMain, save } from './work-fixture.mjs'

export function stack(t, feature, clean, { base } = {}) {
  const r = cloned(t, base)
  branch(r, 'feature', [[30, feature]]); r.git('checkout', '-q', '-b', 'clean', 'feature')
  for (const [file, text] of Object.entries(clean)) if (text === null) r.git('rm', '-q', file); else r.write(file, text)
  r.commit('clean', { date: ago(29) }); r.git('checkout', '-q', 'main')
  r.git('merge', '-q', '--squash', 'clean'); r.commit('clean (#1)', { date: ago(20) }); pushMain(r)
  return r
}

export const REWRITE = lines(60, Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i, `rewritten ${i}`])))
export const MAIN = lines(60, { 40: 'main went on' })
const begun = new Map() // what many cases begin with is made once and copied
export function stackOnMoved(t, build, { feature = { 'base.txt': REWRITE }, main = { 'base.txt': MAIN }, base } = {}) {
  const key = JSON.stringify([feature, main, base])
  if (!begun.has(key)) {
    const r = branch(cloned(undefined, base), 'feature', [[30, feature]])
    save(r, 28, main); pushMain(r); r.git('checkout', '-q', '-b', 'clean', 'feature')
    begun.set(key, r)
  }
  const r = copied(t, begun.get(key)); build(r); r.git('checkout', '-q', 'main')
  save(r, 21, { 'meanwhile.txt': 'x\n' })
  try { r.git('merge', '-q', '--squash', 'clean') } catch { r.git('checkout', 'clean', '--', '.') }
  r.commit('clean (#1)', { date: ago(20) }); pushMain(r)
  return r
}
export const mergeMain = (r, day, how = []) => gitAt(r, day, 'merge', '-q', '--no-edit', ...how, 'main')
