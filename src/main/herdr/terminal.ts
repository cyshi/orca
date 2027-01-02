import { createHash, randomUUID } from 'node:crypto'
import { type Core, CoreError, fields, type Fields, checkNativeError } from './core'
import { NativeResume } from './resume'
import type { NativeAgent } from './route'
import { extractReply } from './screen'

export type Boot = {
  purpose?: string
  adopting?: boolean
  stateDirectory?: string
  agent: NativeAgent
  sessionId: string
  cwd: string
  env: Record<string, string>
  model?: string
  readOnly?: boolean
  resume?: string
  config?: () => Promise<{ args: string[]; dispose: () => Promise<void> }>
  parent?: string
  signal?: AbortSignal
}
export type Approval = {
  detail: string
  allowOnce: boolean
  decide: (allow: boolean, commit: () => Promise<void>) => Promise<void>
}
type Ask = (prompt: Approval) => void | (() => void)

function word(info: Fields) {
  return info.status ? fields(info.status).state : null
}

export class NativeTerminal {
  private constructor(
    readonly core: Core,
    readonly agent: NativeAgent,
    readonly id: string,
    readonly pid: number,
    private readonly owner: {
      name: string
      created: number
      binding: string
      cwd: string
      restricted: boolean
    },
    readonly reattached: boolean,
    private readonly resources: { resume?: NativeResume; disposeConfig?: () => Promise<void> }
  ) {}

  static async launch(core: Core, boot: Boot) {
    const scope = boot.stateDirectory
      ? [
          boot.stateDirectory,
          Boolean(boot.readOnly),
          boot.env.CODEX_HOME,
          boot.env.CLAUDE_CONFIG_DIR,
          boot.env.GEMINI_HOME
        ]
      : []
    const resumeBinding = createHash('sha256')
      .update(JSON.stringify([boot.sessionId, boot.agent, boot.cwd, ...scope]))
      .digest('hex')
    // Preserve cold agy aliases written by earlier releases. Never attach their live processes.
    const binding = createHash('sha256')
      .update(JSON.stringify(['gateway-v1', resumeBinding, boot.purpose, boot.model]))
      .digest('hex')
    const name = `orca-${binding.slice(0, 24)}`
    boot.signal?.throwIfAborted()
    let old = await core.get(name).catch((error) => {
      if (error instanceof CoreError && error.kind === 'not_found') {
        return null
      }
      throw error
    })
    if (old && (fields(old.labels).orca !== binding || old.cwd !== boot.cwd)) {
      throw new Error('Herdr session is not the current workspace owner')
    }
    if (old && old.state !== 'live') {
      if (typeof old.address !== 'string' || typeof old.finished_ms !== 'number') {
        throw new Error('Unconfirmed Herdr process exit')
      }
      await core.request('terminal.rm', { terminal: old.address })
      old = null
    }
    boot.signal?.throwIfAborted()
    const resume = old
      ? undefined
      : await NativeResume.prepare(
          boot.agent,
          boot.stateDirectory,
          resumeBinding,
          boot.resume,
          boot.model,
          boot.readOnly
        )
    const config = old
      ? undefined
      : await boot.config?.().catch(async (error) => {
          await resume?.discard()
          throw error
        })
    const info =
      old ??
      (await core
        .request('terminal.run', {
          name,
          labels: { orca: binding },
          cwd: boot.cwd,
          env: boot.env,
          argv: resume
            ? [resume.argv[0], ...(config?.args ?? []), ...resume.argv.slice(1)]
            : undefined,
          no_notify: true,
          ...(boot.parent ? { parent: boot.parent } : { no_parent: true }),
          size: { cols: 240, rows: 180 }
        })
        .catch(async (error) => {
          await config?.dispose()
          await resume?.discard()
          throw error
        }))
    if (
      typeof info.address !== 'string' ||
      typeof info.pid !== 'number' ||
      typeof info.created_ms !== 'number' ||
      info.name !== name
    ) {
      await config?.dispose()
      await resume?.discard()
      throw new Error('Unidentified Herdr process')
    }
    const terminal = new NativeTerminal(
      core,
      boot.agent,
      info.address,
      info.pid,
      {
        name,
        created: info.created_ms,
        binding,
        cwd: boot.cwd,
        restricted: Boolean(boot.readOnly)
      },
      Boolean(old),
      { resume, disposeConfig: config?.dispose }
    )
    try {
      if (!old) {
        await terminal.call('wait', { timeout: 45 }, boot.signal)
      }
      const current = await terminal.inspect()
      checkNativeError(current)
      if (!['done', 'idle', 'blocked'].includes(String(word(current)))) {
        throw new Error(
          `Native CLI not ready. Inspect HC_SESSION=${core.session} hc attach ${terminal.id}`
        )
      }
      return terminal
    } catch (error) {
      if (!old) {
        await terminal.close()
      }
      throw error
    }
  }

  capturedConversation() {
    return this.resources.resume?.captured
  }

  async conversation(existing?: string) {
    if (this.agent !== 'codex') {
      if (
        this.agent === 'antigravity' &&
        existing &&
        /warning: conversation .* not found/i.test(await this.core.read(this.id))
      ) {
        throw new Error('agy could not restore this conversation')
      }
      return this.resources.resume?.handle ?? existing
    }
    if (this.reattached) {
      return existing
    }
    const current = await this.inspect()
    if (word(current) !== 'idle') {
      throw new Error('Codex needs setup before it can prove its session')
    }
    await this.call('keys', { keys: ['/', 's', 't', 'a', 't', 'u', 's', 'enter'] })
    const status = await this.core.read(this.id)
    if (!status.includes('Session status')) {
      throw new Error('Could not verify Codex session status')
    }
    try {
      await this.call('keys', { keys: ['right', 'right'] })
      const details = await this.core.read(this.id)
      const handle = /^\s*Session:\s+([0-9a-f-]{36})\s*$/im.exec(details)?.[1]
      if (!handle || (existing && handle !== existing)) {
        throw new Error('Codex session mismatch')
      }
      return handle
    } finally {
      await this.call('keys', { keys: ['esc'] })
    }
  }

  private call(action: string, params: Fields = {}, signal?: AbortSignal) {
    return this.core.request(`terminal.${action}`, { terminal: this.id, ...params }, signal)
  }

  async inspect() {
    const info = await this.core.get(this.id)
    if (
      info.name !== this.owner.name ||
      info.pid !== this.pid ||
      fields(info.labels).orca !== this.owner.binding ||
      info.cwd !== this.owner.cwd ||
      info.created_ms !== this.owner.created ||
      info.state !== 'live'
    ) {
      throw new Error('Herdr process replaced or exited')
    }
    const app = info.status && fields(info.status).app
    if (app && app !== this.agent && !(this.agent === 'claude' && app === 'claude-code')) {
      throw new Error('Herdr agent changed')
    }
    return info
  }

  private async permissionScreen() {
    const screen = await this.core.read(this.id)
    // agy asynchronously adds a right-aligned notification count to its footer.
    return this.agent === 'antigravity'
      ? screen
          .replace(
            /(^|\n)esc to cancel +([^\n]+?) \u00b7 \u2691 \d+ needs you \u00b7 alt\+\[ agents[ \t]*\n?$/,
            '$1esc to cancel $2'
          )
          .replace(/(^|\n)esc to cancel +([^\n]+?)\s*$/, '$1esc to cancel $2')
      : screen
  }

  private async confirm(info: Fields, ask: Ask, signal: AbortSignal) {
    if (word(info) !== 'blocked') {
      return
    }
    const screen = await this.permissionScreen()
    signal.throwIfAborted()
    const status = fields(info.status)
    const tail = screen.trimEnd().split('\n').slice(-12).join('\n')
    const request = screen.slice(
      Math.max(
        0,
        screen.lastIndexOf('Requesting permission for:'),
        screen.lastIndexOf('\nEdit file'),
        screen.lastIndexOf('\nPending edit')
      )
    )
    const detail = [status.msg, request.trimEnd().split('\n').slice(-36).join('\n')]
      .filter(Boolean)
      .join('\n')
    const allowOnce =
      status.kind === 'permission' &&
      !/\d+ lines? hidden|\d+ more lines?|\btruncated\b/i.test(request) &&
      request.trimEnd().split('\n').length <= 36 &&
      tail.split('\n').filter((line) => /^\s*[>\u276f\u203a]/.test(line)).length === 1 &&
      !/trust (?:this|the) (?:folder|directory)|sign in/i.test(tail) &&
      /^\s*[>\u276f\u203a]\s*(?:1[.)]\s*)?(?:Yes, accept this change|Yes, run command|Yes, proceed(?: \(y\))?|Yes|Allow once|Allow this time)\s*$/im.test(
        tail
      )
    const watcher = new AbortController()
    const waitForChange = () =>
      this.core.request(
        'events.subscribe',
        { terminal: this.id },
        AbortSignal.any([signal, watcher.signal]),
        2_147_483_647,
        (event) => {
          if (Array.isArray(event.terminals)) {
            return event.terminals.some((row) => {
              const t = fields(row)
              return (
                t.address === this.id && (word(t) !== 'blocked' || t.status_ms !== info.status_ms)
              )
            })
          }
          if (event.type === 'finished') {
            return true
          }
          if (event.type !== 'status') {
            return false
          }
          const data = fields(event.data)
          return (
            word(data) !== 'blocked' ||
            (data.status_ms !== undefined && data.status_ms !== info.status_ms)
          )
        }
      )
    let claimed = false
    let committed = false
    const decision = Promise.withResolvers<void>()
    const cancel = () => decision.reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      // The person can also answer in the native terminal. Retire the card without inventing a choice.
      const retire = ask({
        detail,
        allowOnce,
        decide: async (allow, commit) => {
          if (claimed || (allow && !allowOnce)) {
            throw new Error('Invalid approval')
          }
          claimed = true
          try {
            const check = async () => {
              const current = await this.inspect()
              if (
                word(current) !== 'blocked' ||
                current.status_ms !== info.status_ms ||
                current.turn !== info.turn ||
                (await this.permissionScreen()) !== screen
              ) {
                throw new Error('Stale native permission prompt')
              }
              signal.throwIfAborted()
            }
            await check()
            await commit()
            committed = true
            await check()
            if (allow) {
              await this.call('keys', { keys: ['enter'] }, signal)
              decision.resolve()
            } else {
              if (!(await this.interrupt().catch(() => false))) {
                await this.close()
              }
              decision.reject(new Error('Native request declined'))
            }
          } catch (error) {
            decision.reject(error)
            throw error
          }
        }
      })
      const moved = waitForChange()
      void moved
        .then(() => {
          if (!claimed) {
            claimed = true
            decision.resolve()
          }
        })
        .catch(decision.reject)
      try {
        await decision.promise
      } finally {
        if (!committed) {
          retire?.()
        }
      }
      const deadline = setTimeout(() => watcher.abort(), 15000)
      try {
        await moved
      } finally {
        clearTimeout(deadline)
      }
    } finally {
      claimed = true
      signal.removeEventListener('abort', cancel)
      watcher.abort()
    }
  }

  async turn(text: string, ask: Ask, signal: AbortSignal, onSent: () => void) {
    const marker = `ORCA_${randomUUID().replaceAll('-', '')}`
    const endMarker = `END_${marker}`
    const prompt = `Respond to this Orca turn:\n${text}\n\nFrame your final answer as follows. Begin a fresh line with the literal token "${marker}" (without quotes), a space, then your answer. Finish with a space and the exact token "${endMarker}" (without quotes). Keep the final answer under 3500 characters.`
    const before = await this.inspect()
    checkNativeError(before)
    if (word(before) === 'blocked') {
      throw new Error(
        `Native CLI requires setup or a pending decision. Inspect HC_SESSION=${this.core.session} hc attach ${this.id}`
      )
    }
    if (!['idle', 'done'].includes(String(word(before)))) {
      throw new Error('Herdr terminal not ready for input')
    }
    const send = () => this.call('send', { text: prompt }, signal)
    const sent = await send().catch(async (error) => {
      if (!(
        error instanceof CoreError &&
        error.kind === 'unavailable' &&
        error.hint.includes('nothing was typed')
      )) {
        throw error
      }
      if (
        (await this.core.read(this.id)).includes(marker) ||
        (await this.inspect()).turn !== before.turn
      ) {
        throw error
      }
      return send()
    })
    if (sent.started !== true || sent.turn !== before.turn) {
      throw new Error('Unconfirmed native input. Do not automatically retry.')
    }
    onSent()
    await this.resources.resume?.capture()
    return this.complete(marker, Number(before.turn), ask, signal)
  }

  async complete(marker: string, prior: number, ask: Ask, signal: AbortSignal) {
    if (!/^ORCA_[a-f0-9]{32}$/.test(marker)) {
      throw new Error('Invalid native turn marker')
    }
    const wait = () =>
      this.core.request('terminal.wait', { terminal: this.id, timeout: 1800 }, signal, 1810000)
    let result = await wait()
    while (result.status === 'blocked') {
      if (this.owner.restricted) {
        await this.close()
        throw new Error('Restricted Herdr task cannot request permissions')
      }
      await this.confirm(await this.inspect(), ask, signal)
      result = await wait()
    }
    await this.resources.resume?.capture()
    const end = await this.inspect()
    checkNativeError(end)
    if (
      result.reason !== 'status' ||
      word(end) !== 'done' ||
      result.turn !== end.turn ||
      Number(end.turn) <= prior
    ) {
      throw new Error(
        `Native CLI stopped without a final response (${String(result.status ?? result.reason)})`
      )
    }
    const screen = await this.core.read(this.id)
    signal.throwIfAborted()
    return extractReply(screen, marker)
  }

  async untilExit(signal: AbortSignal) {
    return this.core.request(
      'events.subscribe',
      { terminal: this.id },
      signal,
      2_147_483_647,
      (event) => {
        if (Array.isArray(event.terminals)) {
          return event.terminals.some(
            (row) => fields(row).address === this.id && fields(row).state === 'finished'
          )
        }
        return event.type === 'finished'
      }
    )
  }

  async interrupt() {
    const before = await this.inspect()
    if (word(before) === 'done' || word(before) === 'idle') {
      return true
    }
    await this.call('interrupt', { timeout: 10 })
    const after = await this.inspect()
    return word(after) === 'idle' || word(after) === 'done'
  }

  async close() {
    const info = await this.core.get(this.id).catch((error) => {
      if (error instanceof CoreError && error.kind === 'not_found') {
        return null
      }
      throw error
    })
    if (!info) {
      await this.resources.disposeConfig?.()
      await this.resources.resume?.discard()
      return true
    }
    if (
      fields(info.labels).orca !== this.owner.binding ||
      info.name !== this.owner.name ||
      info.created_ms !== this.owner.created
    ) {
      throw new Error('Herdr terminal no longer owned')
    }
    if (info.state === 'live') {
      if (info.pid !== this.pid) {
        throw new Error('Herdr process replaced')
      }
      await this.call('kill')
    }
    await this.resources.disposeConfig?.()
    await this.call('rm').catch((error) => {
      if (!(error instanceof CoreError && error.kind === 'not_found')) {
        throw error
      }
    })
    await this.resources.resume?.discard()
    return true
  }
}
