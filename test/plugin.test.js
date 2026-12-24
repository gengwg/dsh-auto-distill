// The dsh side only: what is read from a session, what is sent, and what /distill answers.
import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Refused } from '../src/distill.js'
import { apply, Config, failed, inject } from '../src/index.js'

let home, disposers, consoleError
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'auto-distill-'))
  process.env.DSH_HOME = home
  disposers = []
  consoleError = console.error
  console.error = () => {}
})
afterEach(async () => {
  for (const dispose of disposers) await dispose()
  console.error = consoleError
  delete process.env.DSH_HOME
  rmSync(home, { recursive: true, force: true })
})

const text = (value) => [{ type: 'text', text: value }]
function session(id, { origin } = {}) {
  const events = [
    { type: 'request/header', data: { header: { config: { provider: 'mock', model: 'chat-model' } } } },
    { type: 'user/message', data: { source: { kind: 'skill-catalog' }, content: text('INJECTED CONTEXT') } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: text('always use tabs in the parser') } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'PRIVATE THOUGHT' }, ...text('done')] } } },
    { type: 'tool/result', data: { content: text('TOOL OUTPUT') } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: 'not a list' } },
  ].map((event, seq) => ({ seq, ...event }))
  return { id, header: { id, cwd: home, origin }, inheritedEventCount: 0, readEvents: async () => events, events }
}

async function start(config, { live = [], stored = [], finish = { kind: 'stop' }, fail } = {}) {
  const bus = new EventEmitter()
  const calls = []
  let command
  const find = (list, id) => list.find((s) => s.id === id)
  const reply = JSON.stringify({ memories: [{ type: 'decision', title: 'Use tabs', content: 'Tabs.', quote: 'always use tabs in the parser' }], lessons: [] })
  await apply({
    on: (event, listener) => bus.on(event, listener),
    effect: (make) => disposers.push(make()),
    inject: (_, use) => use({ effect: (make) => make(), commands: { register: (c) => { command = c; return () => {} } } }),
    sessionPersistence: {
      stat: async (id) => find(stored, id),
      open: async (id) => ({ ...find(stored, id), read: async () => ({ events: find(stored, id).events }), close: async () => {} }),
    },
    sessions: { get: (id) => find(live, id) },
    llm: { prepareCall: async (route) => ({ config: route, async *stream(options) {
      calls.push(options)
      if (fail) throw new Error(fail)
      bus.emit('called')
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: finish }
    } }) },
  }, Config(config))
  return { bus, calls, distill: (s) => command.handler({ agent: { session: s }, signal: new AbortController().signal }) }
}

test('/distill sends only the conversation, on the session\'s own model', async () => {
  const s = session('s')
  const dsh = await start({}, { live: [s] })
  const result = await dsh.distill(s)
  assert.match(result.text, /^Found 1 memories \(0 saved to Engram\) and 0 lessons/)
  const [call] = dsh.calls
  assert.deepEqual([call.provider, call.model, call.purpose], ['mock', 'chat-model', 'dsh-auto-distill'])
  assert.deepEqual(JSON.parse(call.messages[0].content[0].text), [
    { role: 'user', text: 'always use tabs in the parser' }, { role: 'assistant', text: 'done' },
  ])
  assert.match((await dsh.distill(s)).text, /Nothing new/)
})

test('the call carries no session id, which would make dsh attach the raw session log', async () => {
  const s = session('s')
  const dsh = await start({ provider: 'other', model: 'cheap' }, { live: [s] })
  await dsh.distill(s)
  assert.equal(dsh.calls[0].provider, 'other')
  assert.ok(!('sessionId' in dsh.calls[0]))
})

test('a reply that was cut off is not accepted', async () => {
  const s = session('s')
  const dsh = await start({}, { live: [s], finish: { kind: 'max-tokens' } })
  assert.match((await dsh.distill(s)).text, /the reply ended with max-tokens/)
})

test('an error is redacted before dsh stores it in the session', async () => {
  const s = session('s')
  const dsh = await start({}, { live: [s], fail: '401: api_key=a1B2c3D4e5F6g7H8 is not valid' })
  const { kind, text } = await dsh.distill(s)
  assert.equal(kind, 'error')
  assert.match(text, /^Distilling failed: 401: \[redacted\]/)
})

test('only a request the provider turned down can be the text\'s fault', () => {
  for (const status of [400, 413, 422]) assert.ok(failed({ message: 'no', status }) instanceof Refused, status)
  for (const code of ['CONTENT_REFUSED', 'CONTEXT_WINDOW_EXCEEDED']) assert.ok(failed({ message: 'no', code }) instanceof Refused, code)
  for (const status of [401, 404, 408, 429, 500, undefined]) assert.ok(!(failed({ message: 'no', status }) instanceof Refused), status)
})

test('session storage is required, so sessions cannot be dropped for lack of it', () => {
  assert.ok(inject.includes('sessionPersistence'))
})

test('turns mark a session as waiting; subagent turns do not', async () => {
  const dsh = await start({})
  dsh.bus.emit('session/event', session('s'), { type: 'turn/start' })
  dsh.bus.emit('session/event', session('s'), { type: 'turn/end' })
  dsh.bus.emit('session/event', session('child', { origin: 'subagent' }), { type: 'turn/end' })
  const dueAt = () => { try { return Number(readFileSync(join(home, 'auto-distill/waiting/s.due'), 'utf8')) } catch { return 0 } }
  for (let i = 0; i < 400 && Math.abs(dueAt() - Date.now() - 30 * 60_000) > 20_000; i++) await sleep(20)
  assert.ok(Math.abs(dueAt() - Date.now() - 30 * 60_000) < 20_000)
  assert.ok(!readdirSync(join(home, 'auto-distill/waiting')).some((name) => name.startsWith('child')))
})

test('a closed session is read from storage by the regular check', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const dsh = await start({ minUserMessages: 1 }, { stored: [session('s')] })
  writeFileSync(join(home, 'auto-distill/waiting/s.due'), '0')
  const called = once(dsh.bus, 'called')
  t.mock.timers.tick(60_000)
  await called
  for (let i = 0; i < 400 && readdirSync(join(home, 'auto-distill/waiting')).length; i++) await sleep(20)
  assert.equal(readdirSync(join(home, 'auto-distill/reviews')).length, 1)
})

test('provider without model is refused at start', async () => {
  await assert.rejects(start({ provider: 'x' }), /set provider and model together/)
})
