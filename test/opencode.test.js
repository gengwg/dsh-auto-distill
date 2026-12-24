// The OpenCode side only: which events count, what is read, and what is asked.
import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import plugin from '../opencode/index.js'
import { health } from '../opencode/health.js'

const realSetTimeout = globalThis.setTimeout
const wait = (ms) => new Promise((resolve) => { realSetTimeout(resolve, ms) })
/** Polls with the real clock, so a slow disk makes a test slower instead of wrong. */
async function until(done) {
  for (let i = 0; i < 400; i++) { if (done()) return; await wait(20) }
  assert.fail(`still not true: ${done}`)
}

let home, root, stop, consoleError
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'auto-distill-'))
  process.env.XDG_STATE_HOME = home
  root = join(home, 'opencode-auto-distill')
  stop = undefined
  consoleError = console.error
  console.error = () => {}
})
afterEach(async () => {
  await stop?.()
  console.error = consoleError
  delete process.env.XDG_STATE_HOME
  rmSync(home, { recursive: true, force: true })
})

const REPLY = JSON.stringify({ memories: [{ type: 'decision', title: 'Use tabs', content: 'Tabs.', quote: 'always use tabs in the parser' }], lessons: [] })
const context = [
  { type: 'compaction', status: 'completed', summary: 'Earlier: chose the parser.', time: { created: 1 } },
  { type: 'user', text: 'always use tabs in the parser', time: { created: 2 } },
  { type: 'synthetic', text: 'INJECTED', time: { created: 3 } },
  { type: 'assistant', content: [{ type: 'reasoning', text: 'PRIVATE THOUGHT' }, { type: 'text', text: 'done' }, { type: 'tool', output: 'TOOL OUTPUT' }], time: { created: 4, completed: 5 } },
]

async function start(options, { events = [], sessions = {}, messages = context, generate = async () => ({ text: REPLY }), getError, subscribe } = {}) {
  const calls = []
  const notFound = Object.assign(new Error('gone'), { _tag: 'SessionNotFoundError' })
  let types
  stop = await plugin.setup({
    options,
    session: { get: async ({ sessionID }) => { if (getError || !sessions[sessionID]) throw getError ?? notFound; return sessions[sessionID] }, context: async () => messages },
    experimental: { generate: { text: (input) => { calls.push(input); return generate(input) } } },
    event: { subscribe: subscribe ?? async function* (o) {
      types = o.types
      for (const [type, sessionID] of events) yield { type, data: { sessionID } }
      await new Promise((resolve) => { o.signal.addEventListener('abort', resolve) })
    } },
  })
  return { calls, types: () => types }
}
const waiting = () => readdirSync(join(root, 'waiting')).filter((f) => !f.endsWith('.tmp')).sort()

test('waits on the events OpenCode sends, not on session.idle, and forgets deleted sessions', async () => {
  const { types } = await start({}, { events: [
    ['session.execution.started', 'a'], ['session.execution.succeeded', 'a'], ['session.execution.failed', 'b'],
    ['session.execution.succeeded', 'c'], ['session.deleted', 'c'],
  ] })
  await until(() => !existsSync(join(root, 'waiting/c.due')) && waiting().join() === 'a.due,b.due')
  assert.ok(!types().includes('session.idle'))
  const dueAt = Number(readFileSync(join(root, 'waiting/a.due'), 'utf8'))
  assert.ok(Math.abs(dueAt - Date.now() - 30 * 60_000) < 20_000)
})

async function check(t, options, setup) {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const p = await start({ minUserMessages: 1, ...options }, setup)
  for (const id of Object.keys(setup.sessions)) writeFileSync(join(root, `waiting/${id}.due`), '0')
  t.mock.timers.tick(60_000)
  // Every session has been taken, and is either finished or waiting for a later time.
  await until(() => !waiting().some((f) => f.endsWith('.claimed')) && !waiting().some((f) => readFileSync(join(root, 'waiting', f), 'utf8') === '0'))
  return p
}

test('asks the session\'s model about the conversation only, and skips subagents', async (t) => {
  const { calls } = await check(t, {}, { sessions: {
    s: { title: 'Parser', location: { directory: home }, time: { created: 0 }, model: { providerID: 'p', id: 'm', variant: 'high' } },
    child: { parentID: 's', time: { created: 0 } },
  } })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].model, { providerID: 'p', id: 'm' })
  assert.deepEqual(JSON.parse(calls[0].prompt.split('The messages:\n')[1]), [
    { role: 'assistant', text: 'Earlier: chose the parser.' }, { role: 'user', text: 'always use tabs in the parser' }, { role: 'assistant', text: 'done' },
  ])
  const [file] = readdirSync(join(root, 'reviews'))
  assert.match(readFileSync(join(root, 'reviews', file), 'utf8'), /Use tabs/)
  assert.deepEqual(waiting(), [])
})

test('problems are written to a file, because OpenCode does not show them', async (t) => {
  await check(t, { model: 'cheap/small/model' }, {
    sessions: { s: { location: { directory: home }, time: { created: 0 } } },
    generate: async ({ model }) => { throw new Error(`no such model ${model.providerID} ${model.id}`) },
  })
  assert.match(readFileSync(join(root, 'problems.log'), 'utf8'), /no such model cheap small\/model; will retry/)
})

const parser = { title: 'Parser', location: { directory: tmpdir() }, time: { created: 0 } }
const said = (call) => JSON.parse(call.prompt.split('The messages:\n')[1]).map((m) => m.text)

test('a reply still being written, and anything after it, waits for the next time', async (t) => {
  const messages = [
    { type: 'user', text: 'first question', time: { created: 5 } }, { type: 'assistant', content: [{ type: 'text', text: 'first answer' }], time: { created: 5, completed: 6 } },
    { type: 'user', text: 'after the clock went back', time: { created: 2 } }, { type: 'assistant', content: [{ type: 'text', text: 'half an ans' }], time: { created: 3 } },
  ]
  const { calls } = await check(t, {}, { sessions: { s: parser }, messages })
  assert.deepEqual(said(calls[0]), ['first question', 'first answer', 'after the clock went back'])
  messages[3] = { ...messages[3], content: [{ type: 'text', text: 'half an answer, now whole' }], time: { created: 3, completed: 9 } }
  writeFileSync(join(root, 'waiting/s.due'), '0')
  t.mock.timers.tick(60_000)
  await until(() => calls.length === 2)
  assert.deepEqual(said(calls[1]), ['half an answer, now whole'])
})

test('a reply that never finished does not hide what came after it', async (t) => {
  const { calls } = await check(t, {}, { sessions: { s: parser }, messages: [
    { type: 'user', text: 'one question', time: { created: 1 } }, { type: 'assistant', content: [{ type: 'text', text: 'cut off by a cra' }], time: { created: 2 } },
    { type: 'user', text: 'another question', time: { created: 3 } }, { type: 'assistant', content: [{ type: 'text', text: 'answered' }], time: { created: 4, completed: 5 } },
  ] })
  assert.deepEqual(said(calls[0]), ['one question', 'cut off by a cra', 'another question', 'answered'])
})

test('OpenCode\'s reasons decide whether the text may be to blame, and whether a call was made', async (t) => {
  const cases = { 'p/filtered': { reason: 'content_filter', message: 'no' }, 'p/limited': { reason: 'rate_limit', message: 'slow down' }, 'p/gone': { _tag: 'ModelNotFoundError', message: 'gone' } }
  const sessions = Object.fromEntries(Object.keys(cases).map((route) => [route.slice(2), { ...parser, model: { providerID: 'p', id: route.slice(2) } }]))
  const failOnce = { sessions, generate: async ({ model }) => { throw cases[`p/${model.id}`] } }
  await check(t, {}, failOnce)
  assert.equal(readdirSync(join(root, 'calls')).length, 2, 'an unknown model costs nothing')
  await stop()
  t.mock.timers.reset()
  // Each model has worked for another session since; only a refusal now counts against the text.
  for (const route of Object.keys(cases)) { health.paused.clear(); health.worked.set(route, Date.now() + 1000) }
  await check(t, {}, failOnce)
  const badReplies = (id) => JSON.parse(readFileSync(join(root, `progress/${id}.json`), 'utf8')).badReplies
  assert.deepEqual(['filtered', 'limited', 'gone'].map(badReplies), [1, 0, 0])
})

test('a failed lookup keeps the session waiting; a deleted session is let go', async (t) => {
  await check(t, {}, { sessions: { s: parser }, getError: new Error('database is locked') })
  assert.deepEqual(waiting(), ['s.due'])
  assert.match(readFileSync(join(root, 'problems.log'), 'utf8'), /database is locked; will retry/)
  await stop()
  t.mock.timers.reset()
  await check(t, {}, { sessions: { s: undefined } })
  assert.deepEqual(waiting(), [])
})

test('listens again after the event stream ends or fails', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let times = 0
  await start({}, { async *subscribe({ signal }) {
    if (++times === 1) return
    if (times === 2) throw new Error('stream broke')
    yield { type: 'session.execution.succeeded', data: { sessionID: 'late' } }
    await new Promise((resolve) => { signal.addEventListener('abort', resolve) })
  } })
  for (const expected of [2, 3]) await until(() => { t.mock.timers.tick(30_000); return times >= expected })
  await until(() => waiting().join() === 'late.due')
  assert.match(readFileSync(join(root, 'problems.log'), 'utf8'), /stream ended; listening again[\s\S]*stream broke/)
})

test('wrong options are refused, and the log says why', async () => {
  await assert.rejects(start({ autosave: true }), /unknown option autosave/)
  await assert.rejects(start({ autoSave: 'yes' }), /autoSave must be a boolean/)
  await assert.rejects(start({ model: 'gpt' }), /provider\/model/)
  assert.match(readFileSync(join(root, 'problems.log'), 'utf8'), /unknown option autosave[\s\S]*must be a boolean/)
})
