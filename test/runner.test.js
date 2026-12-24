// The real runner and files. The harness and the Engram binary are stand-ins.
import { afterEach, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { BadReply, Refused } from '../src/distill.js'
import { DEFAULTS, Runner } from '../src/runner.js'
import { Store } from '../src/store.js'

const HOUR = 3_600_000
const QUOTE = 'always use tabs in the parser'
const REPLY = JSON.stringify({
  memories: [{ type: 'decision', title: 'Use tabs', content: 'Tabs, as the vendor needs them.', quote: QUOTE }],
  lessons: [{ topic: 'parser', lesson: 'Ask first.', quote: QUOTE }],
})
const FAKE = 'a1B2c3D4e5F6g7H8i9J0'

let home, warnings, runners
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'auto-distill-')); warnings = []; runners = [] })
afterEach(async () => {
  for (const runner of runners) await runner.stop()
  rmSync(home, { recursive: true, force: true })
})

const session = (users = 3, size = 0, from = 0) => ({
  cwd: home, title: 'Parser', source: 'dsh', ownFrom: 0,
  messages: Array.from({ length: users }, (_, i) => ({ seq: from + i, role: 'user', text: `${QUOTE} ${from + i}${'x'.repeat(size)}` })),
})

/** One harness process. Several can share the same home. */
async function start(sessions, { reply = () => REPLY, ...config } = {}) {
  const calls = []
  const warn = (line) => warnings.push(line)
  const store = new Store({ root: home, reviewDir: '', engram: 'engram', label: 'distill', warn, ...config })
  await store.init()
  const runner = new Runner({
    store, warn, config: { ...DEFAULTS, ...config },
    host: { load: async (id) => sessions[id] && {
      ...sessions[id],
      ask: async (system, text, signal) => {
        calls.push(JSON.parse(text).map((m) => m.text))
        return reply(calls.length, signal, id)
      },
    } },
  })
  runners.push(runner)
  return { runner, store, calls, now: (id = 's') => runner.distill(id, { minUserMessages: 1 }) }
}

const review = () => readdirSync(join(home, 'reviews')).map((f) => readFileSync(join(home, 'reviews', f), 'utf8')).join('')
const progress = (id = 's') => JSON.parse(readFileSync(join(home, `progress/${id}.json`), 'utf8'))
const dueAt = (id = 's') => (existsSync(join(home, `waiting/${id}.due`)) ? Number(readFileSync(join(home, `waiting/${id}.due`), 'utf8')) : undefined)
const waiting = () => readdirSync(join(home, 'waiting')).sort()
const about = (time, expected) => assert.ok(Math.abs(time - expected) < 90_000, `${time} is not about ${expected}`)
function engram(body) {
  const path = join(home, 'engram')
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

// ---- results

test('writes a quoted review and does not run Engram by default', async () => {
  const p = await start({ s: session() }, { engram: engram(`touch ${home}/called`) })
  const r = await p.now()
  assert.deepEqual([r.memories, r.saved, r.lessons], [1, 0, 1])
  assert.match(review(), /## Parser \(personal\)[\s\S]*\*\*Use tabs\*\* \[decision\][\s\S]*> always use tabs in the parser[\s\S]*Not saved: autoSave is off/)
  assert.ok(!existsSync(join(home, 'called')))
})

test('autoSave passes the note to Engram as arguments and shows how to delete it', async () => {
  const p = await start({ s: session() }, { autoSave: true, engram: engram(`printf '%s\\n' "$@" > ${home}/args; echo 'Memory saved: #42 "Use tabs"'`) })
  await p.now()
  const args = readFileSync(join(home, 'args'), 'utf8')
  assert.match(args, /^save\nUse tabs\nTabs, as the vendor needs them\.\n\nAuto-distilled, unreviewed\. Source: dsh session s/)
  assert.match(args, /--project\npersonal\n--org\ndistill\n--topic\ndistill\/use-tabs/)
  assert.match(review(), /engram delete 42/)
})

test('an Engram failure is shown without the memory text, and does not repeat the model call', async () => {
  for (const [id, body] of [['a', 'echo broken >&2; exit 1'], ['b', 'exit 3']]) {
    const p = await start({ [id]: session() }, { autoSave: true, engram: engram(body) })
    await p.now(id)
    await p.now(id)
    assert.equal(p.calls.length, 1)
  }
  assert.match(review(), /Not saved: Engram failed/)
  assert.match(warnings.join('\n'), /broken[\s\S]*memory: 3/)
  assert.doesNotMatch(warnings.join('\n'), /vendor/)
})

test('a credential in the title or a provider error stays out of the review and the log', async () => {
  const p = await start({ s: { ...session(), title: `Fix DB_PASSWORD=${FAKE}` }, t: session() },
    { reply: (n) => { if (n > 1) throw new Error(`bad request: token=${FAKE}`); return REPLY } })
  await p.now()
  await p.store.wait('t', 0)
  await p.runner.poll()
  assert.match(review(), /Fix DB_/)
  assert.match(warnings.join(), /bad request/)
  assert.doesNotMatch(review() + warnings.join(), new RegExp(FAKE))
})

test('files are private to the user', async () => {
  const p = await start({ s: session() })
  await p.store.wait('s', 5)
  await p.now()
  const [file] = readdirSync(join(home, 'reviews'))
  for (const path of [`reviews/${file}`, 'progress/s.json', 'waiting/s.due']) assert.equal(statSync(join(home, path)).mode & 0o077, 0, path)
})

// ---- progress

test('a later run reads only what was said since', async () => {
  const s = session()
  const p = await start({ s })
  await p.now()
  s.messages.push({ seq: 3, role: 'user', text: 'now a new question' })
  await p.now()
  assert.deepEqual(p.calls[1], ['now a new question'])
})

test('a failure part way keeps finished parts and repeats only the rest', async () => {
  let broken = true
  const p = await start({ s: session(24, 5000) }, { reply: (n) => { if (broken && n === 2) throw new Error('down'); return REPLY } })
  await assert.rejects(p.now(), /down/)
  assert.match(review(), /Use tabs/)
  broken = false
  await p.now()
  const [first, failed, ...rest] = p.calls
  assert.deepEqual(rest[0], failed)
  assert.equal([first, ...rest].flat().length, 24)
})

test('progress does not move when the review cannot be written', async () => {
  const p = await start({ s: session() })
  mkdirSync(p.store.reviewFile)
  await assert.rejects(p.now(), /EISDIR/)
  assert.ok(!existsSync(join(home, 'progress/s.json')))
  rmSync(p.store.reviewFile, { recursive: true })
  await p.now()
  assert.match(review(), /Use tabs/)
})

test('no call is paid for when the review folder cannot be written', async () => {
  const p = await start({ s: session() })
  chmodSync(join(home, 'reviews'), 0o500)
  await assert.rejects(p.now(), /EACCES/)
  assert.deepEqual([p.calls, readdirSync(join(home, 'calls'))], [[], []])
  rmSync(join(home, 'reviews'), { recursive: true })
  await p.now()
  assert.match(review(), /Use tabs/)
})

test('a cancelled run uses no call', async () => {
  const p = await start({ s: session() })
  await assert.rejects(p.runner.distill('s', { minUserMessages: 1, signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.deepEqual([p.calls, readdirSync(join(home, 'calls'))], [[], []])
})

test('a fork counts inherited messages but sends only its own', async () => {
  const p = await start({ s: { ...session(5), ownFrom: 4 } })
  await p.store.wait('s', 0)
  await p.runner.poll()
  assert.deepEqual(p.calls, [[`${QUOTE} 4`]])
})

test('a damaged progress file is reported and does not stop other sessions', async () => {
  const p = await start({ s: session(), t: session() })
  writeFileSync(join(home, 'progress/s.json'), '{"doneS')
  for (const id of ['s', 't']) await p.store.wait(id, 0)
  await p.runner.poll()
  assert.equal(p.calls.length, 2)
  assert.match(warnings.join(), /session s is damaged/)
  assert.equal(progress().doneSeq, 3)
})

// ---- waiting

test('a quiet session waits idleMinutes, a busy one a day', async () => {
  const p = await start({})
  await p.runner.quiet('s')
  about(dueAt(), Date.now() + HOUR / 2)
  p.runner.busy('s')
  await p.runner.quiet('s')
  about(dueAt(), Date.now() + HOUR / 2)
  await p.runner.busy('s')
  about(dueAt(), Date.now() + 24 * HOUR)
})

test('only sessions whose time has come are distilled, by any process, once', async () => {
  const sessions = { s: session(), t: session() }
  const [a, b] = [await start(sessions), await start(sessions)]
  await a.runner.quiet('t')
  await a.store.wait('s', Date.now() - 1)
  await Promise.all([a.runner.poll(), b.runner.poll(), a.runner.poll()])
  assert.equal(a.calls.length + b.calls.length, 1)
  assert.deepEqual(waiting(), ['t.due'])
})

test('a turn that ends during a distill is still waiting afterwards', async () => {
  const [a, b] = [await start({}), await start({ s: session() }, { reply: async () => { await a.runner.quiet('s'); return REPLY } })]
  await a.store.wait('s', 0)
  await b.runner.poll()
  assert.equal(b.calls.length, 1)
  about(dueAt(), Date.now() + HOUR / 2)
})

test('a retry does not replace the time a newer turn has set', async () => {
  const [a, b] = [await start({}), await start({ s: session() }, { reply: async () => { await a.runner.busy('s'); throw new Error('down') } })]
  await a.store.wait('s', 0)
  await b.runner.poll()
  about(dueAt(), Date.now() + 24 * HOUR)
})

test('a session claimed by a process that died is picked up again', async () => {
  const p = await start({ s: session() })
  await p.store.wait('s', 0)
  await p.store.claim('s', Date.now())
  await p.runner.poll()
  assert.equal(p.calls.length, 0)
  const old = new Date(Date.now() - HOUR)
  utimesSync(join(home, 'waiting', waiting()[0]), old, old)
  await p.runner.poll()
  await p.runner.poll()
  assert.equal(p.calls.length, 1)
  assert.deepEqual(waiting(), [])
})

test('short and unknown sessions are left alone', async () => {
  const p = await start({ s: session(2) })
  for (const id of ['s', 'gone']) await p.store.wait(id, 0)
  await p.runner.poll()
  assert.deepEqual([p.calls, waiting(), warnings], [[], [], []])
})

// ---- locks, limits and failures

test('a session being distilled is not read a second time; a dead lock is taken over', async () => {
  let release
  const p = await start({ s: session() }, { reply: () => new Promise((resolve) => { release = () => resolve(REPLY) }) })
  const first = p.now()
  while (!release) await new Promise(setImmediate)
  const q = await start({ s: session() })
  assert.equal((await q.now()).status, 'busy')
  release()
  await first
  assert.ok(!existsSync(join(home, 'progress/s.lock')))

  await q.store.lock('s')
  const old = new Date(Date.now() - HOUR)
  utimesSync(join(home, 'progress/s.lock'), old, old)
  const release2 = await q.store.lock('s')
  assert.ok(release2)
  writeFileSync(join(home, 'progress/s.lock'), 'someone else')
  await release2()
  assert.ok(existsSync(join(home, 'progress/s.lock')), 'must not remove a lock it no longer holds')
})

test('the daily limit holds across processes, counts failures, and the rest waits for tomorrow', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `s${i}`)
  const sessions = Object.fromEntries(ids.map((id) => [id, session()]))
  const processes = await Promise.all(ids.map(() => start(sessions, { maxCallsPerDay: 2, reply: () => { throw new Error('down') } })))
  await Promise.allSettled(processes.map((p, i) => p.now(ids[i])))
  assert.equal(processes.flatMap((p) => p.calls).length, 2)
  const later = await start(sessions, { maxCallsPerDay: 2 })
  await later.store.wait('s0', 0)
  await later.runner.poll()
  about(dueAt('s0'), new Date().setHours(24, 5, 0, 0))
  assert.match(warnings.join(), /daily limit of 2 calls reached/)
})

test('a model that is down is left alone longer each time, and the session is not lost', async () => {
  let down = true
  const p = await start({ s: session() }, { reply: () => { if (down) throw new Error('down'); return REPLY } })
  for (const hours of [0.5, 1, 2, 4]) {
    for (const pause of p.runner.paused.values()) pause.until = 0
    await p.store.wait('s', 0)
    await p.runner.poll()
    about(dueAt(), Date.now() + hours * HOUR)
  }
  down = false
  p.runner.paused.get('default').until = 0
  await p.store.wait('s', 0)
  await p.runner.poll()
  assert.match(review(), /Use tabs/)
  assert.deepEqual(waiting(), [])
})

test('a part the model cannot handle is skipped after three tries, and the rest is read', async () => {
  const p = await start({ s: session(24, 5000) }, { reply: (n) => { if (n <= 3) throw new BadReply('cut off'); return REPLY } })
  await assert.rejects(p.now(), /cut off/)
  await assert.rejects(p.now(), /cut off/)
  const r = await p.now()
  assert.ok(r.skipped > 0 && r.memories > 0)
  assert.equal(progress().doneSeq, 24)
  assert.match(review(), /messages were skipped: the model could not handle them in 3 tries \(cut off\)/)
})

test('a provider that is down never makes messages disappear', async () => {
  const p = await start({ s: session() }, { maxCallsPerDay: 50, reply: () => { throw new Error('401') } })
  for (let i = 0; i < 12; i++) await assert.rejects(p.now(), /401/)
  assert.equal(progress().doneSeq, 0)
})

test('text the provider refuses is skipped, but only once the same model works for others', async () => {
  const p = await start({ s: session(), t: session(12) }, { maxCallsPerDay: 50, reply: (_n, _signal, id) => { if (id === 's') throw new Refused('content policy'); return REPLY } })
  for (let i = 0; i < 5; i++) await assert.rejects(p.now(), /content policy/)
  assert.equal(progress().badReplies, 0)
  for (let i = 0; i < 2; i++) {
    await sleep(5)
    p.runner.answered('default')
    await sleep(5)
    await assert.rejects(p.now(), /content policy/)
  }
  p.runner.answered('default')
  p.runner.worked.set('default', Date.now() + 1000)
  assert.equal((await p.now()).skipped, 3)
  assert.match(review(), /3 messages were skipped: the model could not handle them/)
})

test('a rate limit is never the text\'s fault, even while the model works for others', async () => {
  const p = await start({ s: session() }, { maxCallsPerDay: 50, reply: () => { throw new Error('429') } })
  for (let i = 0; i < 8; i++) {
    p.runner.worked.set('default', Date.now() + 1000)
    await assert.rejects(p.now(), /429/)
  }
  assert.deepEqual([progress().doneSeq, progress().badReplies], [0, 0])
})

test('a dead model costs one call however many sessions use it, and holds up nobody else', async () => {
  const dead = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`dead${i}`, { ...session(), route: 'gone/model' }]))
  const p = await start({ ...dead, healthy: { ...session(), route: 'good/model' } }, {
    maxCallsPerDay: 3, reply: (_n, _signal, id) => { if (id !== 'healthy') throw new Error('no such model'); return REPLY },
  })
  for (const [i, id] of Object.keys(dead).entries()) await p.store.wait(id, i + 1)
  await p.store.wait('healthy', 1000)
  await p.runner.poll()
  assert.equal(p.calls.length, 2)
  assert.match(review(), /Session healthy/)
  assert.equal(warnings.length, 1)
  const [first, ...rest] = Object.keys(dead).map((id) => dueAt(id))
  about(first, Date.now() + HOUR / 2)
  assert.ok(rest.every((time) => time < first), 'the session that failed must go last')
})

test('a model that has not answered for two weeks is given up on, a short holiday is not enough', async () => {
  const p = await start({ s: session(), t: session() }, { reply: () => { throw new Error('gone') } })
  const old = { doneSeq: 0, badReplies: 0, failedAt: 1, failingSince: Date.now() - 15 * 24 * HOUR, route: 'default' }
  writeFileSync(join(home, 'progress/s.json'), JSON.stringify({ ...old, waits: 20 }))
  writeFileSync(join(home, 'progress/t.json'), JSON.stringify({ ...old, waits: 2 }))
  assert.equal((await p.now()).skipped, 3)
  assert.match(review(), /3 messages were skipped: default has not answered for two weeks \(gone\)/)
  await assert.rejects(p.now('t'), /gone/)
  assert.deepEqual([progress('t').doneSeq, progress('t').waits], [0, 3])
})

test('a text that keeps failing waits longer each time, even while the model works for others', async () => {
  const p = await start({ s: session(), t: session() }, { maxCallsPerDay: 50, reply: () => { throw new Error('timed out') } })
  for (const hours of [0.5, 1, 2, 4]) {
    p.runner.answered('default') // another session went well
    await p.store.wait('s', 0)
    await p.runner.poll()
    about(dueAt(), Date.now() + hours * HOUR)
  }
})

test('after two weeks all parts are given up on at once, and a change of model starts afresh', async () => {
  const sessions = { s: { ...session(24, 5000), route: 'gone/model' }, t: { ...session(), route: 'new/model' } }
  const p = await start(sessions, { reply: () => { throw new Error('gone') } })
  const old = { doneSeq: 0, badReplies: 0, failedAt: 1, failingSince: Date.now() - 15 * 24 * HOUR, waits: 25, route: 'gone/model' }
  for (const id of ['s', 't']) { writeFileSync(join(home, `progress/${id}.json`), JSON.stringify(old)); await p.store.wait(id, 0) }
  await p.runner.poll()
  assert.equal(progress('s').doneSeq, 24)
  assert.deepEqual([progress('t').doneSeq, progress('t').waits], [0, 1])
  assert.equal(p.calls.length, 2)
})

test('after giving up, new messages get their full two weeks again', async () => {
  const s = { ...session(), route: 'gone/model' }
  const p = await start({ s }, { reply: () => { throw new Error('503') } })
  writeFileSync(join(home, 'progress/s.json'), JSON.stringify({ doneSeq: 0, badReplies: 0, failedAt: 1, failingSince: Date.now() - 15 * 24 * HOUR, waits: 25, route: 'gone/model' }))
  assert.equal((await p.now()).skipped, 3)
  s.messages.push({ seq: 3, role: 'user', text: 'a new question' })
  await assert.rejects(p.now(), /503/)
  assert.equal(progress().doneSeq, 3)
})

test('when only one part fails and the model works, the other parts are still read', async () => {
  const p = await start({ s: { ...session(24, 5000), route: 'good/model' } }, { reply: (n) => { if (n === 1) throw new Error('timed out'); return REPLY } })
  writeFileSync(join(home, 'progress/s.json'), JSON.stringify({ doneSeq: 0, badReplies: 0, failedAt: 1, failingSince: Date.now() - 15 * 24 * HOUR, waits: 25, route: 'good/model' }))
  p.runner.answered('good/model')
  const r = await p.now()
  assert.ok(r.skipped > 0 && r.skipped < 24 && r.memories > 0, JSON.stringify(r))
})

test('trying /distill again and again does not pause the automatic runs', async () => {
  const p = await start({ s: session() }, { maxCallsPerDay: 50, reply: () => { throw new Error('down') } })
  for (let i = 0; i < 6; i++) await assert.rejects(p.now(), /down/)
  assert.equal(p.runner.paused.size, 0)
})

test('a request that was never sent does not use up the allowance', async () => {
  const p = await start({ s: session() }, { maxCallsPerDay: 1, reply: () => { throw Object.assign(new Error('unknown model'), { unsent: true }) } })
  for (let i = 0; i < 3; i++) await assert.rejects(p.now(), /unknown model/)
  assert.deepEqual(readdirSync(join(home, 'calls')), [])
})

test('a session that could not be looked up keeps waiting', async () => {
  const p = await start({})
  p.runner.host.load = async () => { throw new Error('storage is busy') }
  await p.store.wait('s', 0)
  await p.runner.poll()
  about(dueAt(), Date.now() + HOUR / 2)
  assert.match(warnings.join(), /storage is busy; will retry/)
})

test('a session used again after it was listed is left alone', async () => {
  const p = await start({ a: session(), b: session() }, { reply: async () => { await p.runner.busy('b'); return REPLY } })
  for (const id of ['a', 'b']) await p.store.wait(id, 0)
  await p.runner.poll()
  assert.equal(p.calls.length, 1)
  about(dueAt('b'), Date.now() + 24 * HOUR)
})

test('finishing one claim leaves a later one alone', async () => {
  const { store } = await start({})
  await store.wait('s', 0)
  const first = await store.claim('s', Date.now())
  await store.wait('s', 0)
  const second = await store.claim('s', Date.now())
  assert.ok(first && second)
  await store.settle(first)
  assert.equal(waiting().length, 1)
  await store.putBack(second, 5)
  assert.deepEqual(waiting(), ['s.due'])
})

test('a process that was too slow to see the lock was replaced gives it back', async () => {
  const [a, b] = [await start({}), await start({})]
  const release = await a.store.lock('s')
  b.store.locked = async () => false // what it saw a moment ago
  assert.equal(await b.store.lock('s'), undefined)
  assert.ok(existsSync(join(home, 'progress/s.lock')))
  await release()
  assert.ok(!existsSync(join(home, 'progress/s.lock')), 'the owner still recognises its lock')
})

test('of many processes, one gets the lock, also when a dead one is in the way', async () => {
  const { store } = await start({})
  for (let round = 0; round < 40; round++) {
    const dead = round % 2 === 1
    if (dead) {
      writeFileSync(join(home, 'progress/s.lock'), 'dead')
      const old = new Date(Date.now() - HOUR)
      utimesSync(join(home, 'progress/s.lock'), old, old)
    }
    const locks = (await Promise.all(Array.from({ length: 8 }, () => store.lock('s')))).filter(Boolean)
    assert.ok(locks.length <= 1 && (dead || locks.length === 1), `${locks.length} locks in round ${round}`)
    for (const release of locks) await release()
    rmSync(join(home, 'progress/s.lock'), { force: true })
  }
})

test('stopping cancels the call and leaves the session waiting', async () => {
  const p = await start({ s: session() }, {
    reply: (_, signal) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)) }),
  })
  await p.store.wait('s', 0)
  const poll = p.runner.poll()
  while (!p.calls.length) await new Promise(setImmediate)
  await p.runner.stop()
  await poll
  assert.ok(dueAt() <= Date.now())
  assert.ok(!existsSync(join(home, 'progress/s.lock')))
  assert.deepEqual(warnings, [])
})
