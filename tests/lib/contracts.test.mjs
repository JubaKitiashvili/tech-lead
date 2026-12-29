// tests/lib/contracts.test.mjs
// shapeDiff (scripts/checks/contracts.mjs): a documented JSON example against a JSON schema.
import test from 'node:test'
import assert from 'node:assert/strict'
import '../helpers.mjs'
import { shapeDiff } from '../../scripts/checks/contracts.mjs'

const str = (...values) => (values.length ? { type: 'string', enum: values } : { type: 'string' })
const obj = properties => ({ type: 'object', properties })
const list = items => ({ type: 'array', items })
const DOC = { level: 'low|high', id: '<option id | other>', on: true, why: ['<reason>'], tests: [{ cmd: '<command>', result: 'pass|fail' }] }
const schema = (over = {}) => obj({ level: str('low', 'high'), id: str('a', 'b', 'other'), on: { type: 'boolean' }, why: list(str()), tests: list(obj({ cmd: str(), result: str('pass', 'fail') })), ...over })

test('shapeDiff: a matching pair has no difference, and a <placeholder> stands for any string', () => {
  assert.deepEqual(shapeDiff(DOC, schema()), [])
})

test('shapeDiff: a missing or different enum is reported, at any depth', () => {
  assert.deepEqual(shapeDiff(DOC, schema({ level: str() })), ['$.level: doc enum high|low, schema has no enum'])
  assert.deepEqual(shapeDiff(DOC, schema({ level: str('low', 'mid', 'high') })), ['$.level: doc enum high|low != schema enum high|low|mid'])
  assert.deepEqual(shapeDiff({ ...DOC, level: 'low' }, schema()), ['$.level: doc enum low != schema enum high|low'])
  assert.deepEqual(shapeDiff(DOC, schema({ tests: list(obj({ cmd: str(), result: str() })) })), ['$.tests[].result: doc enum fail|pass, schema has no enum'])
})

test('shapeDiff: a value of another type is reported, also when the nested structure is lost', () => {
  assert.deepEqual(shapeDiff(DOC, schema({ on: str() })), ['$.on: doc shows boolean, schema type string'])
  assert.deepEqual(shapeDiff(DOC, schema({ why: str() })), ['$.why: doc shows array, schema type string'])
  assert.deepEqual(shapeDiff(DOC, schema({ tests: list(str()) })), ['$.tests[]: doc shows object, schema type string'])
  assert.deepEqual(shapeDiff(DOC, schema({ tests: { type: 'array' } })), ['$.tests: schema does not describe the items'])
  assert.deepEqual(shapeDiff({ ...DOC, tests: [] }, schema()), ['$.tests: doc shows no example item'])
  assert.deepEqual(shapeDiff({ ...DOC, tests: [...DOC.tests, null] }, schema()), ['$.tests[]: doc shows null, schema type object'])
  assert.deepEqual(shapeDiff({ ...DOC, tests: '<text>' }, schema()), ['$.tests: doc shows string, schema type array'])
  assert.deepEqual(shapeDiff({ n: 3 }, obj({ n: { type: 'integer' } })), [])
})

test('shapeDiff: a key on one side only is reported', () => {
  assert.deepEqual(shapeDiff({ a: '<x>' }, obj({ b: str() })), ['$.b: in schema, missing from doc', '$.a: in doc, missing from schema'])
})
