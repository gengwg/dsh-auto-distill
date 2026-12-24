// The dsh side: which sessions are busy or quiet, how to read them, how to call a model.
import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { BadReply, Refused, textOf } from './distill.js'
import { brief, DEFAULTS, Runner } from './runner.js'
import { Store } from './store.js'

export const name = 'dsh-auto-distill'
export const inject = ['llm', 'sessions', 'sessionPersistence']

export const Config = z.object({
  autoSave: z.boolean().default(DEFAULTS.autoSave).description('Save memories to Engram at once. Off: they only go to the review file.'),
  engram: z.string().default(DEFAULTS.engram).description('Engram executable: a name on PATH or a path; ~ expands.'),
  reviewDir: z.string().default(DEFAULTS.reviewDir).description('Folder for the daily review file. Empty: auto-distill/reviews in the dsh home.'),
  idleMinutes: z.natural().min(1).default(DEFAULTS.idleMinutes).description('How long a session must be quiet before it is distilled.'),
  minUserMessages: z.natural().min(1).default(DEFAULTS.minUserMessages).description('Sessions with fewer user messages are left alone.'),
  maxCallsPerDay: z.natural().default(DEFAULTS.maxCallsPerDay).description('Model calls allowed per day, across all sessions. 0 stops automatic runs and /distill.'),
  provider: z.string().default('').description('Model provider. Empty with model empty: the model the session itself uses.'),
  model: z.string().default('').description('Model id. Set provider and model together.'),
})

const MAX_OUTPUT_TOKENS = 12_000 // some models spend most of this on reasoning

// ctx.logger lines do not reach the output of `dsh web`, and a distiller that
// fails without a trace looks the same as one with nothing to say.
const warn = (message) => console.error(`${name}: ${message}`)

/** The provider's view of a failure decides whether the text may be to blame. */
const REFUSALS = ['CONTENT_REFUSED', 'CONTEXT_WINDOW_EXCEEDED', 'INVALID_REQUEST'] // these can come without a status
export const failed = ({ message, code, status }) => new ([400, 413, 422].includes(status) || REFUSALS.includes(code) ? Refused : Error)(message)

/** What the user typed and what the assistant answered. Injected context, reasoning and tool output are left out. */
function messagesOf(events) {
  return events.flatMap(({ seq, type, data }) => {
    if (type === 'user/message' && data?.source?.kind === 'user') return [{ seq, role: 'user', text: textOf(data.content) }]
    if (type === 'assistant/message') return [{ seq, role: 'assistant', text: textOf(data?.message?.content) }]
    return []
  })
}

export async function apply(ctx, config) {
  if (!config.provider !== !config.model) throw new Error('dsh-auto-distill: set provider and model together')

  /** A live session from memory, a closed one from storage. */
  async function read(id) {
    const live = ctx.sessions.get(id)
    if (live) return { header: live.header, inherited: live.inheritedEventCount, events: await live.readEvents() }
    if (!await ctx.sessionPersistence.stat(id)) return undefined
    const handle = await ctx.sessionPersistence.open(id, 'read')
    try {
      return { header: handle.header, inherited: handle.inheritedEventCount, events: (await handle.read()).events }
    } finally {
      await handle.close()
    }
  }

  async function ask(route, system, text, signal) {
    const call = await ctx.llm.prepareCall({ ...route, maxTokens: MAX_OUTPUT_TOKENS }, signal, (controls, model) => {
      const effort = model.reasoning?.efforts[0]?.id // the least the model offers
      return effort === undefined ? controls : { ...controls, reasoningEffort: effort }
    }).catch((error) => { throw Object.assign(new Error(error.message), { unsent: true }) })
    const reply = new BlockAssembler()
    // No sessionId: with one, dsh attaches the session's raw log to requests that go to DeepSeek.
    const stream = call.stream({
      ...call.config,
      system,
      messages: [createUserMessage({ content: [{ type: 'text', text }], source: { kind: name } })],
      purpose: name,
      signal,
    })
    try {
      for await (const part of stream) reply.push(part)
    } catch (error) {
      throw error?.failure ? failed(error.failure) : error
    }
    signal.throwIfAborted()
    const { finish } = reply
    if (finish.kind === 'error' || finish.kind === 'aborted') throw failed(finish.failure)
    if (finish.kind !== 'stop') throw new BadReply(`the reply ended with ${finish.kind}`)
    return textOf(reply.blocks())
  }

  const store = new Store({
    root: join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'auto-distill'),
    reviewDir: config.reviewDir, engram: config.engram, label: name, warn,
  })
  const runner = new Runner({
    store,
    config,
    warn,
    host: {
      async load(id) {
        const session = await read(id)
        if (!session || session.header.origin === 'subagent') return undefined
        const used = session.events.findLast((event) => event.type === 'request/header')?.data.header.config
        const route = config.model ? { provider: config.provider, model: config.model }
          : used && { provider: used.provider, model: used.model }
        return {
          cwd: session.header.cwd,
          title: session.events.findLast((event) => event.type === 'session/title')?.data.title,
          source: 'dsh',
          route: route && `${route.provider}/${route.model}`,
          messages: messagesOf(session.events),
          ownFrom: session.inherited,
          ask(system, text, signal) {
            if (!route) throw Object.assign(new Error('the session has no model yet; set provider and model'), { unsent: true })
            return ask(route, system, text, signal)
          },
        }
      },
    },
  })
  await store.init()

  ctx.on('session/event', (session, event) => {
    if (session.header.origin === 'subagent') return
    if (event.type === 'turn/start') void runner.busy(session.id)
    else if (event.type === 'turn/end') void runner.quiet(session.id)
  })

  ctx.inject(['commands'], (scope) => {
    scope.effect(() => scope.commands.register({
      name: 'distill',
      description: 'Distill this session into memories and lessons now',
      handler: async ({ agent, signal }) => {
        try {
          const r = await runner.enqueue(() => runner.distill(agent.session.id, { minUserMessages: 1, signal }))
          if (r.status === 'busy') return { kind: 'error', text: 'This session is already being distilled.' }
          const found = `${r.memories} memories (${r.saved} saved to Engram) and ${r.lessons} lessons`
          if (r.status === 'limit') return { kind: 'error', text: `Daily limit of ${config.maxCallsPerDay} calls reached after ${found}.` }
          if (r.skipped) return { kind: 'error', text: `Found ${found}, but skipped ${r.skipped} messages the model could not handle.` }
          return { kind: 'success', text: r.memories + r.lessons ? `Found ${found}. Review: ${store.reviewFile}` : 'Nothing new worth keeping.' }
        } catch (error) {
          return { kind: 'error', text: `Distilling failed: ${brief(error)}` }
        }
      },
    }))
  })

  ctx.effect(() => {
    runner.start()
    return () => runner.stop()
  })
}
