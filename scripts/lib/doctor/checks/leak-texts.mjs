// scripts/lib/doctor/checks/leak-texts.mjs
// Which texts the check `leaks` reads. git is asked for ids only, and which files there are, so nothing in the
// settings or attributes of the project can hide a text. Left out: what has a zero byte near its beginning, texts
// over MAX_TEXT, links, submodules and other repositories inside this one, and .claude/worktrees.
//
// currentTexts(ctx, deadline) -> {texts, state}: the files of this checkout as they are, their staged versions
//   when these differ, untracked files, and ignored ones below .claude, but no ignored env file: secrets belong
//   there. texts: an async iterable of {path, text, oid?}; oid when git keeps exactly this text
// savedTexts(ctx, deadline) -> {texts, state, versionsOf(paths), isListed()}: every version that a branch, a tag, a stash or a
//   reflog leads to, the newest first. One that is no text is there as {oid, path, size} when its name is that of a key.
//    git gives one path for a version, also when several files share it.
//   versionsOf(Set of paths) -> [{oid, path}] of the listed ones; isListed() -> whether these are all
//   state, filled while texts is read: {big, utf16, missing: how many were not read because they are too big, are
//   in UTF-16, or this clone does not hold them, gaps: [path] that cannot be opened, unread: [path]
//   of current files that are too big or no plain text, listed, searched, isWhole:
//   false when it did not come to its end, and then why: 'timeout' or 'git', which cannot read something}
// blobs(ctx, wanted, deadline) -> async iterable of {oid, ..., bytes, why?}: for each {oid, ...} of wanted, in this order
// textOf(bytes) -> {text} | {utf16: true} | {}
import { PassThrough } from 'node:stream'
import { isVersion } from '../context.mjs'
import { readBlobs } from '../git-read.mjs'
import { idsInLogs, isDamaged, isRefusal, typesOf, walkApart } from '../git-tips.mjs'
import { isKeyFile, isKeyStore } from '../private-keys.mjs'
import { isUtf16, readInside, statInside } from '../read.mjs'
import { ENV_FILE } from './config-common.mjs'
import { byNul, textOf as nameOf } from './work-common.mjs'

export const MAX_TEXT = 512 * 1024
const BINARY_LOOK = 8000
const AHEAD = 16 // versions that are read before somebody wants them
const WORKTREES = /(?:^|\/)\.claude\/worktrees\//
const STOP = Symbol('stop')

export function textOf(bytes) {
  if (isUtf16(bytes)) return { utf16: true }
  return bytes.subarray(0, BINARY_LOOK).includes(0) ? {} : { text: bytes.toString('utf8') }
}

// What several producers of one consumer need: to wait for each other, without keeping what was handed over.
function signal() {
  let wake = () => {}
  return { wait: () => new Promise(resolve => { wake = resolve }), ring: () => wake() }
}

// Until the stream takes more, or is closed. Of the two listeners the other one goes too: a long list waits many times.
const hasRoom = stream => new Promise(resolve => {
  const go = () => { stream.off('drain', go).off('close', go); resolve() }
  stream.on('drain', go).on('close', go)
})

export async function* blobs({ repo, env }, wanted, deadline) {
  const asked = [], ready = [], filled = signal(), taken = signal()
  let isOver = false, isLeft = false
  async function* oids() { for await (const one of wanted) { asked.push(one); yield one.oid } }
  const reading = readBlobs(repo.top, oids(), async (oid, bytes, why) => {
    // A copy: what is given may be a part of something larger that lives as long.
    ready.push({ ...asked.shift(), bytes, ...(why && { why }) })
    filled.ring()
    while (ready.length >= AHEAD && !isLeft) await taken.wait()
    if (isLeft) throw STOP
  }, { env, deadline }).finally(() => { isOver = true; filled.ring() })
  reading.catch(() => {})
  try {
    for (;;) {
      while (!ready.length && !isOver) await filled.wait()
      if (!ready.length) break
      const next = ready.shift()
      taken.ring()
      yield next
    }
    await reading
  } finally {
    isLeft = true
    taken.ring()
  }
}

// ---------------------------------------------------------------- this checkout

export function currentTexts(ctx, deadline) {
  const state = { big: 0, utf16: 0, gaps: [], unread: [], missing: 0 }
  return { state, texts: readCurrent(ctx, deadline, state) }
}

async function* readCurrent(ctx, deadline, state) {
  const { top } = ctx.repo, { tracked, untracked } = await ctx.files(), staged = []
  // A link is not followed, and what is no file has no text.
  const read = file => {
    const { ok, text, why, utf16 } = readInside(top, file, { max: MAX_TEXT })
    if (utf16) state.utf16++
    if (why === 'too-big') state.big++
    if (['binary', 'too-big'].includes(why)) state.unread.push(file)
    if (why === 'special') {
      const at = statInside(top, file)
      if (at?.kind === 'file' || at?.mtimeMs === null) state.gaps.push(file)
    }
    return { ok, text, why }
  }
  for (const { path, oid, mode } of tracked) {
    if (mode === '160000') continue
    const { ok, text, why } = read(path), isSame = ok && isVersion(Buffer.from(text), oid)
    if (ok) yield { path, text, ...(isSame && { oid }) }
    if (!isSame && !(mode === '120000' && why === 'link')) staged.push({ path, oid, size: ['binary', 'too-big'].includes(why) ? statInside(top, path)?.size : undefined })
  }
  for (const path of [...untracked, ...await ignoredOfClaude(ctx)]) {
    if (WORKTREES.test(path)) continue
    const { ok, text } = read(path)
    if (ok) yield { path, text }
  }
  yield* stagedTexts(ctx, staged, deadline, state)
}

async function ignoredOfClaude({ repo }) {
  const found = []
  await repo.git(['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', '.claude'], { onStdout: byNul(name => found.push(nameOf(name))) })
  return found.filter(file => !ENV_FILE.test(file))
}

async function* stagedTexts(ctx, staged, deadline, state) {
  if (!staged.length) return
  const sizes = (await ctx.repo.git(['cat-file', '--batch-check=%(objectsize)'], { input: staged.map(({ oid }) => `${oid}\n`).join('') })).split('\n').map(Number)
  const wanted = staged.filter(({ path, size }, i) => {
    if (Number.isNaN(sizes[i])) state.missing++
    // Of a file that was not read, the same size is taken for the same content.
    else if (sizes[i] > MAX_TEXT && size === undefined) { state.big++; state.unread.push(path) }
    return sizes[i] <= MAX_TEXT && size !== sizes[i]
  })
  for await (const { path, oid, bytes } of blobs(ctx, wanted, deadline)) {
    const { text, utf16 } = textOf(bytes)
    if (utf16) state.utf16++
    if (text !== undefined) yield { path, oid, text }
  }
}

// ---------------------------------------------------------------- every version

export function savedTexts(ctx, deadline) {
  const state = { big: 0, utf16: 0, missing: 0, listed: 0, searched: 0, isWhole: false }, lines = [], more = signal()
  let isListed = false, isWhole = false, isLeft = false
  // The list is kept, as text, because it is needed once more and says how many there are.
  const list = async () => {
    const lost = await lostTips(ctx, deadline)
    state.missing += lost.ids.size + lost.broken
    const before = { ...state }
    let seen = null
    const isNew = oid => { const key = BigInt(`0x${oid.slice(0, 16)}`), had = seen?.has(key); seen?.add(key); return !had }
    const listFrom = async (revs, input) => {
      const between = new PassThrough(), timeoutMs = deadline - Date.now()
      const onList = byLine(line => {
        if (!line.startsWith('?')) return `${line}\n`
        if (!lost.ids.has(line.slice(1)) && isNew(line.slice(1))) state.missing++
      }, async part => { if (!between.write(part)) await hasRoom(between) })
      const onChecked = byLine(line => {
        const [, oid, size, path] = line.match(/^([0-9a-f]+) blob (\d+) ?(.*)$/s) ?? [], [, gone] = line.match(/^([0-9a-f]+) missing$/) ?? []
        if (gone && isNew(gone)) state.missing++
        if (!oid || !isNew(oid)) return ''
        if (Number(size) > MAX_TEXT) { state.big++; return '' }
        state.listed++
        return `${oid} ${path}\n`
      }, part => { lines.push(part); more.ring() })
      const stop = give => piece => { if (isLeft) throw STOP; return give(piece) }
      // Both in one tick, as chains of git calls have to be.
      const listing = ctx.repo.git(['rev-list', '--objects', ...revs, '--missing=print'], { input, onStdout: stop(onList), timeoutMs })
      const checking = ctx.repo.git(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize) %(rest)', '--buffer'], { input: between, onStdout: stop(onChecked), timeoutMs })
      checking.catch(() => between.destroy()) // else the other one waits for room
      // What was listed before an error counts, so both come to their end.
      const failed = (await Promise.allSettled([listing.finally(() => between.end()), checking])).find(({ status }) => status === 'rejected')
      between.destroy()
      if (failed) throw failed.reason
    }
    try { await listFrom([...lost.without, '--all', '--reflog']); return } catch (e) { if (!isRefusal(e)) throw e }
    // git came upon something that it cannot read: then from each tip that it can. What is on the list already stays.
    state.big = before.big; state.missing = before.missing
    seen = new Set()
    for (const part of lines) for (const { oid } of versionsIn(part)) isNew(oid)
    const { ids, damaged, isWhole } = await startsOf(ctx, lost, deadline)
    state.missing += damaged
    if (!await walkApart(ids, input => listFrom(['--stdin'], input)) || !isWhole) throw new Error('git cannot read all versions')
  }
  async function* versions() {
    for (let i = 0; ; i++) {
      while (i >= lines.length && !isListed) await more.wait()
      if (i >= lines.length) return
      yield* versionsIn(lines[i])
    }
  }
  async function* read() {
    const listing = list().then(() => { isWhole = true }).finally(() => { isListed = true; more.ring() })
    listing.catch(() => {})
    try {
      for await (const { oid, path, bytes, why } of blobs(ctx, versions(), deadline)) {
        state.searched++
        if (why === 'missing') state.missing++
        if (!bytes) continue
        const { text, utf16 } = textOf(bytes)
        if (utf16) state.utf16++
        if (text !== undefined) yield { oid, path, text }
        else if (!utf16 && (isKeyFile(path) || isKeyStore(path))) yield { oid, path, size: bytes.length }
      }
      await listing
      state.isWhole = true
    } catch (e) {
      if (e instanceof TypeError) throw e
      state.why = e?.code === 'TIMEOUT' ? 'timeout' : 'git'
    } finally { isLeft = true }
  }
  return { state, texts: read(), isListed: () => isWhole, versionsOf: paths => lines.flatMap(part => [...versionsIn(part)].filter(({ path }) => paths.has(path))) }
}

// {ids: [oid], damaged, isWhole}: all refs and all entries of reflogs, the refs first, that git can read. damaged: how many
// of the entries it cannot, when no tip is lost. isWhole: false when not all reflogs could be read, or
// nothing of this says why git refused.
async function startsOf({ repo }, lost, deadline) {
  const { ids, isWhole } = idsInLogs(repo, { deadline }), logged = [...ids].filter(oid => !lost.ids.has(oid)), types = await typesOf(repo.git, logged, { timeoutMs: deadline - Date.now() })
  // An entry whose commit git has thrown away is nothing unusual. A lost tip is in a reflog too, or leads to what is.
  const damaged = lost.ids.size ? 0 : logged.filter((oid, i) => !types[i] && isDamaged(repo, oid)).length
  return { ids: [...new Set([...lost.whole, ...logged.filter((_, i) => types[i])])], damaged, isWhole: isWhole && lost.ids.size + lost.broken + damaged > 0 }
}

// {ids: Set, whole: [oid], broken, without}: the tips that this clone does not hold, the others, how many refs git
// cannot read at all, and what rev-list needs in front of --all to go on without them. Before 2.45 it ends at the first
// one, and --ignore-missing alone does not help with a tag whose commit is gone.
async function lostTips({ repo }, deadline) {
  let broken = 0
  const onWarnings = text => { broken += text.match(/^warning: ignoring broken ref /gm)?.length ?? 0 }
  const listed = (await repo.git(['for-each-ref', '--format=%(objectname) %(refname)'], { onWarnings, timeoutMs: deadline - Date.now() })).split('\n').filter(Boolean)
  // The commit of a worktree without a branch is in no ref.
  const tips = [...listed, ...repo.worktrees.filter(w => w.head).map(w => w.head)].map(line => line.split(' '))
  const types = await typesOf(repo.git, tips.map(([oid]) => oid), { timeoutMs: deadline - Date.now() })
  const lost = tips.filter((_, i) => !types[i]), named = lost.filter(([, ref]) => ref)
  return { ids: new Set(lost.map(([oid]) => oid)), whole: tips.filter((_, i) => types[i]).map(([oid]) => oid), broken, without: lost.length || broken ? ['--ignore-missing', ...named.map(([, ref]) => `--exclude=${ref}`)] : [] }
}

const versionsIn = part => part.split('\n').slice(0, -1).map(line => { const at = line.indexOf(' '); return { oid: line.slice(0, at), path: nameOf(line.slice(at + 1)) } })

// onStdout that changes each line and hands on what a piece of output makes, as one text.
function byLine(change, give) {
  let rest = ''
  return piece => {
    const lines = (rest + piece.toString('latin1')).split('\n')
    rest = lines.pop()
    const part = lines.map(change).join('')
    return part && give(part)
  }
}
