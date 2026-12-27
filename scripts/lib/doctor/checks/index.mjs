// scripts/lib/doctor/checks/index.mjs
// The checks of the doctor, in the order in which they are named, and of two that say the same
// about one file the earlier one is kept (joinRepeats in ../finding.mjs).
//
// CHECKS: Check[]. A new check is added here and nowhere else.
// registry(checks) -> Check[], frozen: throws a TypeError when one is not what the runner may run.
// Check = {
//   id               a fixed word, 'tracked-secrets'; never changed, because saved findings name it
//   group            'security' | 'work'
//   when             'quick' (files and git, runs in every scan) | 'full'
//   runsProjectCode  false. There is no other value: the scan never runs code of the project
//   needsNetwork     true: left out with --offline, and only then it gets ctx.fetch
//   needsDatabase    false
//   timeoutMs        its own limit; the scan's limit holds too
//   applies(ctx)     -> boolean, from ctx.repo, ctx.env and the like. false means that nothing it
//                    could look at exists: its saved results are removed, those of the machine too.
//                    So only when that is certain; when in doubt true
//   run(ctx)         -> Promise<CheckResult>; both are in ../run.mjs and ../context.mjs
// }
import { CONFIG } from './config-secrets.mjs'
import { GITHUB } from './github.mjs'
import { LEAKS } from './leaks.mjs'
import { OFFERS } from './offers.mjs'
import { PACKAGES } from './packages.mjs'
import { REPO_FILES } from './repo-files.mjs'
import { WORK } from './work.mjs'

export const CHECKS = registry([...CONFIG, LEAKS, ...REPO_FILES, ...PACKAGES, ...GITHUB, ...OFFERS, ...WORK])

export function registry(checks) {
  const need = (ok, check, what) => { if (!ok) throw new TypeError(`check ${check?.id}: ${what}`) }
  const ids = new Set()
  for (const check of checks) {
    need(/^[a-z][a-z0-9-]*$/.test(check?.id) && !ids.has(check.id), check, 'id is a fixed word of its own')
    ids.add(check.id)
    need(['security', 'work'].includes(check.group), check, 'group')
    need(['quick', 'full'].includes(check.when), check, 'when')
    need(check.runsProjectCode === false, check, 'a check may not run code of the project')
    need(check.needsDatabase === false, check, 'a check may not need a database')
    need(typeof check.needsNetwork === 'boolean', check, 'needsNetwork')
    need(Number.isSafeInteger(check.timeoutMs) && check.timeoutMs > 0, check, 'timeoutMs')
    need(typeof check.applies === 'function' && typeof check.run === 'function', check, 'applies and run are functions')
  }
  return Object.freeze([...checks])
}
