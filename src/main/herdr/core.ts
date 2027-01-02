import { spawnProcess } from '@orca/process-host'
import { createInterface } from 'node:readline'

export type Fields = Record<string, unknown>

export function fields(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Malformed Herdr response')
  }
  return Object.fromEntries(Object.entries(value))
}

export class CoreError extends Error {
  constructor(
    readonly kind: string,
    message: string,
    readonly hint: string
  ) {
    super(message)
  }
}

// Keep launch environments and chat text off the command line.
export class Core {
  constructor(readonly session: string) {}

  async request(
    method: string,
    params: Fields,
    signal?: AbortSignal,
    timeout = 75000,
    until?: (value: Fields) => boolean
  ): Promise<Fields> {
    signal?.throwIfAborted()
    const child = spawnProcess({
      program: process.env.ORCA_HERDR_HC ?? 'hc',
      args: ['connect', '--session', this.session],
      stdio: 'pipe'
    })
    const abort = () => child.kill()
    const deadline = setTimeout(abort, timeout)
    deadline.unref()
    signal?.addEventListener('abort', abort, { once: true })
    child.stderr.resume()
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    try {
      return await new Promise<Fields>((resolve, reject) => {
        child.once('error', reject)
        child.stdout.once('error', reject)
        child.stderr.once('error', reject)
        lines.once('error', reject)
        child.stdin.once('error', reject)
        child.once('close', () =>
          reject(signal?.aborted ? signal.reason : new Error('Herdr Core connection closed'))
        )
        lines.on('line', (line) => {
          try {
            const reply = fields(JSON.parse(line))
            if (until && reply.method === 'event') {
              const event = fields(reply.params)
              if (until(event)) {
                resolve(event)
              }
              return
            }
            if (reply.id !== 1) {
              return
            }
            if (reply.error) {
              const error = fields(reply.error)
              const data = fields(error.data ?? {})
              reject(new CoreError(String(data.kind), String(error.message), String(data.hint)))
              return
            }
            const result = fields(reply.result)
            if (!until || until(result)) {
              resolve(result)
            }
          } catch (error) {
            reject(error)
          }
        })
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}\n`)
      })
    } finally {
      clearTimeout(deadline)
      signal?.removeEventListener('abort', abort)
      lines.close()
      child.stdin.end()
      child.kill()
    }
  }

  async get(terminal: string) {
    return this.request('terminal.get', { terminal })
  }

  async read(terminal: string) {
    const result = await this.request('terminal.read', { terminal, lines: 0 })
    if (typeof result.text !== 'string') {
      throw new Error('Missing terminal text')
    }
    return result.text
  }
}

// Use the native status for the active session. Never copy the TUI scrollback into an error.
export function checkNativeError(info: Fields) {
  if (!info.status || fields(info.status).state !== 'error') {
    return
  }
  const detail = fields(info.status).msg
  if (typeof detail === 'string' && detail.trim()) {
    throw new Error(`Native CLI error: ${detail.trim().split(/\r?\n/, 1)[0].slice(0, 320)}`)
  }
  throw new Error('Native CLI reported an error')
}
