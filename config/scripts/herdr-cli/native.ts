import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

const started = z.object({
  address: z.string().regex(/^t[a-z0-9]+$/),
  name: z.string(),
  agent: z.string()
})
const state = z.object({
  name: z.string(),
  state: z.literal('live'),
  created_ms: z.number(),
  turn: z.number(),
  status: z.object({ state: z.string(), app: z.string() }),
  parent: z.string().nullable()
})
const boundary = z.object({
  terminal: z.string(),
  reason: z.string(),
  status: z.string().nullable(),
  turn: z.number()
})
const delivery = z.object({ started: z.literal(true), wait: boundary })

export type Terminal = { id: string; name: string; agent: 'codex' | 'agy'; parent: string | null }
type Trace = (event: string, data: Record<string, unknown>) => void

export class NativeChat {
  private readonly owned: Terminal[] = []
  private readonly suffix = randomUUID().slice(0, 10)
  constructor(
    private readonly cwd: string,
    readonly trace: Trace
  ) {}

  private hc(...args: string[]): string {
    const call = () =>
      execFileSync('hc', args, {
        cwd: this.cwd,
        encoding: 'utf8',
        timeout: 130_000,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    try {
      return call()
    } catch (error) {
      const stderr = error instanceof Error && 'stderr' in error ? error.stderr : ''
      const stdout = error instanceof Error && 'stdout' in error ? error.stdout : ''
      const reason = String(stderr || stdout || '')
      if (
        args[0] === 'send' &&
        reason.includes('output has not settled') &&
        reason.includes('nothing was typed')
      ) {
        const id = args.at(-2)
        const prompt = args.at(-1)
        if (!id || !prompt) {
          throw new Error('Missing terminal or prompt')
        }
        const screen = this.hc('read', '--lines', '0', id)
        if (screen.includes(prompt)) {
          throw new Error('Unexpected draft during startup')
        }
        this.trace('startup', { id, typed: false })
        return call()
      }
      console.error(reason.slice(0, 300))
      throw new Error(`hc ${args[0]} failed or timed out. Check hc ls in the selected session.`)
    }
  }

  open(parent?: Terminal): Terminal {
    const agent = parent ? 'agy' : 'codex'
    const name = `orca-${agent}-${this.suffix}`
    const cli = parent
      ? ['agy', '--no-server']
      : [
          'codex',
          '--no-daemon',
          '--sandbox',
          'read-only',
          '--no-alt-screen',
          '-c',
          'model_reasoning_effort="low"'
        ]
    const launch = started.parse(
      JSON.parse(
        this.hc(
          'run',
          '--bg',
          '--json',
          '--no-notify',
          '--name',
          name,
          '--cwd',
          this.cwd,
          ...(parent ? ['--parent', parent.id] : ['--no-parent']),
          ...cli
        )
      )
    )
    const terminal: Terminal = { id: launch.address, name, agent, parent: parent?.id ?? null }
    this.owned.push(terminal)
    this.trace('launch', { ...terminal })
    if (launch.name !== name || launch.agent !== agent) {
      throw new Error('Unexpected hc launch')
    }
    const ready = boundary.parse(
      JSON.parse(this.hc('wait', '--timeout', '60', '--json', terminal.id))
    )
    if (ready.terminal !== terminal.id || ready.reason !== 'status' || ready.status !== 'idle') {
      throw new Error(
        `${agent} is not ready (${ready.status ?? ready.reason}). Check CLI login and folder trust.`
      )
    }
    return terminal
  }

  private current(t: Terminal) {
    const current = state.parse(JSON.parse(this.hc('get', '--json', t.id)))
    if (
      current.name !== t.name ||
      current.parent !== t.parent ||
      current.status.app !== (t.agent === 'agy' ? 'antigravity' : 'codex')
    ) {
      throw new Error('Terminal identity changed')
    }
    return current
  }

  ask(t: Terminal, request: string): string {
    const before = this.current(t)
    if (!['idle', 'done'].includes(before.status.state)) {
      throw new Error('Terminal busy or blocked')
    }
    const marker = `ORCA_${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const prompt = [
      'Isolated text-only task. Never use tools, files, commands or subagents.',
      request,
      'Reply on ONE line, no markdown. Start with the exact token (omit quotes)',
      JSON.stringify(marker),
      'then one space, your answer (max 150 English or 65 Chinese characters), then a space and the final literal token END_ORCA.'
    ].join(' ')
    const { wait } = delivery.parse(
      JSON.parse(this.hc('send', '--json', '--wait', '--timeout', '90', t.id, prompt))
    )
    const after = this.current(t)
    if (
      wait.terminal !== t.id ||
      wait.reason !== 'status' ||
      wait.status !== 'done' ||
      after.status.state !== 'done' ||
      before.created_ms !== after.created_ms ||
      wait.turn !== before.turn + 1 ||
      after.turn !== wait.turn
    ) {
      throw new Error(
        `${t.agent} did not complete exactly one turn (${wait.status ?? wait.reason})`
      )
    }
    const screen = this.hc('read', '--lines', '0', t.id)
    const start = new RegExp(`^\\s*(?:[•✦●◆▸]\\s*)?${marker}(?: |$)`, 'u')
    const lines = screen.split(/\r?\n/)
    const matches = lines.flatMap((text, index) => (start.test(text) ? [index] : []))
    const index = matches[0]
    if (matches.length !== 1 || index === undefined) {
      throw new Error(`Missing or ambiguous ${t.agent} reply marker`)
    }
    const response = lines
      .slice(index, index + (t.agent === 'codex' ? 3 : 1))
      .map((text) => text.trim())
      .join(' ')
    const answer = response
      .replace(start, '')
      .match(/^(.{1,320}?) END_ORCA(?: |$)/u)?.[1]
      ?.trim()
    if (!answer || answer.includes('END_ORCA')) {
      throw new Error(`Incomplete ${t.agent} reply`)
    }
    this.trace('turn', { agent: t.agent, id: t.id, turn: after.turn, request, answer })
    return answer
  }

  dispose() {
    for (const t of this.owned.toReversed()) {
      try {
        const info = JSON.parse(this.hc('get', '--json', t.id))
        if (info.name !== t.name) {
          throw new Error('Terminal identity changed')
        }
        if (info.state === 'live') {
          this.hc('kill', t.id)
        }
        this.hc('rm', t.id)
      } catch {
        console.error(`Check cleanup of ${t.name}`)
        process.exitCode = 1
      }
    }
  }
}
