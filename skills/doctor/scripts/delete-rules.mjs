// skills/doctor/scripts/delete-rules.mjs
// Deletes permission rules from a Claude settings file by their numbers, and shows none of them: a rule can hold a key.
//
//   node delete-rules.mjs <file> <allow|ask|deny> '<numbers>'      '3, 7 to 9', as the scan prints them; ~/ is the home folder
//
// One line of numbers and fixed words. Exit 0 done, 2 a wrong call, 3 the file does not fit. After 2 and 3 nothing was changed.
//
// The scan counts the rules of the file on disk and those of git's staged copy together. While the two differ a number
// may be meant for the staged one, and would hit another rule here. So they have to be the same.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tempFile } from '../../../scripts/lib/atomic.mjs'
import { jsonStrings } from '../../../scripts/lib/doctor/checks/config-common.mjs'

class Stop extends Error {
  constructor(status, why) { super(why); this.status = status }
}

function numbersIn(text) {
  const numbers = new Set()
  for (const piece of text.split(',')) {
    const [, from, to = from] = /^\s*([1-9]\d{0,5})(?: to ([1-9]\d{0,5}))?\s*$/.exec(piece) ?? []
    if (!from || +to < +from) throw new Stop(2, "the numbers have to look like '3, 7 to 9'")
    for (let n = +from; n <= +to; n++) numbers.add(n)
  }
  return numbers
}

// The staged copy, or null when git does not track the file. Read as it is, so no filter or diff program of the repository
// runs, and a file that git was told to overlook counts too.
function stagedCopy(file) {
  const git = (...args) => spawnSync('git', ['-C', path.dirname(file), '-c', 'core.fsmonitor=false', ...args], { encoding: 'utf8', maxBuffer: 1 << 26, env: { ...process.env, LC_ALL: 'C' } })
  const list = git('ls-files', '-s', '-z', '--', `:(literal)${path.basename(file)}`)
  if (list.status === 128 && list.stderr.includes('not a git repository')) return null
  if (list.status !== 0) throw new Stop(3, 'git could not say whether it tracks the file')
  if (!list.stdout) return null
  const [, oid] = /^\d+ ([0-9a-f]+) 0\t[^\0]*\0$/.exec(list.stdout) ?? []
  const blob = oid && git('cat-file', 'blob', oid)
  if (blob?.status !== 0) throw new Stop(3, 'the staged copy of the file could not be read, or it is in a merge')
  return blob.stdout
}

// The scan counts the rules of both; JSON.parse keeps only the last.
function hasKeyTwice(text) {
  const seen = new Map()
  for (const { value, list, isKey } of jsonStrings(text)) {
    if (!isKey) continue
    if (!seen.has(list)) seen.set(list, new Set())
    if (seen.get(list).has(value)) return true
    seen.get(list).add(value)
  }
  return false
}

// All or nothing: a new file beside the old one takes its name, so a full disk leaves the old one whole.
function replace(file, text) {
  let temp
  try {
    const target = fs.realpathSync(file), { mode, nlink } = fs.statSync(target)
    if (nlink > 1) throw new Stop(3, 'the file has a second name, a hard link, which would keep the rules')
    fs.accessSync(target, fs.constants.W_OK)
    temp = tempFile(path.dirname(target))
    try {
      fs.writeFileSync(temp.fd, text)
      fs.fchmodSync(temp.fd, mode & 0o7777)
      fs.fsyncSync(temp.fd)
    } finally { fs.closeSync(temp.fd) }
    fs.renameSync(temp.path, target)
  } catch (e) {
    if (temp) fs.rmSync(temp.path, { force: true })
    throw e instanceof Stop ? e : new Stop(3, 'the file could not be written')
  }
}

const unixLines = text => text.replaceAll('\r\n', '\n')

function run([name, list, wanted, ...rest]) {
  if (!name || !['allow', 'ask', 'deny'].includes(list) || wanted === undefined || rest.length) throw new Stop(2, "the call is delete-rules.mjs <file> <allow|ask|deny> '3, 7 to 9'")
  const numbers = numbersIn(wanted), file = path.resolve(name.startsWith('~/') ? path.join(os.homedir(), name.slice(2)) : name)
  let text, settings
  try { text = fs.readFileSync(file, 'utf8') } catch { throw new Stop(3, 'the file could not be read') }
  const staged = stagedCopy(file)
  if (staged !== null && unixLines(staged) !== unixLines(text)) throw new Stop(3, 'the file and its staged copy in git differ, so a number may be meant for the other one')
  // The message of JSON.parse quotes the file.
  try { settings = JSON.parse(text) } catch { throw new Stop(3, 'the file is not JSON') }
  if (hasKeyTwice(text)) throw new Stop(3, 'a key stands twice in the file, so it is not clear which rule a number means')
  const rules = settings?.permissions?.[list]
  if (!Array.isArray(rules)) throw new Stop(3, `the file has no list ${list}`)
  if (Math.max(...numbers) > rules.length) throw new Stop(3, `the list ${list} has only ${rules.length} rules`)
  const left = settings.permissions[list] = rules.filter((_, i) => !numbers.has(i + 1))
  const indent = /^[{\s]*?\n([ \t]+)"/.exec(text)?.[1] ?? 2
  const changed = `${JSON.stringify(settings, null, indent)}${/\n?$/.exec(text)[0]}`
  replace(file, text.includes('\r\n') ? changed.replaceAll('\n', '\r\n') : changed)
  return `${numbers.size} deleted, ${left.length} left (${list})${staged === null ? '' : '; git tracks the file: stage it now, before the next call and the next scan'}`
}

try { console.log(run(process.argv.slice(2))) } catch (e) {
  console.log(`not changed: ${e instanceof Stop ? e.message : 'an error in this script'}`)
  process.exitCode = e instanceof Stop ? e.status : 3
}
