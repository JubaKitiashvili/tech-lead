// tests/doctor/repo-tables.test.mjs
// supabase-rls: tables that the migrations make without row-level security.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { readTables } from '../../scripts/lib/doctor/checks/repo-tables.mjs'
import { fakeHome, makeRepo } from './fixture.mjs'
import { look as lookFor, next, none, one } from './work-fixture.mjs'

const ID = 'supabase-rls'
const repo = (t, ...texts) => makeRepo(t, { files: Object.fromEntries(texts.map((text, i) => [`supabase/migrations/2026010${i + 1}_a.sql`, text])) })
const look = (t, r, options) => lookFor(t, r, ID, options)
const open = (...texts) => {
  const { open: found, unsure, gaps } = readTables(texts.map((text, i) => ({ path: `${i}.sql`, text })))
  assert.deepEqual([unsure, gaps], [[], []], texts.join('\n'))
  return found
}
const ON = name => `alter table ${name} enable row level security;`

test('a table without row-level security is found, in one line; with it, it is clean', async t => {
  const f = await one(t, repo(t, 'create table public.todos (id int);\ncreate table if not exists notes (id int);\ncreate table private.keys (id int);'), ID)
  assert.deepEqual([f.rule, f.cls, f.count, f.path, f.evidence.length], ['no-row-level-security', 'important', 2, 'supabase/migrations', 2])
  assert.equal(f.text, "2 tables without row-level security, from the files, not confirmed on the database: 'notes' and 'todos'")
  assert.equal(next(f).kind, 'tech-lead')
  await none(t, repo(t, `create table public.todos (id int);\n${ON('public.todos')}`), ID)
  await none(t, makeRepo(t, { files: { 'db/migrations/1.sql': 'create table a ();' } }), ID)
  await one(t, makeRepo(t, { files: { 'apps/api/supabase/migrations/1_a.sql': 'create table a ();' } }), ID)
})

test('the ways to write it', () => {
  for (const text of [
    'CREATE TABLE "public"."a" (x int)', 'create unlogged table a ()', 'create table a as select 1', 'select 1 as x into a from b', 'with q as (select 1) select * into public.a from q', "create table a (b text default ';', c text default 'it''s')",
    'create table a (); alter table a enable row level security; drop table a; create table a ()', `create table b (); ${ON('b')} alter table b rename to a; alter table a disable row level security`, 'create table x.a (); alter table x.a set schema public',
    'alter table a disable row level security', `\\restrict abc\ncreate table a ()`, `create table a (); ${ON('"A"')}`, `create table a (); ${ON('private.a')}`, "create table a (x text default E'\\'; alter table a enable row level security; --')", 'create table a (); alter table a force row level security',
    'create table p.a (); create table a partition of p.a default', "set search_path = ''; create table public.a ()",
  ]) assert.deepEqual(open(text), ['a'], text)
  for (const text of [
    `create table a (); ALTER TABLE IF EXISTS ONLY public."a" ENABLE  ROW\n LEVEL SECURITY`, 'create table a (); alter table a add column b int, add check (b in (1, 2)), enable row level security', 'create temp table a ()', 'create temporary table if not exists a ()', 'create local temp table a ()',
    'create table a (); drop table if exists b, public.a cascade', 'create table a (); drop schema public cascade', 'create table a (); alter table a set schema private', 'set search_path to private, public; create table a ()', "insert into a select 1; comment on table a is 'create table b ()'",
    'create policy "create table a ()" on b', `create table a (); ${ON('a')} create table if not exists a ()`, 'with q as (select 1) insert into a select * from q', `create table a (); ${ON('a')} alter table a rename column enable to b`,
  ]) assert.deepEqual(open(text), [], text)
})

test('create table inside a comment or a function body is not a table', () => {
  for (const text of ['-- create table a ();', '/* create table a (); /* nested */ create table b (); */', 'create or replace function f() returns void language plpgsql as $$ begin create table a (); end $$;', "create function f() returns void as 'create table a ();' language sql", 'create procedure f() as $body$ create table a (); $body$ language sql']) assert.deepEqual(open(text), [], text)
})

test('secured in a later file is clean; secured, then disabled is found; dropped is clean; renamed keeps its state', () => {
  assert.deepEqual(open('create table a ()', ON('a')), [])
  assert.deepEqual(open(`create table a (); ${ON('a')}`, 'alter table a disable row level security'), ['a'])
  assert.deepEqual(open('create table a ()', 'drop table a'), [])
  assert.deepEqual(open(`create table a (); ${ON('a')} create table b ()`, 'alter table a rename to c; alter table b rename to d'), ['d'])
})

test('files are taken in the order of their names', async t => {
  const r = makeRepo(t, { files: { 'supabase/migrations/2_a.sql': ON('a'), 'supabase/migrations/10_a.sql': 'create table a ();', 'supabase/migrations/3_a.sql': 'alter table a disable row level security;' } })
  assert.equal((await one(t, r, ID)).count, 1)
})

test('row level security switched on by execute inside a do block is needs-you', async t => {
  const loop = 'do $$ declare t text; begin\n for t in select tablename from pg_tables loop\n execute format(\'alter table %I enable row level security\', t); end loop; end $$;'
  const secrets = 'create function f() returns event_trigger language plpgsql as $f$ begin -- no\n execute \'alter table a ENABLE ROW LEVEL SECURITY\'; end $f$;'
  for (const text of [loop, secrets, 'do $$ begin alter table a enable row level security; end $$', 'do $$ begin create table b (); end $$']) {
    const { findings, notChecked } = await look(t, repo(t, 'create table a ();', text))
    assert.deepEqual([findings, notChecked.map(n => [n.kind, n.reason])], [[], [['needs-you', 'not-certain']]], text)
    assert.match(notChecked[0].text, /20260102_a\.sql', line 1/)
  }
  // Nothing is left for it to decide.
  await none(t, repo(t, `create table a (); ${ON('a')}`, loop), ID)
  // A block or a function about something else, or one that only speaks of it in a comment, decides nothing.
  for (const text of ["do $$ begin execute 'grant select on a to b'; end $$", "create function f() as $$ begin /* row level security */ execute 'select 1'; end $$"]) assert.deepEqual(open('create table a ()', text), ['a'])
  // One that may switch it off, or make a table without it, when every known table has it.
  for (const text of [loop.replace('enable', 'disable'), secrets.replace('ENABLE', 'DISABLE'), 'do $$ begin create table b (); end $$']) {
    assert.deepEqual((await look(t, repo(t, `create table a (); ${ON('a')}`, text))).notChecked.map(n => n.reason), ['not-certain'], text)
  }
})

test('a file without the name of a migration is never applied: it secures nothing and makes no table', async t => {
  const at = name => `supabase/migrations/${name}`, make = 'create table a ();'
  for (const name of ['enable_rls.sql', '20260102.sql', '20260102-a.sql', '20260102_a.SQL']) assert.equal((await one(t, makeRepo(t, { files: { [at('20260101_a.sql')]: make, [at(name)]: ON('a') } }), ID)).count, 1, name)
  await none(t, makeRepo(t, { files: { [at('20260101_a.sql')]: `${make} ${ON('a')}`, [at('more.sql')]: 'create table b ();', [at('open.sql')]: "select 'a" } }), ID)
  await none(t, makeRepo(t, { files: { [at('20260101_a.sql')]: make, [at('20260102_.sql')]: ON('a') } }), ID)
})

test('a file that cannot be read or understood is needs-you by name, and no finding is made of the rest', async t => {
  for (const text of ["select 'a", '/* a', 'do $$ a', 'copy a from stdin;\n1\n\\.\n', 'create table u&"a" ()', `-- ${'x'.repeat(2 ** 20)}`]) {
    const r = repo(t, 'create table a ();', text)
    r.write('apps/b/supabase/migrations/1_a.sql', 'create table b ();')
    r.commit('b')
    const { findings, notChecked } = await look(t, r)
    assert.deepEqual([findings.map(f => f.path), notChecked.map(n => n.kind)], [['apps/b/supabase/migrations'], ['needs-you']], text.slice(0, 40))
    assert.match(notChecked[0].text, /20260102_a\.sql'/)
  }
})

test('a new table brings a dismissed item back, and what is not certain closes nothing', async t => {
  const r = repo(t, 'create table a ();'), { env } = fakeHome(t)
  const { findings: [f], store } = await look(t, r, { env })
  store.judge([{ id: f.id, rev: f.rev, as: 'dismissed', reason: 'accepted-risk' }])
  assert.equal((await look(t, r, { env })).findings.length, 0)
  r.write('supabase/migrations/20260102_a.sql', 'create table b ();')
  r.commit('b')
  assert.equal((await look(t, r, { env })).findings[0].count, 2)
  r.write('supabase/migrations/20260103_a.sql', "do $$ begin execute 'alter table a enable row level security'; end $$;")
  r.commit('c')
  assert.deepEqual((await look(t, r, { env })).findings.map(x => x.stale), [true])
})

test('a folder of migrations that is a link out of the repository closes nothing', async t => {
  const r = repo(t, 'create table a ();'), { env } = fakeHome(t), folder = path.join(r.dir, 'supabase')
  r.write('apps/b/supabase/migrations/1_a.sql', 'select 1;') // still there, so the list of targets is not empty
  r.commit('b')
  await look(t, r, { env })
  fs.rmSync(folder, { recursive: true })
  fs.symlinkSync('/etc', folder)
  r.commit('link')
  const { findings, notChecked } = await look(t, r, { env })
  assert.deepEqual([findings.map(f => f.stale), notChecked.map(n => n.kind)], [[true], ['needs-you']])
})
