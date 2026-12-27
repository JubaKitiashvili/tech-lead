// scripts/lib/doctor/checks/work-stashes.mjs
// The check `stashes`: entries of 7 days or older with a file version that is in no branch and on no
// remote. An entry is up to three commits: the changed files, the staged ones (its second parent) and
// the untracked ones (its third). Compared by content alone: a version under another name is kept too.
import { finding } from '../finding.mjs'
import { isRefusal, typesOf, walkApart } from '../git-tips.mjs'
import { cannotTell, count, days, GONE, OLD, QUICK, rawLog, remotesOf, some } from './work-common.mjs'

const TARGET = { wt: null, name: 'stashes' }

export const stashes = {
  ...QUICK, id: 'stashes',
  async run(ctx) {
    const nothing = { done: [{ target: TARGET, findings: [] }], targets: [TARGET] }
    const old = (await entriesOf(ctx.repo)).filter(entry => ctx.now - entry.at >= OLD)
    if (!old.length) return nothing
    const remotes = remotesOf(ctx.repo), { unusable } = remotes
    const alone = await onlyHere(ctx.repo, old, remotes)
    if (!alone.length) return nothing
    if (unusable.length) {
      return { done: [], targets: null, notChecked: [cannotTell(unusable, `${count(alone.length, 'stash holds', 'stashes hold')} changes that may be only on this disk`)] }
    }
    const ages = alone.map(entry => ctx.now - entry.at), each = alone.map(({ index, at, files }) => `stash@{${index}} (${count(files, 'file')}, ${days(ctx.now - at)} old)`)
    const [one, them] = alone.length === 1 ? [true, 'it'] : [false, 'them']
    return {
      targets: [TARGET],
      done: [{ target: TARGET, findings: [finding({
        check: 'stashes', group: 'work', rule: 'stashes', target: TARGET, evidence: alone.map(entry => entry.oid), count: alone.length, cls: 'convenient', fix: 'keep-work',
        text: `${count(alone.length, 'stash holds', 'stashes hold')} changes that are in no branch and on no remote, ${one ? '' : 'the oldest '}from ${days(Math.max(...ages))} ago: ${some(each)}`,
        fixFacts: { steps: `look at ${them}, apply what you still need on a branch and commit it, and drop the rest` },
      })] }],
    }
  },
}

// [{index, oid, at, parents}]
async function entriesOf({ git }) {
  if (!await git(['for-each-ref', '--format=%(objectname)', 'refs/stash'])) return []
  const read = how => git(['rev-list', how, '--parents', '--timestamp', 'refs/stash', '--'])
  // Without a reflog only the newest is left.
  const out = await read('--walk-reflogs') || await read('--no-walk')
  return out.split('\n').map((line, index) => {
    const [time, oid, ...parents] = line.split(' ')
    return { index, oid, at: Number(time) * 1000, parents }
  })
}

// The entries with a version that nothing else holds, and in how many files: [{...entry, files}].
async function onlyHere({ git }, entries, { args, holding }) {
  const versions = new Map(entries.flatMap(({ oid, parents: [, staged, untracked] }) => [oid, staged, untracked]).filter(Boolean).map(oid => [oid, []]))
  let commit
  // --first-parent with --diff-merges: the changes of a merge against its first parent. The untracked files are a
  // commit without a parent, so all of them are shown.
  await git(['log', '--raw', '-z', '--diff-merges=separate', '--first-parent', '--root', '--no-walk', '--no-renames', '--no-abbrev', '--ignore-submodules=none', '--format=%H', '--stdin'], {
    input: `${[...versions.keys()].join('\n')}\n`,
    onStdout: rawLog((file, oid) => { if (!GONE(oid)) versions.get(commit).push({ file, oid }) }, line => { commit = line }),
  })
  const wanted = new Set([...versions.values()].flat().map(v => v.oid))
  if (wanted.size) {
    const readFrom = (revs, input) => {
      let rest = ''
      // --ignore-missing: before 2.45 a branch whose commit is not there ends git, whatever --missing says.
      return git(['rev-list', '--ignore-missing', '--objects', '--no-object-names', '--missing=print', ...revs], {
        timeoutMs: Infinity, input,
        onStdout: piece => {
          const lines = (rest + piece.toString('latin1')).split('\n')
          rest = lines.pop()
          for (const oid of lines) wanted.delete(oid.replace('?', ''))
        },
      })
    }
    try { await readFrom(['--branches', ...args]) } catch (e) {
      if (!isRefusal(e)) throw e
      // One damaged branch: then without it. An entry that is told although a branch has it is no loss.
      const tips = (await git(['for-each-ref', '--format=%(objectname)', 'refs/heads', ...holding.map(r => r.refs)])).split('\n').filter(Boolean), types = await typesOf(git, tips)
      await walkApart(tips.filter((_, i) => types[i]), input => readFrom(['--stdin'], input))
    }
  }
  return entries.map(entry => {
    const own = [entry.oid, ...entry.parents.slice(1)].flatMap(oid => versions.get(oid) ?? [])
    return { ...entry, files: new Set(own.filter(v => wanted.has(v.oid)).map(v => v.file)).size }
  }).filter(entry => entry.files > 0)
}
