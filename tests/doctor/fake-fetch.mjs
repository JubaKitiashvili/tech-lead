// tests/doctor/fake-fetch.mjs
// fetch from recorded answers, so that no test reaches the network.
//
// As a preload (`node --import <this file>`, doctor(env, args, {node: FAKE_FETCH})) it replaces
//   globalThis.fetch. DOCTOR_FAKE_FETCH names a JSON file with the answers; each request is added to
//   <that file>.sent, one JSON line. Without the variable every request fails.
// fakeFetch(answers, onRequest?) -> fetch, for a test in this process: set it as globalThis.fetch and
//   put the real one back. Its `sent` is the list of requests: {method, url, headers, body}.
// answers: {'<METHOD> <url>': answer}, answer: {status = 200, headers, body}, or a list of answers for
//   one call after the other; the last one stays. A body that is no string is sent as JSON. 'never'
//   answers only to the abort signal, 'fails' is a network error. Any other address is an error too.
// FAKE_FETCH: the arguments for node.
import fs from 'node:fs'

export const FAKE_FETCH = Object.freeze(['--import', import.meta.url])

export function fakeFetch(answers = {}, onRequest = () => {}) {
  const sent = [], turns = new Map()
  const fetch = async (input, init = {}) => {
    const request = new Request(input, { ...init, signal: undefined }), key = `${request.method} ${request.url}`
    const seen = { method: request.method, url: request.url, headers: Object.fromEntries(request.headers), body: await request.text() }
    sent.push(seen)
    onRequest(seen)
    if (!Object.hasOwn(answers, key)) throw new TypeError(`fake-fetch: no answer is recorded for ${key}`)
    const turn = turns.get(key) ?? 0, list = [answers[key]].flat(), answer = list[Math.min(turn, list.length - 1)]
    turns.set(key, turn + 1)
    if (answer === 'fails') throw new TypeError('fetch failed')
    if (answer === 'never') return new Promise((_, reject) => { init.signal?.addEventListener('abort', () => reject(init.signal.reason)) })
    const { status = 200, headers, body = '' } = answer
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })
  }
  return Object.assign(fetch, { sent })
}

if (process.execArgv.some(arg => arg.endsWith('/fake-fetch.mjs'))) {
  const file = process.env.DOCTOR_FAKE_FETCH
  const answers = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
  globalThis.fetch = fakeFetch(answers, seen => { if (file) fs.appendFileSync(`${file}.sent`, `${JSON.stringify(seen)}\n`) })
}
