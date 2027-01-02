import { randomUUID } from 'node:crypto'
import { getProfileUserDataPath } from '../orca-profiles/profile-storage-paths'
import { HerdrSession } from './gateway'
import { usesHerdr } from './route'

export function generationHome(env: NodeJS.ProcessEnv = {}) {
  const result: Record<string, string> = {}
  for (const key of ['CODEX_HOME', 'GEMINI_HOME', 'CLAUDE_CONFIG_DIR']) {
    const path = env[key]
    if (path) {
      result[key] = path
    }
  }
  return result
}

// A single turn, never a shared chat, with no credentials from an Orca Bot.
export async function generateWithHerdr(input: {
  agent: string
  cwd: string
  purpose: string
  env?: NodeJS.ProcessEnv
  model?: string
  prompt: string
  signal: AbortSignal
  shouldExecute?: () => boolean
}) {
  if (!usesHerdr(input.agent) || !input.prompt.trim()) {
    throw new Error('No Herdr generator for this request')
  }
  if (input.shouldExecute?.() === false) {
    return null
  }
  const id = randomUUID()
  const session = await HerdrSession.open(
    {
      sessionId: id,
      stateDirectory: getProfileUserDataPath(),
      agent: input.agent,
      cwd: input.cwd,
      env: generationHome(input.env),
      model: input.model,
      readOnly: true,
      signal: input.signal
    },
    input.purpose
  )
  try {
    if (input.shouldExecute?.() === false) {
      return null
    }
    const reply = await session.turn(
      id,
      input.prompt,
      () => {
        throw new Error('Unexpected interactive request')
      },
      input.signal,
      () => {}
    )
    return input.shouldExecute?.() === false ? null : reply
  } finally {
    await session.close()
  }
}
