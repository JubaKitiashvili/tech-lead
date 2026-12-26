// scripts/lib/doctor/git-tips.mjs
// Which commits of a damaged repository git can still start from. One object that is there and cannot be read, such as
// an empty file after a crash, ends every call that comes upon it, also with --ignore-missing and --missing=print: since
// 2.56 an empty one too, and one with other bytes always. So a call is given only what can be read.
//
// typesOf(git, oids, {timeoutMs}) -> Promise<[string | null]>: for each full id the type of what it leads to, through tags;
//   null when this clone does not hold that, or git cannot read it. git: of ctx.repo
// walkApart(ids, walk) -> Promise<boolean>: for damage below a tip, which only shows on the way. walk(input) calls git with
//   --stdin, for all ids, and after a refusal for smaller and smaller parts, so that every id that can be walked is, and
//   what was walked already is not walked again. false when one could not be. What walk gets can come more than once
// isRefusal(e) -> boolean: git ended by itself with an error, so it was no time limit and no mistake of ours
// idsOfLog(text) -> [oid]: what the entries of a reflog lead from and to, with the zeros that stand for nothing
// idsInLogs(repo, {deadline, maxBytes}) -> {ids: Set, isWhole}: the same of all reflogs, read as files, because git reads them only together
//   with the commits. isWhole: false when one of them cannot be read, they are kept in another form, are
//   more than maxBytes together, or the time is over
// isDamaged(repo, oid) -> boolean: there is a file for this object; for one that git cannot read
import { listInside, readInside, statInside } from './read.mjs'

const MAX_LOG = 16 * 1024 * 1024
const MAX_LOGS = 64 * 1024 * 1024 // all together
const NAMES_OBJECT = /^object ([0-9a-f]+)\ntype [a-z]+\n/

export const isRefusal = e => typeof e?.code === 'number'

export async function typesOf(git, oids, { timeoutMs } = {}) {
  const until = timeoutMs === undefined ? undefined : Date.now() + timeoutMs
  const ask = (format, ids, opts) => git(['cat-file', format], { ...opts, input: ids.map(id => `${id}\n`).join(''), ...(until !== undefined && { timeoutMs: until - Date.now() }) })
  const known = out => out.split('\n').map(line => (/^[a-z]+$/.test(line) ? line : null))
  if (!oids.length) return []
  // ^{} is what a tag leads to.
  try { return known(await ask('--batch-check=%(objecttype)', oids.map(oid => `${oid}^{}`))) } catch (e) { if (!isRefusal(e)) throw e }
  // Without ^{} git goes on after a damaged one. Then a tag is followed here.
  const types = new Map(), leadsTo = new Map()
  for (let open = [...new Set(oids)]; open.length;) {
    const found = known(await ask('--batch-check=%(objecttype)', open)), tags = open.filter((_, i) => found[i] === 'tag')
    open.forEach((oid, i) => types.set(oid, found[i]))
    if (!tags.length) break
    let rest = await ask('--batch', tags, { buffer: true })
    for (const tag of tags) {
      const end = rest.indexOf('\n'), size = Number(/ tag (\d+)$/.exec(rest.toString('latin1', 0, end))?.[1] ?? NaN)
      if (Number.isNaN(size)) { rest = rest.subarray(end + 1); continue }
      leadsTo.set(tag, NAMES_OBJECT.exec(rest.toString('latin1', end + 1, end + 1 + Math.min(size, 200)))?.[1])
      rest = rest.subarray(end + size + 2)
    }
    open = [...new Set(tags.map(tag => leadsTo.get(tag)).filter(oid => oid && !types.has(oid)))]
  }
  return oids.map(oid => {
    // A damaged tag can name itself, or one that leads back to it.
    for (const seen = new Set(); types.get(oid) === 'tag'; oid = leadsTo.get(oid)) {
      if (seen.has(oid)) return null
      seen.add(oid)
    }
    return types.get(oid) ?? null
  })
}

export async function walkApart(ids, walk) {
  const walked = []
  let isWhole = true
  const go = async part => {
    if (!part.length) return
    try { await walk([...part, ...walked.map(oid => `^${oid}`)].map(line => `${line}\n`).join('')); walked.push(...part) } catch (e) {
      if (!isRefusal(e)) throw e
      if (part.length === 1) { isWhole = false; return }
      const half = part.length >>> 1
      await go(part.slice(0, half)); await go(part.slice(half))
    }
  }
  await go(ids)
  return isWhole
}

export const idsOfLog = text => text?.replace(/^(\S+ \S+).*$/gm, '$1').match(/(?<![^\s])(?:[0-9a-f]{40}|[0-9a-f]{64})(?![^\s])/g) ?? []

export function idsInLogs({ common }, { deadline = Infinity, maxBytes = MAX_LOGS } = {}) {
  const ids = new Set()
  let left = maxBytes
  let isWhole = statInside(common, 'reftable') === null
  const look = (rel, isTop) => {
    const { names, illegible, why } = listInside(common, rel)
    if (!names) { isWhole &&= isTop && why === 'missing'; return }
    if (illegible.length) isWhole = false
    for (const name of names) {
      if (Date.now() >= deadline) { isWhole = false; return }
      const file = `${rel}/${name}`, st = statInside(common, file)
      if (st?.kind === 'dir') { look(file); continue }
      if (st?.size > left) { isWhole = false; continue }
      left -= st?.size ?? 0
      const { ok, text } = readInside(common, file, { max: MAX_LOG })
      if (!ok) isWhole = false
      for (const oid of idsOfLog(text)) if (!/^0+$/.test(oid)) ids.add(oid)
    }
  }
  look('logs', true)
  const records = listInside(common, 'worktrees')
  if (records.names ? records.illegible.length : records.why !== 'missing') isWhole = false
  for (const name of records.names ?? []) look(`worktrees/${name}/logs`, true)
  return { ids, isWhole }
}

export const isDamaged = ({ common }, oid) => statInside(common, `objects/${oid.slice(0, 2)}/${oid.slice(2)}`) !== null
