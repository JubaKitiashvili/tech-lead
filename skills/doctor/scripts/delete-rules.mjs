// skills/doctor/scripts/delete-rules.mjs
// Deletes permission rules from a Claude settings file by their numbers, and shows none of them: a rule can hold a key.
//
//   node delete-rules.mjs <file> <allow|ask|deny> '<numbers>'      '3, 7 to 9', as the scan prints them; ~/ is the home folder
//
// One line of numbers and fixed words. Exit 0 done, 2 a wrong call, 3 the file does not fit. After 2 and 3 nothing was changed.
//
// The scan counts the rules of the file on disk and those of git's staged copy together. While the two differ a number
// may be meant for the staged one, and would hit another rule here. So they have to be the same.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tempFile } from '../../../scripts/lib/atomic.mjs'
import { jsonStrings } from '../../../scripts/lib/doctor/checks/config-common.mjs'
import { isInside } from '../../../scripts/lib/doctor/exec.mjs'
import { findRoots, readGit } from '../../../scripts/lib/doctor/git-read.mjs'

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

// The staged copy, or null when git does not track the file. The repository is as little trusted as in the scan, so it is
// read in the same way and nothing of it runs. A file that git was told to overlook counts too.
async function stagedCopy(file, here) {
  // The file can be the one in the home folder while PATH names programs of the project we stand in. A single folder is no
  // repository, and may be / or the home folder, with the owner's git in it.
  const roots = here.length > 1 ? here : []
  let list
  try {
    list = await readGit(path.dirname(file), ['ls-files', '-s', '-z', '--', `:(literal)${path.basename(file)}`], { roots })
  } catch (e) {
    if (e.code === 128 && e.stderr.includes('not a git repository')) return null
    throw new Stop(3, 'git could not say whether it tracks the file')
  }
  if (!list) return null
  const [, oid] = /^\d+ ([0-9a-f]+) 0\t[^\0]*\0$/.exec(list) ?? []
  try {
    if (oid) return (await readGit(path.dirname(file), ['cat-file', 'blob', oid], { roots, buffer: true })).toString('utf8')
  } catch { /* said below */ }
  throw new Stop(3, 'the staged copy of the file could not be read, or it is in a merge')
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

// The folders of the project we stand in.
function foldersHere() {
  try { return findRoots(process.cwd()) } catch { throw new Stop(3, 'the git folder of the current folder could not be read') }
}

const isThere = file => { try { return Boolean(fs.lstatSync(file)) } catch (e) { return e.code !== 'ENOENT' && e.code !== 'ENOTDIR' } }

// file, unless a link in the project leads out of it: the numbers are for the project's file, and the one at the end can be
// the owner's. The project is each repository on the way to the file as it is written, because the link can lead into
// another one, and the current folder when that is in none. How the project itself is reached does not matter. A path
// that goes through neither is a file of the owner, named in full.
function insideProject(file) {
  const above = [], cwd = fs.realpathSync(process.cwd())
  for (let dir = path.dirname(file); dir !== above.at(-1); dir = path.dirname(dir)) above.push(dir)
  const isRepo = dir => isThere(path.join(dir, '.git')), isHere = dir => { try { return fs.realpathSync(dir) === cwd } catch { return false } }
  const at = above.findIndex(isHere), projects = above.filter(isRepo)
  if (at !== -1 && !above.slice(at).some(isRepo)) projects.push(above[at])
  if (!projects.every(dir => isInside(file, [dir]))) throw new Stop(3, 'the path leads out of the project through a link')
  return file
}

// ~/ is the home folder, but a project can hold a folder of that name, and then nobody knows which one is meant.
function fileOf(name, here) {
  if (!name.startsWith('~/')) return insideProject(path.resolve(name))
  if ([process.cwd(), ...here].some(folder => isThere(path.join(folder, name)))) throw new Stop(3, 'the project has a folder named ~ with such a file; write ./~/ for that one, or the whole path for the one in the home folder')
  return path.join(os.homedir(), name.slice(2))
}

async function run([name, list, wanted, ...rest]) {
  if (!name || !['allow', 'ask', 'deny'].includes(list) || wanted === undefined || rest.length) throw new Stop(2, "the call is delete-rules.mjs <file> <allow|ask|deny> '3, 7 to 9'")
  const numbers = numbersIn(wanted), here = foldersHere(), file = fileOf(name, here)
  let text, settings
  try { text = fs.readFileSync(file, 'utf8') } catch { throw new Stop(3, 'the file could not be read') }
  const staged = await stagedCopy(file, here)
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

try { console.log(await run(process.argv.slice(2))) } catch (e) {
  console.log(`not changed: ${e instanceof Stop ? e.message : 'an error in this script'}`)
  process.exitCode = e instanceof Stop ? e.status : 3
}
