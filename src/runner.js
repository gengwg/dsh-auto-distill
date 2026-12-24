// When to distill, what to do with the result, and what happens on failure.
// Knows nothing about the harness: that is `host`, one per harness.
//
// host.load(id) returns undefined for a session that should be left alone, else
//   { cwd, title, source, route, messages: [{ seq, role, text }], ownFrom, ask(system, prompt, signal) }
// seq only has to grow; messages before ownFrom were inherited from another session.
// route names the model: when it fails, every session that uses it waits.
// ask throws BadReply or Refused when the text may be to blame, any other error when it is
// not. error.unsent means that no request was made.
// load must throw, not return undefined, when it could not look.
import { accept, BadReply, chunk, cleanTurns, parse, prompt, Refused, SYSTEM } from './distill.js'
import { redact } from './redact.js'
import { FRESH, projectOf } from './store.js'

export const DEFAULTS = {
  autoSave: false, engram: 'engram', reviewDir: '', idleMinutes: 30, minUserMessages: 3, maxCallsPerDay: 20,
}

const MAX_CHUNK_CHARS = 60_000
const CALL_TIMEOUT_MS = 180_000
const POLL_MS = 60_000
const DAY_MS = 86_400_000
const RETRY_MS = 30 * 60_000
const MAX_RETRY_MS = 12 * 3_600_000
const MAX_BAD_REPLIES = 3 // the same text will not get a better answer
const GIVE_UP_MS = 14 * DAY_MS // and at least GIVE_UP_WAITS tries, so that a holiday does not count
const GIVE_UP_WAITS = 20

function reviewText({ id, title, project, memories, lessons }) {
  const lines = [`## ${title || 'Untitled session'} (${project})`, '', `Session ${id}`]
  for (const m of memories) lines.push('', `- **${m.title}** [${m.type}] ${m.content}`, `  > ${m.quote}`, '', `  ${m.outcome}`)
  for (const l of lessons) lines.push('', `- Lesson for \`${l.topic}\`: ${l.lesson}`, `  > ${l.quote}`)
  return lines.join('\n')
}

// A provider's error text can repeat parts of the request.
export const brief = (error) => redact(String(error.message)).slice(0, 300)

export class Runner {
  /** health can be shared by several runners in one process. */
  constructor({ store, config, host, warn, health = { paused: new Map(), worked: new Map() } }) {
    Object.assign(this, { store, config, host, warn, ...health })
    this.stopping = new AbortController()
    this.queue = Promise.resolve()
    this.retries = new Map()
  }

  start() {
    this.interval = setInterval(() => { this.polling ??= this.poll().finally(() => { this.polling = undefined }) }, POLL_MS).unref()
  }

  async stop() {
    this.stopping.abort()
    clearInterval(this.interval)
    await this.queue
    await this.store.writes.catch(() => {})
  }

  /** A turn began. Still waits, a day from now, in case the process dies before the turn ends. */
  busy(id) { return this.wait(id, DAY_MS) }
  quiet(id) { return this.wait(id, this.config.idleMinutes * 60_000) }
  wait(id, delay) { return this.store.wait(id, Date.now() + delay).catch((error) => this.warn(`cannot note session ${id}: ${error.code ?? error.message}`)) }

  /** One session at a time, so waking up to many waiting sessions does not start many model calls. */
  enqueue(job) {
    const result = this.queue.then(job)
    this.queue = result.catch(() => {})
    return result
  }

  async poll(now = Date.now()) {
    try {
      for (const id of await this.store.due(now)) {
        if (this.stopping.signal.aborted) return
        await this.enqueue(() => this.automatic(id, now))
      }
    } catch (error) {
      this.warn(`cannot check for waiting sessions: ${error.message}`)
    }
  }

  async automatic(id, now) {
    const claim = !this.stopping.signal.aborted && await this.store.claim(id, now)
    if (!claim) return
    try {
      const { status, until } = await this.distill(id, { minUserMessages: this.config.minUserMessages, automatic: true })
      this.retries.delete(id)
      if (status === 'limit') {
        this.warn(`daily limit of ${this.config.maxCallsPerDay} calls reached; session ${id} waits until tomorrow`)
        await this.store.putBack(claim, new Date().setHours(24, 5, 0, 0))
      } else if (status === 'paused') await this.store.putBack(claim, until)
      else if (status === 'busy') await this.store.putBack(claim, Date.now() + RETRY_MS)
      else await this.store.settle(claim)
    } catch (error) {
      if (this.stopping.signal.aborted) return this.store.putBack(claim, Date.now())
      const retry = this.retries.get(id) ?? 0
      this.retries.set(id, retry + 1)
      this.warn(`session ${id}: ${brief(error)}; will retry`)
      // After a pause the other sessions go first: if this text is the problem, they show that the model works.
      // The session's own, growing wait still applies, or one bad text could be retried after every success of another.
      await this.store.putBack(claim, Math.max(error.retryAt ?? 0, Date.now() + Math.min(RETRY_MS * 2 ** retry, MAX_RETRY_MS)))
    }
  }

  /** The model does not answer. Pause it for everyone, longer each time, instead of paying to find out per session. */
  pause(route) {
    const times = (this.paused.get(route)?.times ?? 0) + 1
    const until = Date.now() + Math.min(RETRY_MS * 2 ** (times - 1), MAX_RETRY_MS)
    this.paused.set(route, { times, until })
    return until
  }

  answered(route) {
    this.worked.set(route, Date.now())
    this.paused.delete(route)
  }

  /**
   * Read what a session said since last time. A part's memories and review entry are
   * written before progress moves past it, so an interrupted run repeats a part
   * rather than losing one.
   */
  async distill(id, { minUserMessages, signal, automatic = false }) {
    const { store, config } = this
    const stop = signal ? AbortSignal.any([signal, this.stopping.signal]) : this.stopping.signal
    const total = { memories: 0, saved: 0, lessons: 0, skipped: 0, status: 'done' }
    const release = await store.lock(id)
    if (!release) return { ...total, status: 'busy' }
    try {
      const session = await this.host.load(id)
      if (!session) return total
      const turns = cleanTurns(session.messages)
      if (turns.filter((turn) => turn.role === 'user').length < minUserMessages) return total
      const { doneSeq } = await store.get(id)
      const fresh = turns.filter((turn) => turn.seq >= Math.max(doneSeq, session.ownFrom ?? 0))
      const about = { id, title: redact(session.title ?? '').slice(0, 120), project: await projectOf(session.cwd) }
      const { route = 'default' } = session

      let goneSince = 0
      for (const part of chunk(fresh, MAX_CHUNK_CHARS)) {
        stop.throwIfAborted()
        const next = { ...FRESH, doneSeq: part.at(-1).seq + 1 }
        const skip = async (why) => {
          this.warn(`session ${id}: skipping ${part.length} messages: ${why}`)
          await store.review(`## ${about.title || 'Untitled session'} (${about.project})\n\nSession ${id}\n\n${part.length} messages were skipped: ${why}.`)
          await store.set(id, next)
          total.skipped += part.length
        }
        const stored = await store.get(id)
        const state = stored.route === route ? stored : { ...stored, ...FRESH } // failures of another model say nothing
        const failing = { route, failingSince: state.failingSince || Date.now(), waits: state.waits + 1 }
        const givenUp = failing.waits > GIVE_UP_WAITS && Date.now() - failing.failingSince > GIVE_UP_MS

        // Giving up covers the rest of this run, unless it turns out that the model does answer.
        if (goneSince && !(this.worked.get(route) > goneSince)) {
          await skip(`${route} has not answered for two weeks`)
          continue
        }

        await store.checkReviewDir()
        const until = automatic && this.paused.get(route)?.until
        if (until > Date.now()) {
          if (givenUp) {
            goneSince = failing.failingSince
            await skip(`${route} has not answered for two weeks`)
            continue
          }
          await store.set(id, { ...failing, badReplies: state.badReplies, failedAt: state.failedAt })
          return { ...total, status: 'paused', until }
        }
        const giveBack = await store.takeCall(config.maxCallsPerDay)
        if (!giveBack) return { ...total, status: 'limit' }
        let result
        try {
          result = accept(parse(await session.ask(SYSTEM, prompt(part), AbortSignal.any([stop, AbortSignal.timeout(CALL_TIMEOUT_MS)]))), part)
          this.answered(route)
        } catch (error) {
          if (error.unsent) await giveBack()
          if (stop.aborted) throw error
          if (error instanceof BadReply) this.answered(route)
          // A refusal can also mean a wrong setting. It is the text only if the model has since worked for another.
          const atFault = error instanceof BadReply
            || (error instanceof Refused && state.failedAt > 0 && this.worked.get(route) > state.failedAt)
          const badReplies = state.badReplies + (atFault ? 1 : 0)
          if (badReplies >= MAX_BAD_REPLIES) {
            await skip(`the model could not handle them in ${MAX_BAD_REPLIES} tries (${brief(error)})`)
            continue
          }
          if (!atFault && givenUp) {
            goneSince = failing.failingSince
            if (automatic) this.pause(route)
            await skip(`${route} has not answered for two weeks (${brief(error)})`)
            continue
          }
          await store.set(id, { ...failing, badReplies, failedAt: Date.now() })
          // Someone trying /distill again and again must not hold up the automatic runs.
          if (!atFault && automatic) error.retryAt = this.pause(route) + POLL_MS
          throw error
        }
        const { memories, lessons, dropped } = result
        for (const memory of memories) memory.outcome = await this.keep(memory, about, session.source, stop, total)
        if (memories.length || lessons.length) await store.review(reviewText({ ...about, memories, lessons }))
        if (dropped.length) this.warn(`dropped ${dropped.length} result(s): ${[...new Set(dropped)].join(', ')}`)
        await store.set(id, next)
        total.memories += memories.length
        total.lessons += lessons.length
      }
      return total
    } finally {
      await release()
    }
  }

  async keep(memory, { id, project }, harness, signal, total) {
    if (!this.config.autoSave) return 'Not saved: autoSave is off.'
    try {
      const saved = await this.store.save(memory, { project, signal, source: `${harness} session ${id}, ${new Date().toISOString().slice(0, 10)}` })
      total.saved++
      return `Saved to Engram. To remove it: \`engram delete ${saved ?? '<id>'}\``
    } catch (error) {
      if (signal.aborted) throw error
      // error.message repeats the whole command line, note included.
      this.warn(`Engram could not save a memory: ${redact(String(error.stderr ?? '')).trim().slice(0, 200) || error.code || error.signal || 'no output'}`)
      return 'Not saved: Engram failed.'
    }
  }
}
