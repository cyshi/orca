import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Core } from './core'
import { usesHerdr } from './route'
import { NativeTerminal, type Boot, type Approval } from './terminal'
import { restrictedConfig } from './restricted-config'

function digest(parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

// The host owns this object. Neither UI nor RPC callers can select a Core or address.
export class HerdrSession {
  private active = false
  private closed = false
  private constructor(
    private readonly native: NativeTerminal,
    private readonly directory: string,
    private readonly sessionId: string,
    private readonly purpose: string,
    private readonly scope: string,
    private readonly expected?: string
  ) {}

  get id() {
    return this.native.id
  }
  get agent() {
    return this.native.agent
  }
  get pid() {
    return this.native.pid
  }
  get reattached() {
    return this.native.reattached
  }

  static async open(boot: Boot, purpose: string) {
    if (!usesHerdr(boot.agent) || !boot.stateDirectory || !boot.sessionId) {
      throw new Error('Herdr requires an identified local session')
    }
    const directory = join(boot.stateDirectory, 'herdr-executions')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const core = new Core(process.env.ORCA_HERDR_SESSION ?? 'orca-native')
    const scope = digest([
      core.session,
      boot.sessionId,
      boot.agent,
      boot.cwd,
      purpose,
      boot.model ?? '',
      boot.env.CODEX_HOME ?? '',
      boot.env.CLAUDE_CONFIG_DIR ?? '',
      boot.env.GEMINI_HOME ?? ''
    ])
    let native: NativeTerminal
    try {
      if (!purpose || (purpose !== 'chat') !== Boolean(boot.readOnly)) {
        throw new Error('Invalid Herdr execution policy')
      }
      if (boot.resume) {
        const proof = await readFile(
          join(directory, `binding-${digest([boot.sessionId])}`),
          'utf8'
        ).catch((error: unknown) => {
          // Earlier agy aliases are verified by NativeResume against their private workspace record.
          if (
            boot.agent === 'antigravity' &&
            boot.resume?.startsWith('herdr-') &&
            error instanceof Error &&
            'code' in error &&
            error.code === 'ENOENT'
          ) {
            return null
          }
          throw error
        })
        if (proof !== null && proof !== digest([scope, boot.resume])) {
          throw new Error('Mismatched Herdr resume binding')
        }
      }
      native = await NativeTerminal.launch(core, {
        ...boot,
        purpose,
        config: boot.readOnly ? restrictedConfig({ ...boot, purpose }) : boot.config
      })
    } catch (error) {
      const event = {
        at: Date.now(),
        event: 'open-failed',
        session: boot.sessionId,
        purpose,
        agent: boot.agent,
        core: core.session
      }
      await appendFile(join(directory, 'events.jsonl'), `${JSON.stringify(event)}\n`, {
        mode: 0o600
      })
      throw error
    }
    const session = new HerdrSession(native, directory, boot.sessionId, purpose, scope, boot.resume)
    try {
      await session.record(native.reattached ? 'attached' : 'started')
      return session
    } catch (error) {
      if (!native.reattached) {
        await native.close()
      }
      throw error
    }
  }

  private record(event: string, operation?: string) {
    const entry = {
      at: Date.now(),
      event,
      operation,
      session: this.sessionId,
      purpose: this.purpose,
      agent: this.agent,
      core: this.native.core.session,
      terminal: this.id,
      pid: this.pid
    }
    return appendFile(join(this.directory, 'events.jsonl'), `${JSON.stringify(entry)}\n`, {
      mode: 0o600
    })
  }

  inspect() {
    return this.native.inspect()
  }
  untilExit(signal: AbortSignal) {
    return this.native.untilExit(signal)
  }
  capturedConversation() {
    return this.native.capturedConversation()
  }
  async conversation(existing?: string) {
    if (existing !== this.expected) {
      throw new Error('Unexpected resume handle')
    }
    const handle = await this.native.conversation(existing)
    if (handle) {
      const path = join(this.directory, `binding-${digest([this.sessionId])}`)
      const proof = digest([this.scope, handle])
      await writeFile(path, proof, { flag: 'wx', mode: 0o600 }).catch(async (error: unknown) => {
        if (
          !(error instanceof Error && 'code' in error && error.code === 'EEXIST') ||
          (await readFile(path, 'utf8')) !== proof
        ) {
          throw error
        }
      })
    }
    return handle
  }

  async turn(
    operationId: string,
    text: string,
    ask: (prompt: Approval) => void | (() => void),
    signal: AbortSignal,
    sent: () => void
  ) {
    if (this.active || this.closed || !operationId) {
      throw new Error('Invalid Herdr turn')
    }
    this.active = true
    const key = digest([this.sessionId, operationId])
    try {
      signal.throwIfAborted()
      await this.inspect()
      // Claim before typing. Never resend an ambiguous delivery, including after a host restart.
      await writeFile(join(this.directory, key), String(Date.now()), { flag: 'wx', mode: 0o600 })
      await this.record('sending', key)
      const result = await this.native.turn(text, ask, signal, sent)
      await this.record('answered', key)
      return result
    } catch (error) {
      const duplicate = error instanceof Error && 'code' in error && error.code === 'EEXIST'
      await this.record(duplicate ? 'duplicate' : signal.aborted ? 'aborted' : 'unconfirmed', key)
      throw error
    } finally {
      this.active = false
    }
  }

  async interrupt() {
    const stopped = await this.native.interrupt().catch(async (error: unknown) => {
      await this.record('stop-unconfirmed')
      throw error
    })
    await this.record(stopped ? 'interrupted' : 'stop-unconfirmed')
    return stopped
  }

  async close() {
    if (this.closed) {
      return true
    }
    const closed = await this.native.close().catch(async (error: unknown) => {
      await this.record('stop-unconfirmed')
      throw error
    })
    this.closed = closed
    await this.record(closed ? 'closed' : 'stop-unconfirmed')
    return closed
  }
}
