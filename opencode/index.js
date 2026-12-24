// The OpenCode 2.x side. Load this folder as a plugin; see "OpenCode" in the README.
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Refused, textOf } from '../src/distill.js'
import { brief, DEFAULTS, Runner } from '../src/runner.js'
import { Store } from '../src/store.js'
import { health } from './health.js'

const id = 'opencode-auto-distill'

const RECONNECT_MS = 30_000

// session.idle is in OpenCode's event list but is never sent (anomalyco/opencode#55358).
const ENDED = ['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted']

function configOf(options) {
  const unknown = Object.keys(options).filter((key) => !(key in DEFAULTS) && key !== 'model')
  if (unknown.length) throw new Error(`${id}: unknown option ${unknown.join(', ')}`)
  const config = { ...DEFAULTS, ...options }
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (typeof config[key] !== typeof value) throw new Error(`${id}: ${key} must be a ${typeof value}`)
  }
  const model = /^([^/]+)\/(.+)$/.exec(options.model ?? '')
  if (options.model && !model) throw new Error(`${id}: model must look like provider/model`)
  return { ...config, model: model && { providerID: model[1], id: model[2] } }
}

/**
 * OpenCode numbers nothing, so the creation time serves as the sequence, pushed up where
 * two messages share one or the clock went back. A last reply still being written is left
 * for next time: it would be read half and then counted as done. After a compaction OpenCode returns only
 * what follows it, so the summary stands in for the earlier messages.
 */
function messagesOf(context) {
  const messages = []
  let seq = 0
  const last = context.findLastIndex(({ type }) => type === 'user' || type === 'assistant')
  for (const [index, message] of context.entries()) {
    seq = Math.max(seq + 1, message.time.created)
    if (message.type === 'user') messages.push({ seq, role: 'user', text: message.text })
    else if (message.type === 'assistant') {
      if (index === last && !message.time.completed && !message.error) break
      messages.push({ seq, role: 'assistant', text: textOf(message.content) })
    } else if (message.type === 'compaction' && message.status === 'completed') messages.push({ seq, role: 'assistant', text: message.summary })
  }
  return messages
}

/** OpenCode says why a request failed; only two of the reasons can be the text's fault. */
function failed(error) {
  if (['content_filter', 'invalid_request'].includes(error?.reason)) return new Refused(error.message)
  if (['ProviderNotFoundError', 'ModelNotFoundError'].includes(error?._tag)) return Object.assign(new Error(error.message), { unsent: true })
  return error
}

const missing = (error) => [error?._tag, error?.name].includes('SessionNotFoundError')

const until = (signal, promise) => new Promise((resolve, reject) => {
  const abort = () => reject(signal.reason)
  if (signal.aborted) return abort()
  signal.addEventListener('abort', abort, { once: true })
  promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
})

export default {
  id,
  async setup(ctx) {
    const root = join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), id)
    mkdirSync(root, { recursive: true, mode: 0o700 })
    // OpenCode's background service shows a plugin's console output nowhere.
    const warn = (message) => {
      console.error(`${id}: ${message}`)
      try { appendFileSync(join(root, 'problems.log'), `${new Date().toISOString()} ${message}\n`, { mode: 0o600 }) } catch {}
    }
    let config
    try {
      config = configOf(ctx.options ?? {})
    } catch (error) {
      warn(error.message)
      throw error
    }
    const store = new Store({
      root,
      reviewDir: config.reviewDir, engram: config.engram, label: id, warn,
    })
    await store.init()
    const runner = new Runner({
      store,
      config,
      warn,
      health,
      host: {
        async load(sessionID) {
          const session = await ctx.session.get({ sessionID }).catch((error) => {
            if (!missing(error)) throw error
          })
          if (!session || session.parentID) return undefined
          const model = config.model || session.model
          return {
            cwd: session.location?.directory,
            title: session.title,
            source: 'opencode',
            route: model ? `${model.providerID}/${model.id}` : 'default',
            messages: messagesOf(await ctx.session.context({ sessionID })),
            ownFrom: session.fork ? session.time.created : 0,
            async ask(system, text, signal) {
              const reply = await until(signal, ctx.experimental.generate.text({
                prompt: `${system}\n\nThe messages:\n${text}`,
                ...model && { model: { providerID: model.providerID, id: model.id } },
              })).catch((error) => { throw failed(error) })
              return reply.text
            },
          }
        },
      },
    })

    const listening = new AbortController()
    const { signal } = listening
    void (async () => {
      while (!signal.aborted) {
        try {
          for await (const { type, data } of ctx.event.subscribe({ types: ['session.execution.started', ...ENDED, 'session.deleted'], signal })) {
            if (type === 'session.deleted') await store.forget(data.sessionID).catch((error) => warn(brief(error)))
            else if (type === 'session.execution.started') await runner.busy(data.sessionID)
            else await runner.quiet(data.sessionID)
          }
          if (!signal.aborted) warn('the event stream ended; listening again')
        } catch (error) {
          if (!signal.aborted) warn(`the event stream failed; listening again: ${brief(error)}`)
        }
        await until(signal, new Promise((resolve) => { setTimeout(resolve, RECONNECT_MS).unref() })).catch(() => {})
      }
    })()
    runner.start()

    return async () => {
      listening.abort()
      await runner.stop()
    }
  },
}
