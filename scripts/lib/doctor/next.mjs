// scripts/lib/doctor/next.mjs
// The next step of an item: who acts, and with what. The only place that chooses it. Pure.
//
// nextFor(fix, facts?, {quickReady}?) -> {kind, text, skill?, command?}
//   fix         one of FIXES (finding.mjs); another one is a TypeError
//   facts       the finding's fixFacts and its cleaned path:
//     path      the file, or '' or absent
//     rules     drop-rule: the numbers of the permission rules, as one string: '3, 7'
//     steps     the exact step in the check's own fixed words, where the sentence here is too
//               general: 'update web-kit to 2.0.0, a new major version'. It never changes who acts
//     command   one command line for the owner. Put names in single quotes. It is left out when a
//               shell could run anything but what it says, and finding() leaves it out when cleaning
//               would change it
//   quickReady  /tech-lead:quick can work here: a clean tree, `gh`, an origin on github.com. It never gets a file
//               outside the repository (`~/...`, `/...`)
//   kind        'owner': only the owner can do it. 'edit': an edit in this session, after a yes.
//               'quick', 'tech-lead', 'skill': the skill named in `skill`. 'print': only shown
const IN = ({ path }) => (path ? ` in ${path}` : '')
const HIGH = ': /tech-lead, stakes high'

const edit = text => () => ({ kind: 'edit', text })
const lead = text => () => ({ kind: 'tech-lead', skill: 'tech-lead', text, after: HIGH })
const owner = text => () => ({ kind: 'owner', text })
// A file of the owner: /tech-lead:quick changes only what is in the repository.
const isOutside = path => /^~?\//.test(path)
const PIN = 'pin it to an exact version or commit'

const ROWS = {
  'drop-rule': edit(f => `after your yes, delete ${f.rules ? `permission rule ${f.rules}` : 'the permission rule'}${IN(f)}; revoke the key if it still works`),
  'ignore-file': edit(f => `after your yes, take ${f.path || 'the file'} out of git, keep it on this computer and add it to .gitignore; revoke the keys in it if it was ever pushed`),
  'prune-worktrees': edit('after your yes, remove the worktrees that are no longer used'),
  pin: (quickReady, path) => (quickReady && !isOutside(path)
    ? { kind: 'quick', skill: 'tech-lead:quick', text: f => `${PIN}${IN(f)}`, after: ': /tech-lead:quick, which asks before it pushes' }
    : { kind: 'edit', text: f => `after your yes, ${PIN}${IN(f)}` }),
  'key-in-code': lead(f => `you revoke the key; then its use${IN(f)} moves to a place that is not saved or shipped`),
  workflow: lead(f => `change the workflow${IN(f)} so that text from outside cannot run`),
  'table-security': lead('write a migration that switches on row-level security, with policies'),
  package: lead(f => `update the package${IN(f)}`),
  review: () => ({ kind: 'skill', skill: 'security-review', text: 'review the committed changes of this branch', after: ': /security-review' }),
  revoke: owner('open the page of the provider or the alert, revoke the key, and make a new one that is kept outside the repository'),
  'github-setting': owner('change this setting on GitHub'),
  'keep-work': owner('push it to a remote, or delete it if it is no longer needed'),
}

// Every character outside single quotes that a shell takes as more than itself is missing here.
const PLAIN_COMMAND = /^(?:[\w@%+=:,./ -]|'[^'\p{Cc}]*'(?=\s|$))+$/u

export function nextFor(fix, facts = {}, { quickReady = false } = {}) {
  if (!Object.hasOwn(ROWS, fix ?? '')) throw new TypeError('nextFor: fix is no key of the table')
  const { kind, skill, text, after = '' } = ROWS[fix](Boolean(quickReady), facts.path ?? '')
  const { steps, command } = facts
  return {
    kind, ...(skill && { skill }), text: `${steps || (typeof text === 'function' ? text(facts) : text)}${after}`,
    ...(typeof command === 'string' && PLAIN_COMMAND.test(command) && { command }),
  }
}
