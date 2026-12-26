// Which lines of the versions of a file are sent to gitleaks, and how a line it names leads back to one of them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { lineMap, lineTable, piecesOf } from '../../scripts/lib/doctor/pieces.mjs'

const numbered = (n, changed = {}) => `${Array.from({ length: n }, (_, i) => changed[i + 1] ?? `line ${i + 1}`).join('\n')}\n`
const real = piece => piece.text.split('\n').slice(0, piece.lines)
const sent = (table, path, text) => piecesOf(table, path, text).map(real)

test('of a later version only the new lines are sent, with one line before and after', () => {
  const table = lineTable()
  assert.deepEqual(sent(table, 'a', numbered(9)), [numbered(9).trim().split('\n')])
  assert.deepEqual(sent(table, 'a', numbered(9)), [])
  const later = piecesOf(table, 'a', numbered(9, { 2: 'new', 7: 'new too' }))
  assert.deepEqual(later.map(real), [['line 1', 'new', 'line 3'], ['line 6', 'new too', 'line 8']])
  assert.deepEqual(later.map(piece => piece.line), [1, 6])
  // Another file with the same lines has none of them sent yet.
  assert.equal(sent(table, 'b', numbered(9)).length, 1)
  // A changed line end is no new line.
  assert.deepEqual(sent(table, 'a', numbered(9).replaceAll('\n', '\r\n')), [])
})

test('a command over several lines is sent whole when one of its lines is new, and so is a YAML text with a Secret', () => {
  const command = changed => ['before', 'x', changed.first ?? 'curl \\', '  -s \\', `  -H "${changed.header ?? 'a'}" \\`, '  https://example.dev', 'y', 'after'].join('\n')
  for (const changed of [{ header: 'b' }, { first: 'curl -v \\' }]) {
    const table = lineTable()
    piecesOf(table, 'a.sh', command({}))
    assert.deepEqual(sent(table, 'a.sh', command(changed)), [command(changed).split('\n').slice(1, 7)])
  }
  const table = lineTable(), secret = value => `kind: Secret\n${numbered(20)}data:\n  password: ${value}\n`
  piecesOf(table, 'k.yaml', secret('a'))
  assert.equal(sent(table, 'k.yaml', secret('b'))[0].length, 23)
  piecesOf(table, 'k.txt', secret('a'))
  assert.equal(sent(table, 'k.txt', secret('b'))[0].length, 2)
})

test('a piece ends within 24 KB, and what is cut is in one of two pieces as a whole', () => {
  const line = i => `${i} ${'x'.repeat(995)}`, text = Array.from({ length: 60 }, (_, i) => line(i)).join('\n')
  const pieces = piecesOf(lineTable(), 'a', text)
  assert.ok(pieces.length > 2 && pieces.every(piece => Buffer.byteLength(piece.text) <= 25000))
  for (const [i, piece] of pieces.entries()) if (i) assert.deepEqual(real(piece).slice(0, 2), real(pieces[i - 1]).slice(-2))
  assert.equal(new Set(pieces.flatMap(real)).size, 60)
  // One long line, also of characters with three bytes.
  for (const sign of ['x', '\u10d0']) {
    const long = `${sign.repeat(29000)}THE-VALUE${sign.repeat(29000)}`, windows = piecesOf(lineTable(), 'a', `first\n${long}\nlast`)
    assert.ok(windows.every(piece => Buffer.byteLength(piece.text) <= 25000), sign)
    assert.ok(windows.some(piece => piece.text.includes('THE-VALUE') && piece.line === 2))
    for (let at = 0; at + 3000 < long.length; at += 500) assert.ok(windows.some(piece => piece.text.includes(long.slice(at, at + 3000))), `${at}`)
  }
})

test('between two pieces there is an empty line, and more after what gitleaks reads over several lines', () => {
  const [plain] = piecesOf(lineTable(), 'a', 'x\n'), [curl] = piecesOf(lineTable(), 'a', 'curl x\n'), [data] = piecesOf(lineTable(), 'a', 'data:\n')
  assert.equal(plain.text, 'x\n\x1e\n\n')
  for (const piece of [curl, data]) assert.ok(piece.text.endsWith(`\n${'\x1e'.repeat(210)}${'\n'.repeat(12)}`))
  for (const piece of [plain, curl, data]) assert.equal(piece.text.split('\n').length - 1, piece.height)
})

test('an escaped quote or line end is sent as a quote or a space, in the same length', () => {
  const text = String.raw`{\"key\":\\\"abc\\\"} a\nb C:\dir \\` + '\n', [piece] = piecesOf(lineTable(), 'a', text)
  assert.equal(real(piece)[0], String.raw`{ "key ":   "abc   "} a  b C:\dir \\`)
})

test('a line leads back to its text, and a hit over a border to nothing', () => {
  const table = lineTable(), map = lineMap(10), one = { path: 'one' }, two = { path: 'two' }
  for (const [source, text] of [[one, numbered(3)], [two, numbered(30)], [two, numbered(30, { 20: 'gitleaks:allow' })]]) for (const piece of piecesOf(table, source.path, text)) map.add(piece, source)
  // 3 lines and 2 between, 30 and 2, 3 and 2.
  assert.equal(map.height(), 10 + 5 + 32 + 5)
  assert.deepEqual([map.at(11, 11), map.at(13, 13), map.at(16, 17)].map(({ source, line }) => [source.path, line]), [['one', 1], ['one', 3], ['two', 1]])
  const allowed = map.at(49, 49)
  assert.deepEqual([allowed.line, allowed.allowComment, map.at(48, 48).allowComment], [20, true, false])
  for (const [from, to] of [[10, 10], [13, 14], [13, 16], [14, 14], [15, 16], [46, 48], [53, 53]]) assert.equal(map.at(from, to), null, `${from} to ${to}`)
})

test('half a million lines are told apart', () => {
  const table = lineTable(), text = numbered(500000)
  assert.ok(piecesOf(table, 'a', text).length > 1)
  assert.deepEqual(piecesOf(table, 'a', text), [])
})

test('a hostile text of 512 KB costs no more than its length', () => {
  const n = 512 * 1024, run = '\\'.repeat(n)
  for (const [name, text] of Object.entries({ run, 'a run and a letter': `${run}x`, 'lines that end in one': 'x\\\n'.repeat(n / 3), 'short lines': `${'\\'.repeat(7000)}\n`.repeat(n / 7001), 'empty lines': '\n'.repeat(n) })) {
    const from = process.cpuUsage().user
    piecesOf(lineTable(), 'a', text)
    // It takes some 10 ms, and 8 s when each backslash is a new beginning. CPU time, because others use this computer too.
    assert.ok(process.cpuUsage().user - from < 2e6, name)
  }
})
