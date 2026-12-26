// scripts/lib/doctor/git-commands.mjs
// The git commands the doctor may run, with every option each of them may get.
//
// checkedArgs(args, vars) -> [string]: args for git, with the options that must stand in front put
//   in. A TypeError for a command, an option or a form that COMMANDS does not know, and for a
//   variable in vars (the extra environment of one call) that VAR_NAMES does not name.

// The variables one call may add. None of them can name a program or undo a
// setting that git-read.mjs makes.
const VAR_NAMES = /^GIT_(?:(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL|DATE)|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/

// A format of our own: not empty, it holds a % or starts with format:, so that git does not look
// the name up in the project's settings. No signature (starts gpg) and no description (starts git).
const FORMAT = String.raw`(?:|(?=t?format:|[\s\S]*%)(?![\s\S]*%[-+ ]?(?:G|\(describe))[\s\S]*)`
const REF_FORMAT = String.raw`=(?![\s\S]*(?:signature|describe))[\s\S]*`
const RANGE = '--all|--not|--stdin|--(?:branches|remotes|tags|glob|exclude)(?:=.*)?|--reflog|-\\d+|-n|--max-count=\\d+|--(?:since|until|after|before)=.*'
  + '|--(?:no-)?merges|--first-parent|--no-walk|--reverse|--(?:topo|date|author-date)-order|--boundary'
const only = (...options) => new RegExp(`^(?:${options.join('|')})$`)

// Each command the doctor runs: `options`, every option it may get, spelled out, because git also
// takes any clear beginning of one; `first`, what goes in front; `check`, what else must hold.
// An option that starts a program of the project, prints a patch or writes does not belong here.
const COMMANDS = {
  // Without dirty, git starts a second git in each submodule.
  status: {
    options: only(
      '--porcelain(?:=(?:v?[12]))?', '-z', '--branch', '--untracked-files=(?:all|normal|no)', '--no-renames',
      '--ignored(?:=\\w+)?', '--ignore-submodules=(?:dirty|all)',
    ),
    first: ['--ignore-submodules=dirty'],
    check: ({ options }) => options.some(o => o.startsWith('--porcelain')),
  },
  // The format in front replaces the project's format.pretty; the caller's own comes later and wins.
  log: {
    options: only(
      RANGE, '--raw', '--name-only', '--name-status', '-z', '-c', '--diff-merges=separate', '--root', '--no-renames', '--no-abbrev',
      '--diff-filter=\\w+', '--ignore-submodules=\\w+', '--walk-reflogs', `--(?:format|pretty)=${FORMAT}`,
    ),
    first: ['--no-ext-diff', '--no-textconv', '--format=medium'],
    // Alone, these two ask for a patch. Not -m: log.diffMerges says what it does, and remerge runs merge drivers.
    check: ({ options }) => !options.some(o => o === '-c' || o.startsWith('--diff-merges')) || options.some(o => /^--(?:raw|name-only|name-status)$/.test(o)),
  },
  'rev-list': { options: only(
    RANGE, '--objects', '--missing=print', '--parents', '--children', '--timestamp', '--count', '--walk-reflogs',
    '-g', '--no-object-names', '--left-right', '--ignore-missing',
  ) },
  'rev-parse': { options: only(
    '--verify', '--quiet', '-q', '--short(?:=\\d+)?', '--is-[a-z-]+', '--absolute-git-dir', '--git-dir',
    '--git-common-dir', '--git-path', '--show-(?:toplevel|prefix|cdup|object-format)', '--path-format=\\w+',
    '--abbrev-ref', '--symbolic-full-name',
  ) },
  'cat-file': { options: only('-[ptse]', '--batch(?:-check)?(?:=.*)?', '--buffer', '--unordered', '-[zZ]') },
  'ls-files': { options: only(
    '-[sztcoivu]',
    '--(?:stage|cached|others|ignored|deleted|unmerged|exclude-standard|full-name|directory|no-empty-directory|error-unmatch)',
  ) },
  'ls-tree': { options: only('-[zrtdl]', '--(?:long|name-only|object-only|full-tree|full-name)') },
  'for-each-ref': { options: only(
    `--format${REF_FORMAT}`, `--sort${REF_FORMAT}`, '--count=\\d+', '--(?:no-)?(?:contains|merged)(?:=.*)?',
    '--points-at=.*', '--exclude=.*',
  ) },
  'merge-base': { options: only('--is-ancestor', '--all', '-a', '--octopus') },
  'check-attr': { options: only('-z', '--stdin', '-a', '--all', '--cached') },
  cherry: { options: only('-v') },
  // Only staged and saved versions, so that no file is opened. No O (a pager) and no f (a file).
  grep: {
    options: only(
      '--cached', '--no-textconv', '-[zoawEFGPinlLhHcqvI]+', '-e',
      '--(?:and|or|not|all-match|full-name|line-number|column|only-matching|null|text|ignore-case|word-regexp|name-only|count)',
    ),
    values: ['-e'],
    first: ['--no-textconv'],
    check: ({ options }) => options.includes('--cached'),
  },
  config: {
    options: only(
      '--(?:get|get-all|get-regexp|list)', '-l', '-z', '--null', '--name-only', '--show-(?:origin|scope)',
      '--type=(?:bool|int|bool-or-int|path)', '--bool', '--local', '--worktree',
    ),
    check: ({ options }) => options.some(o => /^(?:--get.*|--list|-l)$/.test(o)),
  },
  remote: {
    options: only('--push', '--all'),
    check: ({ words, args }) => args.length === 0 || (args[0] === 'get-url' && words.length === 2),
  },
  worktree: { options: only('--porcelain', '-z'), check: ({ args }) => args[0] === 'list' },
  'symbolic-ref': { options: only('--quiet', '-q', '--short'), check: ({ words }) => words.length === 1 },
  // Writes one object, so never into the project.
  'commit-tree': { options: only('-p', '-m'), values: ['-p', '-m'], check: ({ vars }) => Boolean(vars?.GIT_OBJECT_DIRECTORY) },
}

export function checkedArgs([command, ...args], vars) {
  for (const name of Object.keys(vars ?? {})) if (!VAR_NAMES.test(name)) throw new TypeError(`git: ${name} may not be set`)
  const known = Object.hasOwn(COMMANDS, command ?? '') ? COMMANDS[command] : null
  if (!known) throw new TypeError(`git ${command}: not a command the doctor may run`)
  const options = [], words = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') { words.push(...args.slice(i + 1)); break }
    if (!args[i].startsWith('-')) { words.push(args[i]); continue }
    if (!known.options.test(args[i])) throw new TypeError(`git ${command}: an option the doctor may not use: ${args[i]}`)
    options.push(args[i])
    if (known.values?.includes(args[i])) i++
  }
  if (known.check && !known.check({ options, words, args, vars })) throw new TypeError(`git ${command}: not a form the doctor may use`)
  return [command, ...(known.first ?? []), ...args]
}
