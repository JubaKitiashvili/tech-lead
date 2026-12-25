// scripts/lib/doctor/checks/work-versions.mjs
// Which file versions commits hold, for many commits with a few calls of git. Paths are latin1 strings,
// one character per byte. A version is {oid, mode}.
//
// changesOf(git, revs, take, options?) -> Promise: take({oid, tree, at, files: [{file, oid, mode, was}]}) for each
//   commit that revs (arguments for `log`) name, the newest first: what it changed against all its
//   parents, of a merge only what no parent has. at: milliseconds; was: as in rawLog. When it throws,
//   take had all that were read before
// versionsAt(git, wants) -> Promise<[Map(file -> version) | null]>: for each {tree, files} the versions these files have in
//   this tree (an id, or '<commit>^{tree}'); a file that is not there is left out. null: a part of
//   the tree is not in this clone or not readable. One call per level of folders, because `ls-tree`
//   takes one tree at a time, and a path of the project may not stand in an argument
import { rawLog } from './work-common.mjs'

const RAW = ['--raw', '-z', '-c', '--no-renames', '--no-abbrev', '--ignore-submodules=none', '--format=%H %T %ct']
const FOLDER = '40000'

export async function changesOf(git, revs, take, options = {}) {
  let commit = null
  const finish = () => { if (commit) take(commit); commit = null }
  await git(['log', ...RAW, ...revs, '--'], {
    ...options,
    onStdout: rawLog((file, oid, mode, was) => { commit.files.push({ file, oid, mode, was }) }, line => {
      finish()
      const [oid, tree, seconds] = line.split(' ')
      commit = { oid, tree, at: Number(seconds) * 1000, files: [] }
    }),
  })
  finish()
}

export async function versionsAt(git, wants) {
  const found = wants.map(() => new Map())
  let level = wants.flatMap(({ tree, files }, i) => (files.length ? [{ tree, i, prefix: '', files }] : []))
  while (level.length) {
    const byTree = Map.groupBy(level, x => x.tree), trees = [...byTree.keys()]
    level = []
    let next = 0
    await readObjects(git, trees, body => {
      const asked = byTree.get(trees[next++]).map(x => ({ ...x, below: Map.groupBy(x.files, file => file.slice(x.prefix.length).split('/', 1)[0]) }))
      if (!body) { for (const { i } of asked) found[i] = null; return }
      for (const { name, mode, oid } of entriesOf(body, asked)) {
        for (const { i, prefix, below } of asked) {
          const files = below.get(name)
          if (!files || !found[i]) continue
          const own = prefix + name
          if (mode !== FOLDER) { if (files.includes(own)) found[i].set(own, { oid, mode }) } else {
            const inside = files.filter(file => file !== own)
            if (inside.length) level.push({ tree: oid, i, prefix: `${own}/`, files: inside })
          }
        }
      }
    })
    level = level.filter(x => found[x.i])
  }
  return found
}

// The entries of a tree that somebody asked for: "<mode> <name>\0<id in bytes>", again and again.
function* entriesOf(body, asked) {
  const wanted = new Set(asked.flatMap(x => [...x.below.keys()])), { idBytes } = body
  for (let from = 0; from < body.bytes.length;) {
    const nul = body.bytes.indexOf(0, from), head = body.bytes.toString('latin1', from, nul), space = head.indexOf(' ')
    from = nul + 1 + idBytes
    const name = head.slice(space + 1)
    if (wanted.has(name)) yield { name, mode: head.slice(0, space), oid: body.bytes.toString('hex', nul + 1, from) }
  }
}

// take({bytes, idBytes} | null) for each name, in order. null: not there, or no tree.
async function readObjects(git, names, take) {
  let head = '', parts = [], left = 0, type = '', idBytes = 20, answers = 0
  await git(['cat-file', '--batch'], {
    input: `${names.join('\n')}\n`,
    onStdout: piece => {
      for (let from = 0; from < piece.length;) {
        if (left === 0) {
          const end = piece.indexOf(10, from)
          head += piece.toString('latin1', from, end === -1 ? piece.length : end)
          if (end === -1) return
          from = end + 1
          const fields = head.split(' ')
          head = ''
          if (fields.length !== 3) { answers++; take(null); continue }
          type = fields[1]; idBytes = fields[0].length / 2; left = Number(fields[2]) + 1; parts = []
        }
        const part = piece.subarray(from, from + left)
        parts.push(part)
        left -= part.length; from += part.length
        if (left === 0) { answers++; take(type === 'tree' ? { bytes: Buffer.concat(parts).subarray(0, -1), idBytes } : null) }
      }
    },
  })
  if (answers !== names.length) throw Object.assign(new Error('git did not answer for every tree'), { code: 'BAD_OUTPUT' })
}
