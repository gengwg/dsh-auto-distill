// Everything on disk. Several processes can share one folder, so ownership is
// settled by operations the file system makes atomic: rename and exclusive create.
//   waiting/<id>.due      when to distill; written by whoever runs the session
//   waiting/<id>.<claim>.claimed  the same file, renamed by the one process that took it
//   progress/<id>.json    how far the session was read; written under <id>.lock
//   calls/<day>.<n>       one empty file per model call
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, appendFile, constants, link, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const STALE_MS = 15 * 60_000
const HEARTBEAT_MS = 60_000
const PRIVATE = { mode: 0o600 }
const CLAIMED = /\.[0-9a-f-]{36}\.claimed$/

export const expandHome = (path) => path.replace(/^~(?=\/|$)/, homedir())

export function day(ms = Date.now()) {
  const d = new Date(ms)
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-')
}

export const FRESH = { badReplies: 0, failedAt: 0, failingSince: 0, waits: 0 }

const unless = (code, fallback) => (error) => {
  if (error.code !== code) throw error
  return fallback
}

/** The repository's remote name, as Engram names projects itself; "personal" outside a repository. */
export async function projectOf(cwd) {
  const git = (...args) => run('git', ['-C', cwd, ...args], { timeout: 10_000 }).then((r) => r.stdout.trim(), () => '')
  const source = cwd && (await git('config', '--get', 'remote.origin.url') || await git('rev-parse', '--show-toplevel'))
  return (source || '').replace(/\/+$/, '').split(/[/:]/).at(-1).replace(/\.git$/, '').toLowerCase() || 'personal'
}

export class Store {
  constructor({ root, reviewDir, engram, label, warn }) {
    this.waiting = join(root, 'waiting')
    this.progress = join(root, 'progress')
    this.calls = join(root, 'calls')
    this.reviewDir = reviewDir ? expandHome(reviewDir) : join(root, 'reviews')
    this.engram = expandHome(engram)
    this.label = label
    this.warn = warn
    this.writes = Promise.resolve()
  }

  async init() {
    for (const dir of [this.waiting, this.progress, this.calls, this.reviewDir]) await mkdir(dir, { recursive: true, mode: 0o700 })
  }

  at(dir, id, suffix) { return join(dir, encodeURIComponent(id) + suffix) }

  // ---- waiting

  /** Distill this session at that time. In order, so a turn's end cannot be overtaken by its start. */
  wait(id, dueAt) {
    this.writes = this.writes.catch(() => {}).then(() => this.replace(this.at(this.waiting, id, '.due'), String(dueAt)))
    return this.writes
  }

  /** Sessions whose time has come, the longest waiting first. Also frees those a crashed process had claimed. */
  async due(now) {
    const found = []
    for (const name of await readdir(this.waiting)) {
      const path = join(this.waiting, name)
      if (name.endsWith('.claimed')) {
        const id = decodeURIComponent(name.replace(CLAIMED, ''))
        const seen = await stat(path).then((s) => s.mtimeMs, () => now)
        if (now - seen > STALE_MS && !await this.locked(id, now)) await this.putBack({ id, path }, 0) // for the next check
      } else if (name.endsWith('.due')) {
        const dueAt = Number(await readFile(path, 'utf8').catch(unless('ENOENT', 'Infinity'))) || 0 // unreadable counts as due
        if (dueAt <= now) found.push({ id: decodeURIComponent(name.slice(0, -4)), dueAt })
      }
    }
    return found.sort((a, b) => a.dueAt - b.dueAt).map(({ id }) => id)
  }

  /**
   * A claim for exactly one process, or undefined. Each has its own file, so a turn that
   * ends from here on writes a new .due, and nobody else's claim can remove it.
   */
  async claim(id, now) {
    const claim = { id, path: this.at(this.waiting, id, `.${randomUUID()}.claimed`) }
    if (!await rename(this.at(this.waiting, id, '.due'), claim.path).then(() => true, unless('ENOENT', false))) return undefined
    await utimes(claim.path, new Date(), new Date())
    // The session may have been used since it was listed.
    const dueAt = Number(await readFile(claim.path, 'utf8'))
    if (!(dueAt > now)) return claim
    await this.putBack(claim, dueAt)
    return undefined
  }

  settle(claim) { return rm(claim.path, { force: true }) }

  /** Put a claimed session back, unless it has been used since and already waits again. */
  async putBack(claim, dueAt) {
    await writeFile(this.at(this.waiting, claim.id, '.due'), String(dueAt), { ...PRIVATE, flag: 'wx' }).catch(unless('EEXIST'))
    await this.settle(claim)
  }

  async forget(id) {
    await this.writes.catch(() => {})
    const mine = encodeURIComponent(id)
    for (const name of await readdir(this.waiting)) {
      if (name === `${mine}.due` || name.replace(CLAIMED, '') === mine) await rm(join(this.waiting, name), { force: true })
    }
    await rm(this.at(this.progress, id, '.json'), { force: true })
  }

  // ---- progress

  /** doneSeq is the first message not read yet; the rest is about failures to read the part that starts there. */
  async get(id) {
    const empty = { ...FRESH, doneSeq: 0 }
    const text = await readFile(this.at(this.progress, id, '.json'), 'utf8').catch(unless('ENOENT', '{}'))
    try {
      return { ...empty, ...JSON.parse(text) }
    } catch {
      this.warn(`the progress file of session ${id} is damaged; reading the session from its start`)
      return empty
    }
  }

  async set(id, patch) { await this.replace(this.at(this.progress, id, '.json'), JSON.stringify({ ...await this.get(id), ...patch })) }

  async replace(path, text) {
    const temporary = `${path}.${randomUUID()}.tmp`
    await writeFile(temporary, text, PRIVATE)
    await rename(temporary, path)
  }

  // ---- one reader per session

  locked(id, now = Date.now()) {
    return stat(this.at(this.progress, id, '.lock')).then((s) => now - s.mtimeMs < STALE_MS, () => false)
  }

  async lock(id) {
    const path = this.at(this.progress, id, '.lock')
    const token = randomUUID()
    const take = () => writeFile(path, token, { ...PRIVATE, flag: 'wx' }).then(() => true, unless('EEXIST', false))
    if (!await take()) {
      if (await this.locked(id)) return undefined
      // Left by a process that died. Only one rename of it can succeed.
      const dead = `${path}.${token}.dead`
      if (!await rename(path, dead).then(() => true, unless('ENOENT', false))) return undefined
      // Too slow: another process has already replaced it, and this is its live lock.
      const live = Date.now() - (await stat(dead)).mtimeMs < STALE_MS
      if (live) await link(dead, path).catch(unless('EEXIST'))
      await rm(dead, { force: true })
      if (live) return undefined
      if (!await take()) return undefined
    }
    const beat = setInterval(() => utimes(path, new Date(), new Date()).catch(() => {}), HEARTBEAT_MS).unref()
    return async () => {
      clearInterval(beat)
      if (await readFile(path, 'utf8').catch(() => '') === token) await rm(path, { force: true })
    }
  }

  /**
   * Taken before the call, so a failed or useless reply still uses up the day's allowance.
   * Returns undefined at the limit, else a function that gives it back if nothing was sent.
   */
  async takeCall(limit) {
    const today = day()
    const names = await readdir(this.calls)
    for (const name of names) if (name < today) await rm(join(this.calls, name), { force: true })
    const taken = new Set(names)
    for (let n = 0; n < limit; n++) {
      if (taken.has(`${today}.${n}`)) continue
      const path = join(this.calls, `${today}.${n}`)
      if (await writeFile(path, '', { ...PRIVATE, flag: 'wx' }).then(() => true, unless('EEXIST', false))) return () => rm(path, { force: true })
    }
    return undefined
  }

  // ---- results

  get reviewFile() { return join(this.reviewDir, `${day()}-${this.label}.md`) }

  /** Checked before paying for a call whose result could not be written down. */
  async checkReviewDir() {
    await mkdir(this.reviewDir, { recursive: true, mode: 0o700 })
    await access(this.reviewDir, constants.W_OK)
  }

  async review(text) {
    const header = await stat(this.reviewFile).then(() => '', () => `# ${this.label}, ${day()}\n`)
    await appendFile(this.reviewFile, `${header}\n${text}\n`, PRIVATE)
  }

  /** The same title in the same project updates the earlier note instead of adding a second one. */
  async save({ type, title, content }, { project, source, signal }) {
    const topic = `distill/${title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 80)}`
    const { stdout } = await run(this.engram, [
      'save', title, `${content}\n\nAuto-distilled, unreviewed. Source: ${source}.`,
      '--type', type, '--project', project, '--org', this.label, '--topic', topic,
    ], { timeout: 30_000, signal, env: { ...process.env, ENGRAM_NO_UPDATE_CHECK: '1' } })
    return /Memory saved: #(\d+)/.exec(stdout)?.[1]
  }
}
