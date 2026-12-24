// tests/workflows/panel.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { load } from '../helpers.mjs'

const P = load('panel.js')
const options = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }]
const V = rec => ({ recommendation: rec, confidence: 'high', reasons: [], rejected: [], load_bearing_assumptions: [], risks: [] })
const panel = (seatA, seatBRaw, normalized, extra = {}) =>
  P.run({ briefPath: '/tmp/b.md', options, ...extra }, (p, o) => {
    if (o.agentType === 'tech-lead:deep-reasoner') return typeof seatA === 'function' ? seatA(o) : seatA
    if (o.agentType === 'codex:codex-rescue') return seatBRaw
    return normalized
  })

for (const [a, b, n, want] of [
  [V('a'), 'long analysis', { empty: false, verdict: V('a') }, 'agree'],
  [V('a'), 'long analysis', { empty: false, verdict: V('b') }, 'disagree'],
  [V('other'), 'long analysis', { empty: false, verdict: V('other') }, 'disagree'],
  [V('a'), 'SEAT-EMPTY: codex not installed', null, 'single-seat'],
  [null, 'job 123 queued in background', { empty: true, empty_reason: 'job id' }, 'no-seats'],
]) {
  test(`agreement ${want}`, async () => {
    assert.equal((await panel(a, b, n)).result.agreement, want)
  })
}

test('seat A falls back from opus to sonnet at high and reports it', async () => {
  const { result, calls } = await panel(o => (o.model === 'opus' ? null : V('a')), '', null)
  assert.equal(result.seatA.fallback, true); assert.equal(result.seatA.model, 'sonnet'); assert.equal(result.seatA.effort, 'high')
  assert.equal(calls.filter(c => c.opts.agentType === 'tech-lead:deep-reasoner').length, 2)
})

test('no fallback off opus; a low seat effort carries to the fallback', async () => {
  assert.equal((await panel(null, '', null, { seatModel: 'sonnet' })).result.seatA.fallback, false)
  assert.equal((await panel(o => (o.model === 'opus' ? null : V('a')), '', null, { seatEffort: 'medium' })).result.seatA.effort, 'medium')
})

test('seat B prompt is --wait and read-only with reversed options; SEAT-EMPTY skips the normalizer', async () => {
  const { result, calls } = await panel(V('a'), 'SEAT-EMPTY: nope', null)
  const b = calls.find(c => c.opts.agentType === 'codex:codex-rescue').prompt
  assert.ok(b.startsWith('--wait')); assert.match(b, /Read-only/)
  assert.deepEqual(result.seatB.option_order, ['c', 'b', 'a'])
  assert.equal(calls.length, 2)
})

test('rejects bad args', async () => {
  await assert.rejects(P.run({ briefPath: 'rel.md', options }))
  await assert.rejects(P.run({ briefPath: '/b.md', options: [options[0]] }))
  await assert.rejects(P.run({ briefPath: '/b.md', options: [options[0], options[0]] }))
  await assert.rejects(P.run({ briefPath: '/b.md', options, seatEffort: 'ultra' }))
})

test('panel rejects a non-alias seat model such as fable', async () => {
  await assert.rejects(P.run({ briefPath: '/b.md', options, seatModel: 'fable' }), /seatModel must be opus or sonnet/)
})

// agent() rejects when an agent cannot run (a usage limit, a spent budget, an API error).
const down = msg => () => { throw new Error(msg) }

test('seat A that fails with an error falls back to sonnet and keeps the error', async () => {
  const { result, calls, logs } = await panel(o => (o.model === 'opus' ? down('overloaded')() : V('a')), '', null)
  assert.equal(result.seatA.model, 'sonnet'); assert.equal(result.seatA.fallback, true)
  assert.equal(result.seatA.verdict.recommendation, 'a')
  assert.equal(result.seatA.error, 'opus: overloaded')
  assert.deepEqual(calls.filter(c => c.opts.agentType === 'tech-lead:deep-reasoner').map(c => [c.opts.model, c.opts.effort]), [['opus', 'xhigh'], ['sonnet', 'high']])
  assert.ok(logs.some(l => /seat-A:deep-reasoner@opus failed: overloaded/.test(l)), logs.join('\n'))
})

test('both seat A errors are kept, each with its model', async () => {
  const { result } = await panel(o => down(o.model === 'opus' ? 'overloaded' : 'limit')(), '', null)
  assert.equal(result.seatA.error, 'opus: overloaded; sonnet: limit')
})

test('seat A down on both models leaves seat B its verdict and names the errors', async () => {
  const { result } = await panel(down('no capacity'), 'long analysis', { empty: false, verdict: V('b') })
  assert.equal(result.agreement, 'single-seat')
  assert.equal(result.seatA.verdict, null); assert.match(result.seatA.error, /no capacity/)
  assert.equal(result.seatB.verdict.recommendation, 'b')
})

const withB = (seatB, normalize) => P.run({ briefPath: '/tmp/b.md', options }, (p, o) =>
  o.agentType === 'tech-lead:deep-reasoner' ? V('a') : o.agentType === 'codex:codex-rescue' ? seatB() : normalize())

test('seat B that fails with an error is an empty seat with that reason; seat A stays', async () => {
  const { result } = await withB(down('codex crashed'), () => null)
  assert.equal(result.agreement, 'single-seat')
  assert.equal(result.seatA.verdict.recommendation, 'a')
  assert.equal(result.seatB.empty, true); assert.match(result.seatB.empty_reason, /codex crashed/)
})

test('a normalizer that fails or returns nothing keeps both answers: seat A typed, seat B raw', async () => {
  for (const [normalize, why] of [
    [down('haiku limit'), /normalizer failed: haiku limit/], [() => null, /normalizer returned nothing/],
    [() => ({ empty: false }), /normalizer gave no verdict/],
  ]) {
    const { result } = await withB(() => 'RECOMMENDATION: b', normalize)
    assert.equal(result.seatA.verdict.recommendation, 'a')
    assert.equal(result.seatB.raw, 'RECOMMENDATION: b')
    assert.match(result.seatB.empty_reason, why)
    assert.equal(result.seatB.unmapped, true)
  }
})

test('unmapped is only for an answer that was not mapped, never for an empty seat', async () => {
  for (const out of ['', 'SEAT-EMPTY: no codex']) assert.equal((await panel(V('a'), out, null)).result.seatB.unmapped, false)
  assert.equal((await panel(V('a'), 'queued', { empty: true })).result.seatB.unmapped, false)
})

test('an answer that quotes a SEAT-EMPTY line further down is still mapped', async () => {
  const { result } = await panel(V('a'), 'The script prints\nSEAT-EMPTY: x\nRECOMMENDATION: b', { empty: false, verdict: V('b') })
  assert.equal(result.seatB.verdict.recommendation, 'b')
})

test('an agent() that throws before it returns a promise is handled like one that rejects', async () => {
  const { result } = await P.run({ briefPath: '/tmp/b.md', options }, down('no agent'), { throwNow: true })
  assert.equal(result.agreement, 'no-seats')
  assert.equal(result.seatA.error, 'opus: no agent; sonnet: no agent')
  assert.match(result.seatB.empty_reason, /no agent/)
})

test('a sonnet seat runs at high by default and refuses more', async () => {
  const { calls } = await panel(V('a'), '', null, { seatModel: 'sonnet' })
  assert.equal(calls[0].opts.effort, 'high')
  for (const seatEffort of ['xhigh', 'max']) await assert.rejects(P.run({ briefPath: '/b.md', options, seatModel: 'sonnet', seatEffort }), /above high/)
})
