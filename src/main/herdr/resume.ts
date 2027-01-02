import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, unlink, open } from 'node:fs/promises'
import { join } from 'node:path'
import { type NativeAgent, nativeCommand, nativeSessionId } from './route'

// agy creates its conversation only after input. Keep a stable Orca link to the CLI's eventual ID.
export class NativeResume {
  captured?: string
  private constructor(
    readonly argv: string[],
    readonly handle: string | undefined,
    private readonly path?: string,
    private readonly log?: string
  ) {}

  static async prepare(
    agent: NativeAgent,
    root: string | undefined,
    binding: string,
    resume?: string,
    model?: string,
    readOnly?: boolean
  ) {
    const args = (id?: string) => nativeCommand(agent, id, model, readOnly)
    if (agent === 'claude' && resume === undefined) {
      const handle = randomUUID()
      return new NativeResume([...args(), '--session-id', handle], handle)
    }
    if (agent !== 'antigravity' || !root || (resume && !resume.startsWith('herdr-'))) {
      return new NativeResume(args(resume), resume)
    }
    const dir = join(root, 'herdr-resume')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, binding)
    if (resume) {
      const stored = JSON.parse(await readFile(path, 'utf8'))
      if (
        stored.handle !== resume ||
        typeof stored.id !== 'string' ||
        !nativeSessionId.test(stored.id)
      ) {
        throw new Error('No matching native agy conversation')
      }
      return new NativeResume(args(stored.id), resume)
    }
    const handle = `herdr-${randomUUID()}`
    const log = join(dir, `${handle}.log`)
    const file = await open(log, 'wx', 0o600)
    await file.close()
    return new NativeResume([...args(), '--log-file', log], handle, path, log)
  }

  async capture() {
    if (!this.log || !this.path) {
      return
    }
    const text = await readFile(this.log, 'utf8').catch(() => null)
    if (text === null) {
      return
    }
    const id = /Streaming conversation ([a-f0-9-]{36})\b/i.exec(text)?.[1]
    if (id && nativeSessionId.test(id)) {
      this.captured = id
      await writeFile(this.path, JSON.stringify({ id, handle: this.handle }), { mode: 0o600 })
      await this.discard()
    }
  }

  async discard() {
    if (this.log) {
      await unlink(this.log).catch(() => undefined)
    }
  }
}
